#!/usr/bin/env node
/**
 * CLERK — recall (v1.3): let an agent read its own past experience.
 *
 * The log is the agent's memory of everything it did, but nobody reads a 400 MB JSONL file before starting a task.
 * This keeps a local full-text index next to the log (`<project>/.claude/clerk/recall.db`) so the UserPromptSubmit
 * hook can put the best past hits in front of the agent before it starts, and the agent can search on purpose.
 *
 * The JSONL files stay THE record (see search.js). The index is a cache: delete it and it is rebuilt. Every hit is
 * passed through redact() again on the way out, because records written before v1.1 were never redacted.
 *
 * Needs node:sqlite (Node 22.5+). Without it the index is skipped, the hook shows nothing, and the CLI falls back
 * to a slow scan of the files.
 *
 * Usage:
 *   node recall.js <words...>          search (best hits first)
 *   node recall.js --index             build/refresh the index for this project, then exit
 *   node recall.js --skills            the skills this agent created/changed, oldest first
 *   options: --dir <clerkDir>  -n <limit>  --json  --rebuild  --scan (force the slow scan)
 * Exit: 0 hits, 1 none, 2 error.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { redact } = require('./redact');
const skills = require('./recall-skills');

const INDEX_FILE = 'recall.db';
const LOCK_FILE = 'recall.lock';
const LOCK_STALE_MS = 10 * 60 * 1000;
const TEXT_MAX = 1500;          // chars of one record kept in the index
const SHOW_MAX = 300;           // chars of one hit shown to the agent
const SCHEMA = 2;
const EP_TEXT = 300;    // chars kept of an episode's request and conclusion
const ARCHIVE_RE = /^observations_archive_.*\.jsonl(\.gz)?$/;

const STOP = new Set(('the and for are but not you all any can had her was one our out has him his how its may new now ' +
  'old see two way who did get let put say she too use with that this from have they will your what when been were ' +
  'than then them into just like more some such only also very over make made about there their which would could ' +
  'should after before because while where here want need know think yes okay please thanks thank going doing done ' +
  'really actually right now still each other these those does dont cant wont lets give tell take come them able ' +
  'task notification output file tool use summary status completed exit code wake').split(' '));

/** Load node:sqlite without printing the ExperimentalWarning into a hook's output. Null when unavailable. */
function sqlite() {
  if (process.env.CLERK_TEST_NO_SQLITE === '1') return null;   // test seam: behave like Node 18/20
  const orig = process.emitWarning;
  process.emitWarning = function (w, ...a) {
    const s = String(w && w.message || w);
    if (/SQLite/i.test(s) || a[0] === 'ExperimentalWarning' || (a[0] && a[0].type === 'ExperimentalWarning')) return;
    return orig.call(process, w, ...a);
  };
  try { return require('node:sqlite'); } catch { return null; } finally { process.emitWarning = orig; }
}

function open(clerkDir, { create = false } = {}) {
  const sq = sqlite();
  if (!sq) return null;
  const file = path.join(clerkDir, INDEX_FILE);
  if (!create && !fs.existsSync(file)) return null;
  let db = new sq.DatabaseSync(file);
  // Schema 2 added episodes. An older index is thrown away and rebuilt (it is only a cache of the log).
  const ver = db.prepare('PRAGMA user_version').get().user_version;
  const empty = !db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'hits'").get();
  if (!empty && ver < SCHEMA) {
    db.close();
    if (!create) return null;
    fs.unlinkSync(file);
    db = new sq.DatabaseSync(file);
  }
  db.exec(`PRAGMA busy_timeout = 2000;
    CREATE VIRTUAL TABLE IF NOT EXISTS hits USING fts5(text, ts UNINDEXED, session UNINDEXED, tool UNINDEXED,
      src UNINDEXED, ep UNINDEXED, tokenize = 'unicode61');
    CREATE TABLE IF NOT EXISTS sources (name TEXT PRIMARY KEY, size INTEGER, offset INTEGER, ep INTEGER);
    CREATE TABLE IF NOT EXISTS episodes (ep TEXT PRIMARY KEY, ask TEXT, ask_ts TEXT, told TEXT, told_ts TEXT);
    PRAGMA user_version = ${SCHEMA};`);
  if (create && process.platform !== 'win32') { try { fs.chmodSync(file, 0o600); } catch { /* best effort */ } }
  return db;
}

/** The searchable text of one record, or null for records worth nothing (notifications, markers). */
function docOf(r) {
  if (!r || typeof r !== 'object') return null;
  let text;
  if (r.type === 'user_prompt') {
    const m = String(r.message || '');
    if (/^\s*<task-notification>/.test(m) || !m.trim()) return null;
    text = 'USER: ' + m;
  } else if (r.type === 'observation') {
    text = [r.summary, r.response || r.response_preview].filter(Boolean).join(' | ');
  } else return null;
  text = redact(text.slice(0, TEXT_MAX * 2)).text.slice(0, TEXT_MAX);
  return { text, ts: r.ts || '', session: r.session || '', tool: r.type === 'user_prompt' ? 'USER' : (r.tool || '?') };
}

/**
 * An EPISODE is one turn: everything from one user prompt (or wake) to the next. It gives a hit its story: what was
 * asked, and what the agent finally told someone (the last chat message of the turn = the conclusion, and usually
 * whether it worked). Episode ids are <source>#<n>; the live file's counter is kept in `sources`.
 */
const CHAT_TOOL = /post_to_chat|send_message|SendMessage|reply/;
function addLines(db, st, src, lines) {
  let n = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (r.type === 'user_prompt') {
      st.ep++;
      const m = String(r.message || '');
      if (!/^\s*<task-notification>/.test(m) && m.trim()) {
        st.setAsk.run(src + '#' + st.ep, redact(m.slice(0, EP_TEXT * 2)).text.slice(0, EP_TEXT), r.ts || '');
      }
    }
    const d = docOf(r);
    if (!d) continue;
    const ep = src + '#' + st.ep;
    st.ins.run(d.text, d.ts, d.session, d.tool, src, ep);
    if (CHAT_TOOL.test(d.tool)) st.setTold.run(ep, readable(d.text).slice(0, EP_TEXT), d.ts);
    n++;
  }
  return n;
}

/** Take the lock; false when another indexer holds a fresh one. */
function lock(clerkDir) {
  const f = path.join(clerkDir, LOCK_FILE);
  try { fs.writeFileSync(f, String(process.pid), { flag: 'wx' }); return true; } catch { /* exists */ }
  try {
    if (Date.now() - fs.statSync(f).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(f); return lock(clerkDir); }
  } catch { /* raced */ }
  return false;
}
function unlock(clerkDir) { try { fs.unlinkSync(path.join(clerkDir, LOCK_FILE)); } catch { /* gone */ } }

/**
 * Bring the index up to date. Archives are immutable: indexed once by name+size. The live file is read from its
 * last offset; when it shrank (rotation moved its records into an archive) its rows are dropped and it starts over,
 * so a record is never counted twice. Only COMPLETE lines are indexed: a half-written last line waits for next time.
 */
function buildIndex(clerkDir, { rebuild = false } = {}) {
  if (!fs.existsSync(clerkDir)) return { ok: false, why: 'no clerk dir' };
  if (!sqlite()) return { ok: false, why: 'node:sqlite unavailable' };
  if (!lock(clerkDir)) return { ok: false, why: 'locked' };
  const stats = { ok: true, added: 0, sources: 0 };
  let db;
  try {
    if (rebuild) { try { fs.unlinkSync(path.join(clerkDir, INDEX_FILE)); } catch { /* none */ } }
    db = open(clerkDir, { create: true });
    const getSrc = db.prepare('SELECT size, offset, ep FROM sources WHERE name = ?');
    const setSrc = db.prepare('INSERT OR REPLACE INTO sources (name, size, offset, ep) VALUES (?, ?, ?, ?)');
    const delHits = db.prepare('DELETE FROM hits WHERE src = ?');
    const delEps = db.prepare('DELETE FROM episodes WHERE ep >= ? AND ep < ?');
    // An episode id is <src>#<n>; '$' sorts right after '#', so [src#, src$) is exactly that source's episodes.
    const delSrc = { run: (s) => { delHits.run(s); delEps.run(s + '#', s + '$'); } };
    const st = { ep: 0,
      ins: db.prepare('INSERT INTO hits (text, ts, session, tool, src, ep) VALUES (?, ?, ?, ?, ?, ?)'),
      setAsk: db.prepare('INSERT INTO episodes (ep, ask, ask_ts) VALUES (?, ?, ?) ON CONFLICT(ep) DO UPDATE SET ask = excluded.ask, ask_ts = excluded.ask_ts'),
      setTold: db.prepare('INSERT INTO episodes (ep, told, told_ts) VALUES (?, ?, ?) ON CONFLICT(ep) DO UPDATE SET told = excluded.told, told_ts = excluded.told_ts') };
    const names = fs.readdirSync(clerkDir).filter((f) => ARCHIVE_RE.test(f)).sort();
    for (const name of names) {
      const full = path.join(clerkDir, name);
      const size = fs.statSync(full).size;
      const seen = getSrc.get(name);
      if (seen && seen.size === size) continue;
      let buf = fs.readFileSync(full);
      if (name.endsWith('.gz')) { try { buf = zlib.gunzipSync(buf); } catch { continue; } }
      db.exec('BEGIN');
      try {
        delSrc.run(name);
        st.ep = 0;
        stats.added += addLines(db, st, name, buf.toString('utf8').split('\n'));
        setSrc.run(name, size, size, st.ep);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      stats.sources++;
    }
    // A source whose archive file is gone (pruned) leaves the index too.
    for (const row of db.prepare("SELECT name FROM sources WHERE name <> 'observations.jsonl'").all()) {
      if (!names.includes(row.name)) { delSrc.run(row.name); db.prepare('DELETE FROM sources WHERE name = ?').run(row.name); }
    }
    const live = path.join(clerkDir, 'observations.jsonl');
    if (fs.existsSync(live)) {
      const size = fs.statSync(live).size;
      const seen = getSrc.get('observations.jsonl');
      let from = seen ? seen.offset : 0;
      st.ep = seen && seen.ep ? seen.ep : 0;
      db.exec('BEGIN');
      try {
        if (seen && size < seen.offset) { delSrc.run('observations.jsonl'); from = 0; st.ep = 0; }
        if (size > from) {
          const fd = fs.openSync(live, 'r');
          const buf = Buffer.alloc(size - from);
          fs.readSync(fd, buf, 0, buf.length, from);
          fs.closeSync(fd);
          const end = buf.lastIndexOf(0x0a);
          if (end >= 0) {
            stats.added += addLines(db, st, 'observations.jsonl', buf.subarray(0, end).toString('utf8').split('\n'));
            from += end + 1;
          }
        }
        setSrc.run('observations.jsonl', size, from, st.ep);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      stats.sources++;
    }
    stats.skills = skills.indexSkills(db, clerkDir);
    return stats;
  } finally {
    try { db && db.close(); } catch { /* closed */ }
    unlock(clerkDir);
  }
}

/** Key words of a message: distinct, not stop words, longest first (they carry the most meaning), at most 12. */
function keywords(text) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text || '').toLowerCase().match(/[a-z0-9][a-z0-9_.\-]{2,40}/g) || []) {
    const w = raw.replace(/[._-]+$/, '');
    if (w.length < 3 || STOP.has(w) || /^\d+$/.test(w) || seen.has(w)) continue;
    if (/^[0-9a-f]{12,}$/.test(w) || /^toolu_|^task-id|^[a-z0-9]{8,}-[a-z0-9]{4}-/.test(w)) continue;   // ids, hashes
    seen.add(w); out.push(w);
  }
  return out.sort((a, b) => b.length - a.length).slice(0, 12);
}

function ftsQuery(words) {
  return words.map((w) => '"' + w.replace(/"/g, '') + '"').join(' OR ');
}

/**
 * Best past hits for a message, older than `before` (ISO) when given. A hit must share at least two key words with the message (one when the message
 * has only one) — a single common word is noise, and noise in front of the agent is worse than nothing.
 */
function query(clerkDir, text, { limit = 5, before = '', minMatch } = {}) {
  const words = keywords(text);
  if (!words.length) return [];
  const db = open(clerkDir);
  if (!db) return [];
  try {
    const getEp = db.prepare('SELECT ask, told FROM episodes WHERE ep = ?');
    // Skills are searched apart: a whole SKILL.md is long, so the ranking puts it below short log records and it
    // would never reach the top 200 of 100,000+ log rows.
    const q = ftsQuery(words);
    const rows = db.prepare(`SELECT text, ts, session, tool, ep, bm25(hits) AS score FROM hits WHERE hits MATCH ? AND tool <> 'SKILL'
      ORDER BY score LIMIT 200`).all(q)
      .concat(db.prepare(`SELECT text, ts, session, tool, ep, bm25(hits) AS score FROM hits WHERE hits MATCH ? AND tool = 'SKILL'
      ORDER BY score LIMIT 20`).all(q));
    const need = minMatch || Math.min(2, words.length);
    const seen = new Set();
    const out = [];
    for (const r of rows) {
      if (before && r.tool !== 'SKILL' && r.ts >= before) continue;   // recent work is still in the agent's context
      const low = r.text.toLowerCase();
      const matched = words.filter((w) => low.includes(w));
      if (matched.length < need) continue;
      // A skill file is long and matches loose words anywhere in its body by chance. What it is FOR is its first line
      // (name + description, the same text Claude Code uses to pick a skill): two key words must be there...
      let head = 0;
      if (r.tool === 'SKILL') {
        const first = low.split('\n', 1)[0];
        head = words.filter((w) => first.includes(w)).length;
        // ...or EVERY key word is somewhere in it (a rare term that only the body names, e.g. a tool name).
        if (head < Math.min(2, words.length) && matched.length < words.length) continue;
      }
      const key = low.replace(/\s+/g, ' ').slice(0, 120);
      if (seen.has(key) || (r.ep && seen.has(r.ep))) continue;   // one hit per episode: more different stories
      seen.add(key); if (r.ep) seen.add(r.ep);
      const e = r.ep ? getEp.get(r.ep) : null;
      out.push({ ts: r.ts, session: r.session, tool: r.tool, text: redact(r.text).text, matched, score: r.score, ep: r.ep || '',
        ask: e && e.ask ? redact(e.ask).text : '', told: e && e.told ? redact(e.told).text : '', head });
    }
    out.sort((a, b) => (b.matched.length + weight(b.tool)) - (a.matched.length + weight(a.tool)) || a.score - b.score);
    // Up to 3 skills first (the agent already has a procedure for this), then the past work.
    const sk = out.filter((h) => h.tool === 'SKILL').sort((a, b) => b.head - a.head || b.matched.length - a.matched.length).slice(0, 3);
    return sk.concat(out.filter((h) => h.tool !== 'SKILL').slice(0, limit));
  } catch { return []; } finally { try { db.close(); } catch { /* closed */ } }
}

/** Readable form of a hit: a message's own text instead of its JSON call, long paths cut to their last parts. */
function readable(text) {
  let t = String(text || '');
  const msg = /"text":"((?:[^"\\]|\\.)*)/.exec(t);
  // A cut-off record has no closing quote: keep the message, drop the start of the response glued after it.
  if (msg) { try { t = JSON.parse('"' + msg[1] + '"'); } catch { t = msg[1].split(' | ')[0].replace(/\\n/g, ' '); } }
  t = t.replace(/^mcp [\w.-]+: /, '').replace(/^cmd: /, '$ ');
  t = t.replace(/(?:[A-Za-z]:)?(?:[\\/][^\s"'|\\/]+){4,}/g, (m) => '…/' + m.split(/[\\/]/).filter(Boolean).slice(-2).join('/'));
  return t.replace(/\s+/g, ' ').trim();
}

// Conclusions read better than raw commands: what the agent TOLD someone, or was told, or wrote down.
function weight(tool) { return /^USER$|post_to_chat|write_plan|^Write$|^Edit$/.test(tool) ? 0.5 : 0; }

function fmtHit(h, max = SHOW_MAX) {
  if (h.tool === 'SKILL') {
    const m = /^SKILL ([^:\n]+): ([^\n]*)/.exec(h.text) || [];
    const d = (m[2] || '').trim();
    return `- skill ${m[1] || '?'}: ${d.length > max ? d.slice(0, max) + '…' : d}`;
  }
  const day = (h.ts || '').slice(0, 10) || '?';
  const t = readable(h.text);
  const cut = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
  const story = [];
  if (h.ask) story.push('asked: "' + cut(h.ask.replace(/\s+/g, ' ').trim(), 100) + '"');
  if (h.told && h.told.slice(0, 60) !== t.slice(0, 60)) story.push('outcome told: "' + cut(h.told.replace(/\s+/g, ' ').trim(), 180) + '"');
  return `- ${day} ${h.tool}: ${cut(t, max)}` + (story.length ? '\n    ' + story.join(' -> ') : '');
}

/** Slow path without node:sqlite: stream every file, keep the best by matched-word count. */
async function scan(clerkDir, text, limit) {
  const words = keywords(text);
  if (!words.length || !fs.existsSync(clerkDir)) return [];
  const need = Math.min(2, words.length);
  const files = fs.readdirSync(clerkDir).filter((f) => ARCHIVE_RE.test(f) || f === 'observations.jsonl');
  const best = [];
  for (const f of files) {
    let buf = fs.readFileSync(path.join(clerkDir, f));
    if (f.endsWith('.gz')) { try { buf = zlib.gunzipSync(buf); } catch { continue; } }
    for (const line of buf.toString('utf8').split('\n')) {
      let r; try { r = JSON.parse(line); } catch { continue; }
      const d = docOf(r);
      if (!d) continue;
      const low = d.text.toLowerCase();
      const matched = words.filter((w) => low.includes(w));
      if (matched.length >= need) best.push({ ...d, matched, score: 0 });
    }
  }
  best.sort((a, b) => b.matched.length - a.matched.length || (a.ts < b.ts ? 1 : -1));
  return best.slice(0, limit);
}

/** Start a detached refresh when the index is older than maxAgeMs (or missing). Never waits for it. */
function refreshInBackground(clerkDir, maxAgeMs = 10 * 60 * 1000) {
  try {
    if (!sqlite()) return false;
    const file = path.join(clerkDir, INDEX_FILE);
    if (fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < maxAgeMs) return false;
    if (fs.existsSync(path.join(clerkDir, LOCK_FILE))) return false;
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, [__filename, '--index', '--dir', clerkDir],
      { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, CLERK_OFF: '1' } });
    child.unref();
    return true;
  } catch { return false; }
}

async function main() {
  const argv = process.argv.slice(2);
  const o = { words: [], limit: 10 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--index') o.index = true;
    else if (a === '--rebuild') { o.index = true; o.rebuild = true; }
    else if (a === '--dir') o.dir = argv[++i];
    else if (a === '-n' || a === '--limit') o.limit = Number(argv[++i]) || 10;
    else if (a === '--json') o.json = true;
    else if (a === '--scan') o.scan = true;
    else if (a === '--skills') o.skills = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else if (a.startsWith('-')) { console.error(`unknown flag: ${a}`); process.exit(2); }
    else o.words.push(a);
  }
  if (o.help) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); }
  const dir = o.dir || require('./common').clerkDirFor({ cwd: process.cwd() });
  if (o.skills) {
    const rows = skills.skillsTimeline(dir);
    rows.forEach((e, i) => {
      if (o.json) return console.log(JSON.stringify(e));
      const when = e.inLog ? (e.created || e.first).slice(0, 16).replace('T', ' ') + (e.created ? '' : ' (first change)') : 'before the log  ';
      const where = e.onDisk ? e.scope : 'DELETED';
      console.log(`${String(i + 1).padStart(3)}. ${when}  ${e.name}  [${where}]  changes=${e.changes}${e.description ? '  - ' + e.description.slice(0, 90) : ''}`);
    });
    if (!o.json) console.log(`\n${rows.length} skill(s): ${rows.filter((e) => e.onDisk).length} on disk, ${rows.filter((e) => e.inLog && e.created).length} created in the log, ${rows.filter((e) => !e.onDisk).length} deleted`);
    process.exit(rows.length ? 0 : 1);
  }
  if (o.index) {
    const s = buildIndex(dir, { rebuild: o.rebuild });
    if (!s.ok) { console.error(`index not built: ${s.why}`); process.exit(s.why === 'locked' ? 0 : 2); }
    console.log(`index ok: ${s.added} record(s) added from ${s.sources} source(s); ${s.skills} skill file(s) (re)indexed`);
    process.exit(0);
  }
  if (!o.words.length) { console.error('give some words to search for (try --help)'); process.exit(2); }
  const text = o.words.join(' ');
  let hits = o.scan ? [] : query(dir, text, { limit: o.limit });
  let how = 'index';
  if (o.scan || (!hits.length && !fs.existsSync(path.join(dir, INDEX_FILE)))) { hits = await scan(dir, text, o.limit); how = 'scan'; }
  if (o.json) for (const h of hits) console.log(JSON.stringify(h));
  else {
    for (const h of hits) console.log(fmtHit(h, 600));
    console.log(`\n${hits.length} hit(s) via ${how}; words: ${keywords(text).join(', ')}`);
  }
  process.exit(hits.length ? 0 : 1);
}

if (require.main === module) main().catch((e) => { console.error(String(e && e.message || e)); process.exit(2); });

module.exports = { buildIndex, query, keywords, fmtHit, readable, refreshInBackground, docOf, scan, sqlite, INDEX_FILE };
