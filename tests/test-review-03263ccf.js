#!/usr/bin/env node
/**
 * The Clerk v1.3 — pins for Uran's review of 03263ccf (A1-A6, B1-B2 and the two "other observations").
 * Each test names its finding. Real child processes, throwaway homes and projects; no real logs, keys or services.
 * CLERK_SCRIPTS=<dir> tests another copy (mutation runs).
 */
'use strict';
const { spawnSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');

const S = process.env.CLERK_SCRIPTS || path.join(__dirname, '..', 'scripts');
const ROOT = path.join(__dirname, '..');
const HAS_SQLITE = (() => { try { require('node:sqlite'); return true; } catch { return false; } })();
let passed = 0, failed = 0, skipped = 0;
const queue = [];
const test = (name, fn, needsSqlite = true) => queue.push([name, fn, needsSqlite]);

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const NO_SKILLS = path.join(os.tmpdir(), 'clerk-rev-no-skills');
const env0 = (extra = {}) => {
  const e = { ...process.env, CLERK_SKILL_DIRS: NO_SKILLS };
  for (const k of ['CLERK_OFF', 'CLERK_RECALL', 'CLERK_TEST_CRASH', 'CLERK_TEST_FAIL', 'CLERK_RECALL_BUDGET_MS']) delete e[k];
  return { ...e, ...extra };
};
// The index API lives in recall-index.js since the fix; 03263ccf had it in recall.js. Loading whichever exists makes
// the red run on the reviewed head fail on BEHAVIOUR, not on a missing file.
const ix = () => require(path.join(S, fs.existsSync(path.join(S, 'recall-index.js')) ? 'recall-index.js' : 'recall.js'));
const rec = (o) => JSON.stringify(o) + '\n';
const ask = (ts, session, message) => rec({ type: 'user_prompt', ts, session, message });
const told = (ts, session, text) => rec({ type: 'observation', ts, session, tool: 'mcp__spike-chat__post_to_chat', summary: 'mcp spike-chat: ' + text });
function project(lines) { const p = tmp('clerk-rev-'); const d = path.join(p, '.claude', 'clerk'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'observations.jsonl'), lines.join('')); return d; }
function dayTexts(dir, day) { return require(path.join(S, 'recall-dates.js')).dayRecall(dir, day, { limit: 50 }).map((r) => r.text + ' => ' + (r.told || '')); }
const hook = (dir, prompt, extra) => spawnSync(process.execPath, [path.join(S, 'user-prompt.js')], { input: JSON.stringify({ session_id: 'now', cwd: path.dirname(path.dirname(dir)), prompt }), encoding: 'utf8', env: env0({ CLAUDE_PROJECT_DIR: path.dirname(path.dirname(dir)), ...extra }) });

// ---------- A1: searches never write, never wait long ----------
test('A1 a search does not write: user_version, stamp and file times stay; a newer schema is left alone', () => {
  const d = project([ask('2026-07-01T10:00:00Z', 'a', 'orchard apples counted'), ask('2026-07-01T11:00:00Z', 'a', 'orchard pears counted')]);
  assert.ok(ix().buildIndex(d).ok);
  const db = path.join(d, 'recall.db'); const stamp = path.join(d, 'recall.stamp');
  const old = new Date(Date.now() - 580 * 1000); fs.utimesSync(stamp, old, old);
  const before = [fs.statSync(db).mtimeMs, fs.statSync(stamp).mtimeMs];
  const hits = require(path.join(S, 'recall.js')).query(d, 'orchard counted apples', { limit: 5 });
  assert.ok(hits.length >= 1, 'the control search finds the record');
  assert.deepStrictEqual([fs.statSync(db).mtimeMs, fs.statSync(stamp).mtimeMs], before, 'a search changed the index or its age');
  // newer schema: the reader gives nothing and does NOT lower it
  const sq = require('node:sqlite'); const w = new sq.DatabaseSync(db); w.exec('PRAGMA user_version = 99'); w.close();
  assert.deepStrictEqual(require(path.join(S, 'recall.js')).query(d, 'orchard counted apples'), []);
  const r = new sq.DatabaseSync(db, { readOnly: true }); assert.strictEqual(r.prepare('PRAGMA user_version').get().user_version, 99); r.close();
});
test('A1 a writer holding the index does not hold the prompt; refresh is due by the builder stamp only', () => {
  const d = project([ask('2026-07-01T10:00:00Z', 'a', 'cobalt shelves measured twice')]);
  assert.ok(ix().buildIndex(d).ok);
  hook(d, 'warm up');                                                     // first start pays disk caches
  let t0 = Date.now(); hook(d, 'cobalt shelves measured again'); const control = Date.now() - t0;
  const sq = require('node:sqlite'); const w = new sq.DatabaseSync(path.join(d, 'recall.db'));
  w.exec('BEGIN IMMEDIATE'); w.exec("INSERT INTO sources (name, size, offset, ep) VALUES ('x', 0, 0, 0)");
  try {
    t0 = Date.now(); const out = hook(d, 'cobalt shelves measured again'); const ms = Date.now() - t0;
    assert.strictEqual(JSON.parse(out.stdout).continue, true);
    // Before the fix a held writer added ~2,000 ms (Uran: 2,067 vs 24 ms). Allow start-up noise, not a wait.
    assert.ok(ms < control + 700, `prompt took ${ms} ms with a writer holding the index (unlocked: ${control} ms)`);
    assert.match(out.stdout, /cobalt shelves/, 'WAL readers still see the last commit');
  } finally { w.exec('ROLLBACK'); w.close(); }
});
test('A1 a recall that runs past its budget gives no hint and the hook still answers continue:true', () => {
  const d = project([ask('2026-07-01T10:00:00Z', 'a', 'budget probe words here')]);
  assert.ok(ix().buildIndex(d).ok);
  const t0 = Date.now(); const out = hook(d, 'budget probe words', { CLERK_RECALL_BUDGET_MS: '1' }); const ms = Date.now() - t0;
  assert.deepStrictEqual(JSON.parse(out.stdout), { continue: true, suppressOutput: true });
  assert.ok(ms < 3000, `hook took ${ms} ms`);
});
test('A1 hook timeouts are in seconds and old millisecond Clerk entries are repaired', () => {
  const h = require(path.join(S, 'hooks.js'));
  assert.deepStrictEqual(Object.values(h.TIMEOUT_S).every((s) => s >= 1 && s <= 60), true);
  const home = tmp('clerk-rev-home-'); const f = path.join(home, 'settings.json');
  const legacy = `node ${home.replace(/\\/g, '/')}/scripts/user-prompt.js`;   // a v1.2 entry of THIS home
  fs.writeFileSync(f, JSON.stringify({ hooks: { UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: legacy, timeout: 5000 }] }] } }));
  h.ensureHooks(f, home);
  const ups = JSON.parse(fs.readFileSync(f, 'utf8')).hooks.UserPromptSubmit;
  assert.strictEqual(ups.length, 1); assert.strictEqual(ups[0].hooks[0].timeout, 5);
});

// ---------- A2: a stale lock never stops refreshes ----------
test('A2 a 20-minute-old lock does not stop the automatic refresh; a fresh one does', () => {
  const d = project([ask('2026-07-01T10:00:00Z', 'a', 'lock probe')]);
  const lock = path.join(d, 'recall.lock'); fs.writeFileSync(lock, '1');
  assert.strictEqual(ix().refreshInBackground(d), false, 'fresh lock: a builder is working');
  const old = new Date(Date.now() - 20 * 60 * 1000); fs.utimesSync(lock, old, old);
  assert.strictEqual(ix().refreshInBackground(d), true, 'stale lock: refresh must start');
  assert.ok(ix().buildIndex(d).ok, 'the builder replaces a stale lock');
});
test('A1 refresh is due by the BUILDER stamp, not by the index file time', () => {
  const d = project([ask('2026-07-01T10:00:00Z', 'a', 'stamp probe')]);
  assert.ok(ix().buildIndex(d).ok);
  const db = path.join(d, 'recall.db'); const stamp = path.join(d, 'recall.stamp');
  const old = new Date(Date.now() - 11 * 60 * 1000); const now = new Date();
  fs.utimesSync(stamp, old, old); fs.utimesSync(db, now, now);   // last build long ago, file touched just now
  assert.strictEqual(ix().refreshInBackground(d), true, 'a touched index file hid an overdue refresh');
  spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},1500)']);
  fs.utimesSync(stamp, now, now); fs.utimesSync(db, old, old);
  assert.strictEqual(ix().refreshInBackground(d), false, 'a fresh build was refreshed again');
});

// ---------- A3: rotation, compared row by row with a rebuild ----------
function rotationCase(replacement, first = [ask('2026-07-02T08:00:00Z', 'a', 'request one alpha'), ask('2026-07-02T08:01:00Z', 'a', 'request two bravo')]) {
  const d = project(first);
  assert.ok(ix().buildIndex(d).ok);
  fs.renameSync(path.join(d, 'observations.jsonl'), path.join(d, 'observations_archive_2026-07-02.jsonl'));
  fs.writeFileSync(path.join(d, 'observations.jsonl'), replacement.join(''));
  assert.ok(ix().buildIndex(d).ok);
  const inc = dayTexts(d, '2026-07-02').sort();
  assert.ok(ix().buildIndex(d, { rebuild: true }).ok);
  assert.deepStrictEqual(inc, dayTexts(d, '2026-07-02').sort(), 'incremental differs from a rebuild');
  return inc;
}
test('A3 rotation to a shorter, equal and longer file: incremental equals a rebuild', () => {
  rotationCase([ask('2026-07-02T09:00:00Z', 'a', 'x')]);
  rotationCase([ask('2026-07-02T09:00:00Z', 'a', 'request new charl'), ask('2026-07-02T09:01:00Z', 'a', 'request new delt')]);
  const rows = rotationCase([ask('2026-07-02T09:00:00Z', 'a', 'request three charlie'), ask('2026-07-02T09:01:00Z', 'a', 'request four delta'), ask('2026-07-02T09:02:00Z', 'a', 'request five echo')]);
  assert.strictEqual(rows.length, 5);
});
test('A3 rotation to a longer file with the SAME first window but different records before the old offset', () => {
  const pad = 'p'.repeat(1100);   // the first record alone fills the 1 KB head window
  const head = ask('2026-07-02T07:00:00Z', 'a', 'header record ' + pad);
  // old and new file share their first record (> 1 KB), the new one is longer and differs before the old offset
  const rows = rotationCase([head, ask('2026-07-02T09:00:00Z', 'a', 'different record golf'), ask('2026-07-02T09:01:00Z', 'a', 'different record hotel'), ask('2026-07-02T09:02:00Z', 'a', 'different record india')],
    [head, ask('2026-07-02T08:00:00Z', 'a', 'request one alpha')]);
  assert.ok(rows.some((r) => /golf/.test(r)) && rows.some((r) => /india/.test(r)), 'records of the new file missing');
});

// ---------- A4: outcomes per session ----------
test('A4 interleaved sessions: A\'s conclusion never becomes B\'s outcome, also across builds', () => {
  const d = project([ask('2026-07-03T10:00:00Z', 'A', 'count the orchard trees'), ask('2026-07-03T10:01:00Z', 'B', 'check the cobalt shelves')]);
  assert.ok(ix().buildIndex(d).ok);
  fs.appendFileSync(path.join(d, 'observations.jsonl'), told('2026-07-03T10:02:00Z', 'A', 'orchard count is 72'));
  assert.ok(ix().buildIndex(d).ok);
  const rows = dayTexts(d, '2026-07-03');
  assert.ok(rows.some((r) => /orchard trees => .*72/.test(r)), rows.join('\n'));
  assert.ok(rows.some((r) => /cobalt shelves => $/.test(r)), 'B got an outcome: ' + rows.join('\n'));
  // the same interleave inside ONE build
  const one = project([ask('2026-07-06T10:00:00Z', 'A', 'count the orchard trees'), ask('2026-07-06T10:01:00Z', 'B', 'check the cobalt shelves'), told('2026-07-06T10:02:00Z', 'A', 'orchard count is 72')]);
  assert.ok(ix().buildIndex(one).ok);
  const r1 = dayTexts(one, '2026-07-06');
  assert.ok(r1.some((r) => /orchard trees => .*72/.test(r)) && r1.some((r) => /cobalt shelves => $/.test(r)), 'one build: ' + r1.join('\n'));
  const hits = require(path.join(S, 'recall.js')).query(d, 'cobalt shelves check');
  assert.ok(hits.length && !/72/.test(hits[0].told || ''), 'keyword hint paired B with A\'s outcome');
});

// ---------- A5, A6 ----------
test('A5 CLERK_RECALL=0: a session start creates no index and refreshes none', () => {
  const p = tmp('clerk-rev-'); const d = path.join(p, '.claude', 'clerk');
  const r = spawnSync(process.execPath, [path.join(S, 'session-start.js')], { input: JSON.stringify({ session_id: 's', cwd: p }), encoding: 'utf8', env: env0({ CLAUDE_PROJECT_DIR: p, CLERK_RECALL: '0' }) });
  assert.strictEqual(r.status, 0);
  spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},1500)']);
  assert.ok(!fs.existsSync(path.join(d, 'recall.db')), 'recall.db was created');
  assert.ok(fs.existsSync(path.join(d, 'observations.jsonl')), 'ordinary logging stopped');
});
test('A6 a null row between two prompts: both neighbours are indexed once, the next build succeeds', () => {
  const d = project([ask('2026-07-04T10:00:00Z', 'a', 'neighbour one kilo'), 'null\n', '[1,2]\n', ask('2026-07-04T10:01:00Z', 'a', 'neighbour two lima')]);
  assert.ok(ix().buildIndex(d).ok);
  fs.appendFileSync(path.join(d, 'observations.jsonl'), ask('2026-07-04T10:02:00Z', 'a', 'neighbour three mike'));
  assert.ok(ix().buildIndex(d).ok);
  assert.deepStrictEqual(dayTexts(d, '2026-07-04').map((r) => r.split(' ')[2]), ['one', 'two', 'three']);
});

// ---------- other observations ----------
test('cutoff before LIMIT: 210 recent matches do not push out an older one; a recent conclusion is not shown', () => {
  const lines = [ask('2026-07-05T10:00:00Z', 'a', 'zulu yankee old request'), told(new Date(Date.now() - 60000).toISOString(), 'a', 'late conclusion')];
  const now = Date.now();
  for (let i = 0; i < 210; i++) lines.push(ask(new Date(now - i * 1000).toISOString(), 'b', 'zulu yankee recent ' + i));
  const d = project(lines); assert.ok(ix().buildIndex(d).ok);
  const hits = require(path.join(S, 'recall.js')).query(d, 'zulu yankee', { before: new Date(now - 3 * 3600 * 1000).toISOString() });
  assert.ok(hits.some((h) => /old request/.test(h.text)), 'the eligible older match was lost');
  assert.ok(hits.every((h) => !/late conclusion/.test(h.told || '')), 'a conclusion from the last minute was shown');
});
test('dates: words that only start like a month are not dates; Feb 29 looks back to the last leap year', () => {
  const pd = require(path.join(S, 'recall-dates.js')).parseDay; const now = new Date('2026-12-13T12:00:00Z');
  assert.strictEqual(pd('market 18 items', now), ''); assert.strictEqual(pd('maybe 12 items', now), '');
  assert.strictEqual(pd('marching 3 times', now), '');
  assert.strictEqual(pd('feb 29', now), '2024-02-29'); assert.strictEqual(pd('Mar 18', now), '2026-03-18');
}, false);

module.exports = { queue, test, tmp, env0, S, ROOT, HAS_SQLITE, http, crypto, spawn, spawnSync };
if (require.main === module) {
  require('./test-review-b.js');   // B1, B2 (same queue)
  (async () => {
    for (const [name, fn, needs] of queue.filter(([n]) => !process.env.CLERK_ONLY || new RegExp(process.env.CLERK_ONLY).test(n))) {
      if (needs && !HAS_SQLITE) { skipped++; console.log('  skip ' + name); continue; }
      try { await fn(); passed++; console.log('  ok   ' + name); } catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + String(e.stack || e).split('\n').slice(0, 3).join('\n       ')); }
    }
    console.log(`\nreview 03263ccf: ${passed} passed, ${failed} failed, ${skipped} skipped`);
    process.exit(failed ? 1 : 0);
  })();
}
