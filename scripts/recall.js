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
const ix = require('./recall-index');
const { sqlite, docOf, readable, buildIndex, refreshInBackground, INDEX_FILE } = ix;

const SHOW_MAX = 300;           // chars of one hit shown to the agent
const { ARCHIVE_RE } = ix;

const STOP = new Set(('the and for are but not you all any can had her was one our out has him his how its may new now ' +
  'old see two way who did get let put say she too use with that this from have they will your what when been were ' +
  'than then them into just like more some such only also very over make made about there their which would could ' +
  'should after before because while where here want need know think yes okay please thanks thank going doing done ' +
  'really actually right now still each other these those does dont cant wont lets give tell take come them able ' +
  'task notification output file tool use summary status completed exit code wake ' +
  // v1.3.4: generic request words that matched almost every old record (seen 2026-12-15: "check ... if needed" pulled
  // a rental-bridge review and a herdr fix into a Mattermost question).
  'check needed ones couple').split(' '));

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

/**
 * NAMES in a message: the key words that name one thing — a machine, a host or a plan (gm1, hm2, nex-mm2,
 * store-computers-cleanup) — not a topic. Letters followed by digits, or words joined by hyphens. A version (v13) is
 * not a name. A message that names a thing is about THAT thing first (v1.3.4).
 */
function names(text) {
  return keywords(text).filter((w) => !/^v\d/.test(w) && (/^[a-z]{1,8}\d{1,4}$/.test(w) || /^[a-z][a-z0-9]*(-[a-z0-9]+)+$/.test(w)));
}

/**
 * Put the hits that carry a named thing first. Among them: more key words of the message (names count as key words;
 * a conclusion told to someone weighs a little more, as in query()), then more names, then the newest. The rest keep
 * their order. (Names first, without the key words, put two greps that only listed "gm1 gm2" above the post that
 * fixed Mattermost on GM1, for "GM1 and GM2 ... check their mattermost".)
 */
function byNames(hits, nm) {
  if (!nm.length) return hits;
  const n = (h) => nm.filter((w) => h.text.toLowerCase().includes(w)).length;
  const m = (h) => (h.matched || []).length + weight(h.tool);
  const named = hits.filter((h) => n(h) > 0).sort((a, b) => m(b) - m(a) || n(b) - n(a) || (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
  return named.concat(hits.filter((h) => n(h) === 0));
}

/**
 * The plans this agent WROTE on the subject (a write_plan call of any MCP server: the record holds
 * "project", "channel" and "plan"). A plan is the agent's own state record, so it is the first thing to read; the
 * newest write counts, even from the last hours. Same rule as a hit: two key words, or one name of the message.
 */
function plansFor(clerkDir, text, { limit = 2 } = {}) {
  const words = keywords(text);
  if (!words.length) return [];
  const nm = names(text);
  const db = ix.openReader(clerkDir);
  if (!db) return [];
  try {
    const rows = db.prepare(`SELECT text, ts FROM hits WHERE hits MATCH ? AND tool LIKE '%write_plan%' ORDER BY ts DESC LIMIT 300`)
      .all(ftsQuery(words));
    const need = Math.min(2, words.length);
    const by = new Map();
    for (const r of rows) {
      const low = r.text.toLowerCase();
      const matched = words.filter((w) => low.includes(w)).length;
      if (matched < need && !nm.some((w) => low.includes(w))) continue;
      const f = (k) => (new RegExp('"' + k + '"\\s*:\\s*"([^"]{1,120})"').exec(r.text) || [])[1] || '';
      const plan = f('plan');
      if (!plan) continue;
      const key = [f('project'), f('channel'), plan].join('/');
      const cur = by.get(key);
      if (!cur) by.set(key, { project: f('project'), channel: f('channel'), plan, ts: r.ts, matched });
      else { if (r.ts > cur.ts) cur.ts = r.ts; if (matched > cur.matched) cur.matched = matched; }
    }
    return [...by.values()].sort((a, b) => b.matched - a.matched || (a.ts < b.ts ? 1 : -1)).slice(0, limit);
  } catch { return []; } finally { try { db.close(); } catch { /* closed */ } }
}

function fmtPlan(p) {
  const where = [p.project, p.channel].filter(Boolean).join('/');
  return `- plan "${p.plan}"${where ? ' in ' + where : ''} (last written ${(p.ts || '').slice(0, 10)})`;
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
  const db = ix.openReader(clerkDir);
  if (!db) return [];
  try {
    // ONE read transaction: the hits and their episodes come from the same snapshot. Between two statements a build
    // can replace the live file's episodes, and episode ids repeat across generations (Uran R1b).
    db.exec('BEGIN');
    const getEp = db.prepare('SELECT ask, told, told_ts FROM episodes WHERE ep = ?');
    // Skills are searched apart: a whole SKILL.md is long, so the ranking puts it below short log records and it
    // would never reach the top 200 of 100,000+ log rows.
    const q = ftsQuery(words);
    // The time cutoff is applied BEFORE the limit: 200 recent matches must not push out an eligible older one.
    const rows = db.prepare(`SELECT text, ts, session, tool, ep, bm25(hits) AS score FROM hits WHERE hits MATCH ? AND tool <> 'SKILL'
      AND (? = '' OR ts < ?) ORDER BY score LIMIT 200`).all(q, before, before)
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
      if (e && before && e.told_ts && e.told_ts >= before) e.told = '';   // a conclusion from the recent hours is in context
      out.push({ ts: r.ts, session: r.session, tool: r.tool, text: redact(r.text).text, matched, score: r.score, ep: r.ep || '',
        ask: e && e.ask ? redact(e.ask).text : '', told: e && e.told ? redact(e.told).text : '', head });
    }
    out.sort((a, b) => (b.matched.length + weight(b.tool)) - (a.matched.length + weight(a.tool)) || a.score - b.score);
    // Up to 3 skills first (the agent already has a procedure for this), then the past work.
    const sk = out.filter((h) => h.tool === 'SKILL').sort((a, b) => b.head - a.head || b.matched.length - a.matched.length).slice(0, 3);
    return sk.concat(out.filter((h) => h.tool !== 'SKILL').slice(0, limit));
  } catch { return []; } finally { try { db.exec('COMMIT'); } catch { /* none */ } try { db.close(); } catch { /* closed */ } }
}

/** Readable form of a hit: a message's own text instead of its JSON call, long paths cut to their last parts. */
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
    if (!s.ok) { console.error(`index not built: ${s.why}`); process.exit(s.why === 'locked' || s.why === 'rotating' ? 0 : 2); }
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

module.exports = { buildIndex, query, keywords, names, byNames, plansFor, fmtPlan, fmtHit, readable, refreshInBackground, docOf, scan, sqlite, INDEX_FILE };
