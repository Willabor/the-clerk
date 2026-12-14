/**
 * The Clerk v1.3 - pins for who-answered-what when records arrive late (Uran, reviews of 58004385 and 50d2a1b9).
 * Part of tests/test-review-03263ccf.js (same queue; run that file). Shares helpers with test-review-d.js.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { queue, S } = require('./test-review-03263ccf.js');
const { guardDir, pendingOf, mark } = require('./test-review-d.js');
const test = (name, fn, needsSqlite = false) => queue.push([name, fn, needsSqlite]);
const deadPid = () => Number(require('child_process').spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim());
// Uran, review of 58004385: the index while a prompt is still saved, the correction bounded by the next prompt, and
// the earlier index generation invalidated by a late write.
function episodeOf(dir, match) {
  const ix = require(path.join(S, 'recall-index.js'));
  const db = new (require('node:sqlite').DatabaseSync)(path.join(dir, ix.INDEX_FILE));
  try { return db.prepare('SELECT e.ask, e.told FROM hits h LEFT JOIN episodes e ON e.ep = h.ep WHERE hits MATCH ?').get(match); } finally { db.close(); }
}
function scenario() {
  const dir = guardDir(); const common = require(path.join(S, 'common.js'));
  common.appendRecord(dir, { type: 'user_prompt', ts: '2026-12-13T14:00:00Z', session: 'u', message: 'Count the cobalt umbrellas' });
  const r = mark(dir, 'rotating', process.pid + '-holdB');
  process.env.CLERK_APPEND_WAIT_MS = '30';
  try { common.appendRecord(dir, { type: 'user_prompt', ts: '2026-12-13T14:01:00Z', session: 'u', message: 'Check the orchard peaches' }); }
  finally { delete process.env.CLERK_APPEND_WAIT_MS; }
  // B's answer reaches the live log while B itself is still saved (written directly, as a writer behind no rotation would)
  fs.appendFileSync(path.join(dir, 'observations.jsonl'), JSON.stringify({ type: 'observation', ts: '2026-12-13T14:01:09Z', session: 'u', tool: 'post_to_chat', summary: 'Nine peaches in crate' }) + '\n');
  return { dir, common, release: () => fs.unlinkSync(r) };
}
test('G16 indexed while prompt B is still saved: A is not given B\'s answer', () => {
  const { dir, release } = scenario(); const ix = require(path.join(S, 'recall-index.js'));
  assert.ok(ix.buildIndex(dir).ok);
  const a = episodeOf(dir, 'cobalt AND umbrellas');
  assert.ok(a && !/peaches/i.test(a.told || ''), 'A was paired with B\'s answer while B waited: ' + JSON.stringify(a));
  const h = episodeOf(dir, 'nine AND crate'); assert.ok(h, 'the answer is not searchable'); assert.ok(!/cobalt/.test(h.ask || ''));
  release();
}, true);
test('G17 after B is written late, a later real prompt C pairs normally and B\'s answer never gets C\'s outcome', () => {
  const { dir, common, release } = scenario(); const ix = require(path.join(S, 'recall-index.js'));
  assert.ok(ix.buildIndex(dir).ok); release();
  common.appendRecord(dir, { type: 'user_prompt', ts: '2026-12-13T14:02:00Z', session: 'u', message: 'Find the winter boots' });   // drains B after itself
  common.appendRecord(dir, { type: 'observation', ts: '2026-12-13T14:02:09Z', session: 'u', tool: 'post_to_chat', summary: 'Four boots on rack' });
  for (const rebuild of [false, true]) {
    assert.ok(ix.buildIndex(dir, { rebuild }).ok);
    const h = episodeOf(dir, 'nine AND crate');
    assert.ok(h && !/boots/i.test(h.told || '') && !/cobalt|boots/i.test(h.ask || ''), (rebuild ? 'rebuild: ' : '') + 'B\'s answer shares a later outcome: ' + JSON.stringify(h));
    const c = episodeOf(dir, 'winter AND boots');
    assert.ok(c && /Four boots/.test(c.told || ''), (rebuild ? 'rebuild: ' : '') + 'the real prompt C lost its own answer: ' + JSON.stringify(c));
    const a = episodeOf(dir, 'cobalt AND umbrellas'); assert.ok(!/peaches|boots/i.test(a.told || ''));
  }
}, true);
test('G18 a saved record written late marks every index generation started before it as stale', () => {
  const dir = guardDir(); const common = require(path.join(S, 'common.js')); const ix = require(path.join(S, 'recall-index.js'));
  common.appendRecord(dir, { type: 'observation', ts: '2026-12-13T15:00:00Z', session: 'v', summary: 'first' });
  assert.ok(ix.buildIndex(dir).ok);
  assert.strictEqual(fs.existsSync(path.join(dir, 'recall.dirty')), false);
  pendingOf(dir, { type: 'observation', ts: '2026-12-13T15:00:01Z', session: 'v', summary: 'late', clerk_eid: 'e-late' });
  common.appendRecord(dir, { type: 'observation', ts: '2026-12-13T15:00:02Z', session: 'v', summary: 'next' });
  const stamp = fs.statSync(path.join(dir, ix.STAMP_FILE)).mtimeMs, dirty = fs.statSync(path.join(dir, 'recall.dirty')).mtimeMs;
  assert.ok(dirty > stamp, 'the late write did not mark the earlier generation stale');
}, true);
test('G19 two prompts waiting with a real prompt between: the later one\'s answer is never paired with the real one', () => {
  const dir = guardDir(); const common = require(path.join(S, 'common.js')); const ix = require(path.join(S, 'recall-index.js'));
  const live = (rec) => fs.appendFileSync(path.join(dir, 'observations.jsonl'), JSON.stringify(rec) + '\n');
  const save = (rec) => pendingOf(dir, rec);
  live({ type: 'user_prompt', ts: '2026-12-13T16:00:00Z', session: 'w', message: 'Count the cobalt umbrellas' });
  save({ type: 'user_prompt', ts: '2026-12-13T16:01:00Z', session: 'w', message: 'Check the orchard peaches', clerk_eid: 'e-B' });
  live({ type: 'user_prompt', ts: '2026-12-13T16:02:00Z', session: 'w', message: 'Review navy boots' });
  live({ type: 'observation', ts: '2026-12-13T16:02:05Z', session: 'w', tool: 'post_to_chat', summary: 'Three navy boots' });
  save({ type: 'user_prompt', ts: '2026-12-13T16:03:00Z', session: 'w', message: 'Find the hallway lamps', clerk_eid: 'e-D' });
  live({ type: 'observation', ts: '2026-12-13T16:03:09Z', session: 'w', tool: 'post_to_chat', summary: 'Six lamps in hallway' });
  assert.ok(ix.buildIndex(dir).ok);
  const c = episodeOf(dir, 'navy AND boots');
  assert.ok(c && /Three navy boots/.test(c.told || ''), 'C lost its own answer: ' + JSON.stringify(c));
  const d = episodeOf(dir, 'six AND lamps'); assert.ok(d && !/navy/i.test(d.ask || ''), 'D\'s answer is paired with C: ' + JSON.stringify(d));
  common.appendRecord(dir, { type: 'observation', ts: '2026-12-13T16:04:00Z', session: 'x', summary: 'drain' });   // B and D written late
  for (const rebuild of [false, true]) {
    assert.ok(ix.buildIndex(dir, { rebuild }).ok);
    const c2 = episodeOf(dir, 'navy AND boots'); assert.ok(c2 && /Three navy boots/.test(c2.told || ''), (rebuild ? 'rebuild: ' : '') + 'C lost its answer after B and D arrived');
    const d2 = episodeOf(dir, 'six AND lamps'); assert.ok(d2 && !/navy/i.test(d2.ask || ''), (rebuild ? 'rebuild: ' : '') + 'D\'s answer paired with C');
  }
}, true);
test('G20 A->a, B delayed, b, C->c, then B written: A keeps its own answer a, incremental and rebuild', () => {
  const dir = guardDir(); const common = require(path.join(S, 'common.js')); const ix = require(path.join(S, 'recall-index.js'));
  const live = (rec) => fs.appendFileSync(path.join(dir, 'observations.jsonl'), JSON.stringify(rec) + '\n');
  live({ type: 'user_prompt', ts: '2026-12-13T17:00:00Z', session: 'y', message: 'Count the cobalt umbrellas' });
  live({ type: 'observation', ts: '2026-12-13T17:00:05Z', session: 'y', tool: 'post_to_chat', summary: 'Seven cobalt umbrellas' });
  pendingOf(dir, { type: 'user_prompt', ts: '2026-12-13T17:01:00Z', session: 'y', message: 'Check the orchard peaches', clerk_eid: 'e-B2' });
  live({ type: 'observation', ts: '2026-12-13T17:01:09Z', session: 'y', tool: 'post_to_chat', summary: 'Nine peaches in crate' });
  live({ type: 'user_prompt', ts: '2026-12-13T17:02:00Z', session: 'y', message: 'Find the winter boots' });
  live({ type: 'observation', ts: '2026-12-13T17:02:09Z', session: 'y', tool: 'post_to_chat', summary: 'Four boots on rack' });
  assert.ok(ix.buildIndex(dir).ok);
  common.appendRecord(dir, { type: 'observation', ts: '2026-12-13T17:03:00Z', session: 'z', summary: 'drain' });
  for (const rebuild of [false, true]) {
    assert.ok(ix.buildIndex(dir, { rebuild }).ok);
    const a = episodeOf(dir, 'cobalt AND umbrellas');
    assert.ok(a && /Seven cobalt umbrellas/.test(a.told || ''), (rebuild ? 'rebuild: ' : '') + 'A lost its own answer: ' + JSON.stringify(a));
    const c = episodeOf(dir, 'winter AND boots'); assert.ok(c && /Four boots/.test(c.told || ''));
    const b = episodeOf(dir, 'nine AND crate'); assert.ok(b && !/cobalt|boots/i.test(b.ask || '') && !/boots/.test(b.told || ''));
  }
}, true);
// Uran, review of 50d2a1b9: publication of the pairing (queue read, retried attempts, re-read archives).
function abSetup(session) {
  const dir = guardDir();
  const live = (rec) => fs.appendFileSync(path.join(dir, 'observations.jsonl'), JSON.stringify(rec) + '\n');
  live({ type: 'user_prompt', ts: '2026-12-13T18:00:00Z', session, message: 'Count the cobalt umbrellas' });
  const name = pendingOf(dir, { type: 'user_prompt', ts: '2026-12-13T18:01:00Z', session, message: 'Check the orchard peaches', clerk_eid: 'e-' + session });
  live({ type: 'observation', ts: '2026-12-13T18:01:09Z', session, tool: 'post_to_chat', summary: 'Nine peaches in crate' });
  return { dir, name, live };
}
test('G21 a saved prompt claimed between the queue listing and its read: the build retries, A is never given b', () => {
  const { dir, name } = abSetup('g21'); const ix = require(path.join(S, 'recall-index.js'));
  const realRead = fs.readFileSync; let fired = false;
  fs.readFileSync = function (f, ...a) {
    if (!fired && String(f).endsWith(name)) { fired = true; fs.renameSync(f, f + '.' + deadPid() + '-feedface.claim'); }
    return realRead.call(this, f, ...a);
  };
  try { assert.ok(ix.buildIndex(dir).ok); } finally { fs.readFileSync = realRead; }
  assert.ok(fired, 'the claim pause was not reached');
  const a = episodeOf(dir, 'cobalt AND umbrellas'); assert.ok(a && !/peaches/i.test(a.told || ''), 'A was given b: ' + JSON.stringify(a));
}, true);
test('G22 a build attempt that is rolled back leaves no pairing state behind for the retry', () => {
  const { dir } = abSetup('g22'); const ix = require(path.join(S, 'recall-index.js'));
  // first attempt: the queue changes just before publication (a new unrelated saved record) -> rollback and retry
  const realList = fs.readdirSync; let n = 0;
  fs.readdirSync = function (d, ...a) {
    if (String(d).endsWith('pending') && ++n === 2) pendingOf(dir, { type: 'observation', ts: '2026-12-13T18:05:00Z', session: 'other', summary: 'x', clerk_eid: 'e-x' });
    return realList.call(this, d, ...a);
  };
  try { assert.ok(ix.buildIndex(dir).ok); } finally { fs.readdirSync = realList; }
  assert.ok(n >= 3, 'the build did not retry (' + n + ' queue reads)');
  const a = episodeOf(dir, 'cobalt AND umbrellas'); assert.ok(a && !/peaches/i.test(a.told || ''), 'A was given b after a retry: ' + JSON.stringify(a));
}, true);
test('G23 an archive re-read (compressed) after a late prompt of its session was indexed: A is not given b', () => {
  const dir = guardDir(); const ix = require(path.join(S, 'recall-index.js')); const rotate = require(path.join(S, 'rotate.js'));
  const rows = [
    { type: 'user_prompt', ts: '2026-12-13T19:00:00Z', session: 'g23', message: 'Count the cobalt umbrellas' },
    { type: 'observation', ts: '2026-12-13T19:01:09Z', session: 'g23', tool: 'post_to_chat', summary: 'Nine peaches in crate' },
    { type: 'user_prompt', ts: '2026-12-13T19:02:00Z', session: 'g23', message: 'Find the winter boots' }];
  const arch = path.join(dir, 'observations_archive_20261213.jsonl');
  fs.writeFileSync(arch, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'observations.jsonl'), JSON.stringify({ type: 'user_prompt', ts: '2026-12-13T19:01:00Z', session: 'g23', message: 'Check the orchard peaches', clerk_eid: 'e-g23' }) + '\n');
  assert.ok(ix.buildIndex(dir).ok);
  assert.ok(rotate.compressOld(dir) >= 1, 'the archive was not compressed');
  for (const rebuild of [false, false, true]) {
    assert.ok(ix.buildIndex(dir, { rebuild }).ok);
    const a = episodeOf(dir, 'cobalt AND umbrellas'); assert.ok(a && !/peaches/i.test(a.told || ''), (rebuild ? 'rebuild: ' : '') + 'A was given b: ' + JSON.stringify(a));
  }
}, true);
test('G24 a saved prompt handed over during a build (claimed, appended, claim cleared) is never published as A->b', () => {
  const dir = guardDir(); const ix = require(path.join(S, 'recall-index.js')); const common = require(path.join(S, 'common.js'));
  const live = (rec) => fs.appendFileSync(path.join(dir, 'observations.jsonl'), JSON.stringify(rec) + '\n');
  live({ type: 'user_prompt', ts: '2026-12-13T20:00:00Z', session: 'g24', message: 'Count the cobalt umbrellas' });
  assert.ok(ix.buildIndex(dir).ok);
  const bName = pendingOf(dir, { type: 'user_prompt', ts: '2026-12-13T20:01:00Z', session: 'g24', message: 'Check the orchard peaches', clerk_eid: 'e-g24' });
  live({ type: 'observation', ts: '2026-12-13T20:01:09Z', session: 'g24', tool: 'post_to_chat', summary: 'Nine peaches in crate' });
  // the builder's first queue listing does not see B yet (saved just after it); before the second listing B is written
  // to the log and its claim cleared, so both listings look the same (empty)
  const realList = fs.readdirSync; let n = 0, drained = -1;
  fs.readdirSync = function (d, ...a) {
    const pend = String(d).endsWith('pending');
    if (pend) n++;
    if (pend && n === 1) return realList.call(this, d, ...a).filter((f) => f !== bName);
    if (pend && n === 2) { fs.readdirSync = realList; try { drained = common.drainPending(dir, path.join(dir, 'observations.jsonl')); } finally { fs.readdirSync = patched; } }
    return realList.call(this, d, ...a);
  };
  const patched = fs.readdirSync;
  try { assert.ok(ix.buildIndex(dir).ok); } finally { fs.readdirSync = realList; }
  assert.strictEqual(drained, 1, 'the handover did not happen during the build');
  const a = episodeOf(dir, 'cobalt AND umbrellas'); assert.ok(a && !/peaches/i.test(a.told || ''), 'A->b was published: ' + JSON.stringify(a));
}, true);
test('G25 a hidden prompt (a task-notification wake) is still a turn boundary: A is never given the wake\'s answer', () => {
  const dir = guardDir(); const ix = require(path.join(S, 'recall-index.js')); const common = require(path.join(S, 'common.js'));
  common.appendRecord(dir, { type: 'user_prompt', ts: '2026-12-13T21:00:00Z', session: 'g25', message: 'Count the cobalt umbrellas' });
  common.appendRecord(dir, { type: 'observation', ts: '2026-12-13T21:00:05Z', session: 'g25', tool: 'post_to_chat', summary: 'Seven cobalt umbrellas' });
  const r = mark(dir, 'rotating', process.pid + '-holdwake');
  process.env.CLERK_APPEND_WAIT_MS = '30';
  try { common.appendRecord(dir, { type: 'user_prompt', ts: '2026-12-13T21:01:00Z', session: 'g25', message: '<task-notification>a background task finished</task-notification>' }); }
  finally { delete process.env.CLERK_APPEND_WAIT_MS; }
  fs.unlinkSync(r);
  common.appendRecord(dir, { type: 'observation', ts: '2026-12-13T21:01:05Z', session: 'g25', tool: 'Read', summary: 'read a file' });   // drains the wake
  common.appendRecord(dir, { type: 'observation', ts: '2026-12-13T21:01:09Z', session: 'g25', tool: 'post_to_chat', summary: 'The background job is done' });
  for (const rebuild of [false, true]) {
    assert.ok(ix.buildIndex(dir, { rebuild }).ok);
    const a = episodeOf(dir, 'cobalt AND umbrellas');
    assert.ok(a && /Seven cobalt umbrellas/.test(a.told || ''), (rebuild ? 'rebuild: ' : '') + 'A was given the wake\'s answer: ' + JSON.stringify(a));
  }
  assert.ok(!require(path.join(S, 'recall-dates.js')).dayRecall(dir, '2026-12-13').some((x) => !x.text.replace(/^USER:\s*/, '').trim()), 'an empty boundary row shows in date recall');
}, true);
test('G26 8,000 rows after one late prompt index in seconds, not minutes', () => {
  const dir = guardDir(); const ix = require(path.join(S, 'recall-index.js'));
  const lines = [JSON.stringify({ type: 'user_prompt', ts: '2026-12-13T22:00:00Z', session: 'g26', message: 'first question' }),
    JSON.stringify({ type: 'user_prompt', ts: '2026-12-13T22:00:01Z', session: 'g26', message: 'late question', clerk_eid: 'e-g26' })];
  for (let i = 0; i < 8000; i++) lines.push(JSON.stringify({ type: 'observation', ts: '2026-12-13T22:00:02Z', session: 'g26', tool: 'Read', summary: 'row ' + i }));
  fs.writeFileSync(path.join(dir, 'observations.jsonl'), lines.join('\n') + '\n');
  const t0 = Date.now(); assert.ok(ix.buildIndex(dir).ok); const ms = Date.now() - t0;
  assert.ok(ms < 8000, 'indexing took ' + ms + ' ms');
}, true);
