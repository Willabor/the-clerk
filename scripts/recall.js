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
 * Without --dir it searches the log of the nearest folder, from the current one upward, that has one (a shell that
 * moved into a repo inside the agent's folder still finds the agent's log). No log there: exit 2 with the folder named,
 * never "0 hits" (2026-12-30: Tax read "0 hits" from inside a subfolder and told Willabor his history was gone).
 * Exit: 0 hits, 1 none, 2 error (also: no log found).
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

const W = require('./recall-words');
const { keywords, names, has, matchedIn } = W;
const plans = require('./recall-plans');

/**
 * Put the hits that carry a named thing first. Among them: more key words of the message (names count as key words;
 * a conclusion told to someone weighs a little more, as in query()), then more names, then the newest. The rest keep
 * their order. (Names first, without the key words, put two greps that only listed "gm1 gm2" above the post that
 * fixed Mattermost on GM1, for "GM1 and GM2 ... check their mattermost".)
 */
function byNames(hits, nm) {
  if (!nm.length) return hits;
  const n = (h) => matchedIn(h.text, nm).length;
  const m = (h) => (h.matched || []).length + weight(h.tool);
  const named = hits.filter((h) => n(h) > 0).sort((a, b) => m(b) - m(a) || n(b) - n(a) || (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
  return named.concat(hits.filter((h) => n(h) === 0));
}

const { ftsQuery } = W;

/**
 * Best past hits for a message, older than `before` (ISO) when given. A hit must share at least two key words with the message (one when the message
 * has only one) — a single common word is noise, and noise in front of the agent is worse than nothing.
 */
function query(clerkDir, text, { limit = 5, before = '', minMatch } = {}) {
  const words = keywords(text);
  if (!words.length) return [];
  const db = ix.openReader(clerkDir);
  if (!db) return Object.defineProperty([], 'opened', { value: false });   // the caller scans instead (GPT r6 #8); not enumerable: still deep-equal to []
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
      const matched = words.filter((w) => has(low, w));
      if (matched.length < need) continue;
      // A skill file is long and matches loose words anywhere in its body by chance. What it is FOR is its first line
      // (name + description, the same text Claude Code uses to pick a skill): two key words must be there...
      let head = 0;
      if (r.tool === 'SKILL') {
        const first = low.split('\n', 1)[0];
        head = words.filter((w) => has(first, w)).length;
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
  const t = readable(h.text.replace(/^PLANWRITE(?:OK|FAILED) \{[^\n]*\}\n/, ''));   // the plan header is for the index
  const cut = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
  const story = [];
  if (h.ask) story.push('asked: "' + cut(h.ask.replace(/\s+/g, ' ').trim(), 100) + '"');
  if (h.told && h.told.slice(0, 60) !== t.slice(0, 60)) story.push('outcome told: "' + cut(h.told.replace(/\s+/g, ' ').trim(), 180) + '"');
  return `- ${day} ${h.tool}: ${cut(t, max)}` + (story.length ? '\n    ' + story.join(' -> ') : '');
}

/** Slow path without node:sqlite: stream every file, keep the best by matched-word count. */
async function scan(clerkDir, text, limit, only) {
  const words = keywords(text);
  const best = []; best.read = 0;
  if (!words.length || !fs.existsSync(clerkDir)) return best;
  const need = Math.min(2, words.length);
  // only: the checked logs { name, path (real), dev, ino }. A file that is gone or is not the checked file any more
  // (re-pointed, rotated) sets best.changed and is not read; any other read error stops the search with its path
  // (GPT r5 #2, #5, #6). Compression follows the log's own name, not its target's (GPT r5 #3).
  best.changed = false;
  const files = only || logFiles(clerkDir).map((n) => ({ name: n, path: path.join(clerkDir, n) }));
  for (const f of files) {
    let fd, buf;
    try { fd = fs.openSync(f.path, 'r'); } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) { best.changed = true; continue; }
      throw new Error(`cannot read ${f.path}: ${e && e.code || e}`);
    }
    try {
      if (f.ino != null) { const st = fs.fstatSync(fd, { bigint: true }); if (st.ino !== f.ino || st.dev !== f.dev) { best.changed = true; continue; } }
      buf = fs.readFileSync(fd);
    } catch (e) { throw new Error(`cannot read ${f.path}: ${e && e.code || e}`); } finally { fs.closeSync(fd); }
    best.read++;
    if (f.name.endsWith('.gz')) { try { buf = zlib.gunzipSync(buf); } catch (e) { throw new Error(`cannot unpack ${f.path}: ${e && e.code || e}`); } }
    for (const line of buf.toString('utf8').split('\n')) {
      let r; try { r = JSON.parse(line); } catch { continue; }
      const d = docOf(r);
      if (!d) continue;
      const low = d.text.toLowerCase();
      const matched = words.filter((w) => has(low, w));
      if (matched.length >= need) best.push({ ...d, matched, score: 0 });
    }
  }
  best.sort((a, b) => b.matched.length - a.matched.length || (a.ts < b.ts ? 1 : -1));
  const out = best.slice(0, limit); out.read = best.read; out.changed = best.changed;
  return out;
}

/** The log files in a folder (the live file and archives), by the same rule for the search and the scan: a name that
 *  matches AND is a file (a link to a file counts; a folder of that name does not). A folder that does not exist has
 *  none; any other read error is thrown with the folder named (it must not send recall elsewhere: GPT r1 #4). */
function logFiles(clerkDir) {
  let names;
  try { names = fs.readdirSync(clerkDir, { withFileTypes: true }); } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return [];
    throw Object.assign(new Error(`cannot read ${clerkDir}: ${e && e.code || e}`), { clerkDir });
  }
  const linkIsFile = (name) => {   // a link to a file counts; a dangling link does not; any other error is said (GPT r3 #1)
    try { return fs.statSync(path.join(clerkDir, name)).isFile(); } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return false;
      throw Object.assign(new Error(`cannot read ${path.join(clerkDir, name)}: ${e && e.code || e}`), { clerkDir });
    }
  };
  return names.filter((n) => (n.name === 'observations.jsonl' || ARCHIVE_RE.test(n.name))
    && (n.isFile() || (n.isSymbolicLink() && linkIsFile(n.name))))
    .map((n) => n.name);
}
const hasLog = (clerkDir) => logFiles(clerkDir).length > 0;
/** The real path; for a path that does not exist (a deleted folder), the real path of its nearest existing parent plus
 *  the rest, so a link cannot step around the home check (GPT r2 #1). */
function realDir(p) {
  const abs = path.resolve(p);
  for (let d = abs, rest = ''; ; rest = path.join(path.basename(d), rest), d = path.dirname(d)) {
    try { return path.join(fs.realpathSync.native(d), rest); } catch { if (path.dirname(d) === d) return abs; }
  }
}
/** Same folder: by identity (device + inode) when both exist, else by name, without case only on Windows. */
function sameDir(x, y) {
  try { const s = fs.statSync(x, { bigint: true }), u = fs.statSync(y, { bigint: true }); if (s.ino && u.ino) return s.dev === u.dev && s.ino === u.ino; } catch { /* one is gone */ }
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}
/** The clerk folder of the nearest folder, from `start` upward, that has a log; null when none has one. The walk stops
 *  at the home folder and below the drive root: a log there (~/.claude/clerk is the Clerk's own install; C:\.claude\clerk
 *  holds sessions started at the root) is never this agent's, not even when the shell is in one of them (2026-12-30:
 *  Tax's shell was in the home folder). Real paths on both sides; a candidate that IS the install (by a link) is skipped
 *  (GPT r2 #2). */
function findClerkDir(start) { const r = findClerkLogs(start); return r && r.dir; }
/** A store that is never an agent's, by IDENTITY (GPT r4 #1, #2): the Clerk's own install (wherever it really is, even
 *  moved and linked) and a root's store (C:\.claude\clerk, \\srv\share\.claude\clerk). A linked log elsewhere is fine. */
function isForeign(dir, from, roots) {
  const install = realDir(path.join(require('os').homedir(), '.claude', 'clerk'));
  if (sameDir(dir, install)) return true;
  // a root's store, on the root of the real folder AND of the path it was reached by (C:\.claude\clerk may be a
  // junction to D:, GPT r5 #9), by name and by its real folder
  for (const r of new Set([path.parse(dir).root, path.parse(from || dir).root, ...(roots || [])])) {
    const store = path.join(r, '.claude', 'clerk');
    if (sameDir(dir, store) || sameDir(dir, realDir(store))) return true;
  }
  return false;
}
/** The REAL paths of a folder's logs (the final target of each link), or null when it has none or one is foreign.
 *  The scan reads exactly these files, so nothing re-pointed after this check is read (GPT r4 #3, #4). */
function ownLogs(c, roots) {
  const changed = () => new Error(`the log in ${c} changed while it was read (a rotation?). Run recall again.`);
  let vanished = false;
  // On a retry every "not this agent's" answer is a change, never a reason to go on to the parent (GPT r7 #2).
  const no = () => { if (vanished) throw changed(); return null; };
  for (let tries = 0; tries < 2; tries++) {
    // Resolve the folder FIRST, then list and open through the real folder, and record its identity: a clerk link
    // re-pointed meanwhile cannot mix two stores (GPT r7 #3, #4).
    const real = realDir(c), rid = dirId(real);
    const names = logFiles(real);
    if (!names.length) return no();   // emptied while read: never on to the parent (GPT r6 #1)
    if (isForeign(real, c, roots)) return no();
    const files = []; let moved = false;
    for (const n of names) {
      const p = path.join(real, n);
      let f, st;
      try {
        f = fs.realpathSync.native(p);
        // identity from an OPEN file, as the scan reads it (on Windows a path stat reports dev 0, an open file the
        // volume); the name must still lead to that same file after the open (GPT r6 #3)
        const fd = fs.openSync(f, 'r'); try { st = fs.fstatSync(fd, { bigint: true }); } finally { fs.closeSync(fd); }
        if (fs.realpathSync.native(p) !== f) { moved = true; break; }
      } catch (e) {
        if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) { moved = true; break; }   // rotated meanwhile: list again
        throw new Error(`cannot read ${p}: ${e && e.code || e}`);
      }
      if (isForeign(path.dirname(f), c, roots)) return no();
      files.push({ name: n, path: f, dev: st.dev, ino: st.ino });
    }
    // a rotation between the listing and the opens can add an archive this list does not have, and the folder or
    // its link can be swapped: list again (GPT r6 #2, r7 #3)
    if (!moved && (logFiles(real).join('\n') !== names.join('\n') || dirId(real) !== rid || realDir(c) !== real)) moved = true;
    if (!moved) return { real, rid, files };
    vanished = true;
  }
  throw changed();   // GPT r5 #4
}
/** Scan the checked files; a file that changed before it was read means: check the PINNED store again once (never a
 *  re-pointed clerk link: GPT r6 #4), and any second change, or a store with no own log left, stops with exit 2 (no
 *  partial result: GPT r6 #5). */
async function scanChecked(dir, store, text, limit, files, roots, rid) {
  const changed = () => new Error(`the log in ${dir} changed while it was read (a rotation?). Run recall again.`);
  const same = () => !rid || dirId(store) === rid;   // the store is still the folder that was checked (GPT r7 #4)
  for (let tries = 0; ; tries++) {
    if (!same()) throw changed();
    const hits = await scan(store, text, limit, files);
    if (!hits.changed) { if (!same()) throw changed(); return hits; }
    if (tries) throw changed();
    if (files) {   // the same roots as the first check (GPT r7 #1); --dir has no checked list: it simply reads again (r7 minor)
      const again = ownLogs(store, roots);
      if (!again || (rid && again.rid !== rid)) throw changed();
      files = again.files;
    }
  }
}
/** A folder's identity (device + inode) or null. */
function dirId(p) { try { const s = fs.statSync(p, { bigint: true }); return `${s.dev}:${s.ino}`; } catch { return null; } }
/** { dir, files } of the nearest folder, from `start` upward, with its own log; null when none has one. */
function findClerkLogs(start) {
  const home = realDir(require('os').homedir());
  const roots = [path.parse(path.resolve(start)).root];   // the drive the walk started on, before any junction (GPT r6 #6)
  for (let d = realDir(start); ; d = path.dirname(d)) {
    if (sameDir(d, home) || path.dirname(d) === d) return null;
    const c = path.join(d, '.claude', 'clerk');
    const own = ownLogs(c, roots);
    if (own) return { dir: c, real: own.real, rid: own.rid, files: own.files, roots };
    const up = path.dirname(d);
    if (path.dirname(up) === up) return null;   // never the drive root (or a UNC share root)
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const o = { words: [], limit: 10 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--index') o.index = true;
    else if (a === '--rebuild') { o.index = true; o.rebuild = true; }
    else if (a === '--dir') { o.dir = argv[++i]; if (!o.dir || o.dir.startsWith('-')) { console.error('--dir needs a folder'); process.exit(2); } }
    else if (a === '-n' || a === '--limit') o.limit = Number(argv[++i]) || 10;
    else if (a === '--json') o.json = true;
    else if (a === '--scan') o.scan = true;
    else if (a === '--skills') o.skills = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else if (a.startsWith('-')) { console.error(`unknown flag: ${a}`); process.exit(2); }
    else o.words.push(a);
  }
  if (o.help) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); }
  // --index and --skills keep the current folder (they build into it, and the skills timeline reads ITS skill roots);
  // a search walks up to the agent's log.
  if (!o.index && !o.skills && o.words.length && !keywords(o.words.join(' ')).length) {   // before any discovery (GPT r6 minor)
    console.error(`every word in "${o.words.join(' ')}" is too common to search for. Give a more specific word.`); process.exit(2);
  }
  let dir, files = null, store = null, rid = null, roots = null;
  try {
    if (o.dir) dir = path.resolve(o.dir);
    else {
      const here = require('./common').clerkDirFor({ cwd: process.cwd() });
      const found = o.index || o.skills ? null : findClerkLogs(path.dirname(path.dirname(here)));
      dir = o.index || o.skills ? here : found && found.dir; files = found && found.files; store = found && found.real; rid = found && found.rid; roots = found && found.roots;
      if (!dir) { console.error(`no Clerk log in ${here} or a folder above it. Run this from the agent's folder, or pass --dir <agent folder>/.claude/clerk.`); process.exit(2); }
    }
    if (!o.index && !o.skills && !hasLog(dir)) {
      console.error(`no Clerk log in ${dir}. Run this from the agent's folder, or pass --dir <agent folder>/.claude/clerk.`);
      process.exit(2);
    }
  } catch (e) { console.error(String(e && e.message || e)); process.exit(2); }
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
  // The store is the REAL folder found by the check, kept even if the clerk link is re-pointed later (GPT r5 #7). Its
  // index is used only when it is the store's own file (not a link to another store's index: GPT r4 #5).
  if (!store) { store = realDir(dir); rid = dirId(store); roots = [path.parse(path.resolve(dir)).root]; }
  const idx = path.join(store, INDEX_FILE);
  // The index counts only when it is the store's own file with the SAME identity before and after the query, and the
  // query could open it; else its answer is dropped and the logs are scanned (GPT r5 #8, r6 #7, #8).
  const idxId = () => { try { if (dirId(store) !== rid) return null; const l = fs.lstatSync(idx); if (!l.isFile() || !sameDir(path.dirname(fs.realpathSync.native(idx)), store)) return null; const fd = fs.openSync(idx, 'r'); try { const s = fs.fstatSync(fd, { bigint: true }); return `${s.dev}:${s.ino}`; } finally { fs.closeSync(fd); } } catch { return null; } };
  const id0 = o.scan ? null : idxId();
  let hits = id0 ? query(store, text, { limit: o.limit }) : [];
  let how = 'index';
  if (o.scan || !id0 || hits.opened === false || idxId() !== id0) {
    try { hits = await scanChecked(dir, store, text, o.limit, files, roots, rid); how = 'scan'; }
    catch (e) { console.error(String(e && e.message || e)); process.exit(2); }
    // nothing read (the logs went between the search and the scan): no log is exit 2, never "0 hits" (GPT r3 #4, r4 #3)
    if (!hits.read) { console.error(`no Clerk log in ${dir} any more. Run this from the agent's folder, or pass --dir <agent folder>/.claude/clerk.`); process.exit(2); }
  }
  if (o.json) for (const h of hits) console.log(JSON.stringify(h));
  else {
    for (const h of hits) console.log(fmtHit(h, 600));
    console.log(`\n${hits.length} hit(s) via ${how}; words: ${keywords(text).join(', ')}; log: ${dir}`);
  }
  process.exit(hits.length ? 0 : 1);
}

if (require.main === module) main().catch((e) => { console.error(String(e && e.message || e)); process.exit(2); });

module.exports = { findClerkDir, findClerkLogs, ownLogs, scanChecked, hasLog, logFiles, buildIndex, query, keywords, names, has, byNames, plansFor: plans.plansFor, fmtPlan: plans.fmtPlan, fmtHit, readable, refreshInBackground, docOf, scan, sqlite, INDEX_FILE };
