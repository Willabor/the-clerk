/**
 * The Clerk v1.3 - pins for Uran's review of c3eb57f3 (P1: no record may vanish from the source log): no truncating
 * create, one append guard shared with the rotator's rename, and the guard under contention. Part of
 * tests/test-review-03263ccf.js (same queue; run that file).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { queue, tmp, S, spawnSync } = require('./test-review-03263ccf.js');
const test = (name, fn, needsSqlite = false) => queue.push([name, fn, needsSqlite]);

test('C6 a record another writer adds between the absence check and the first write is never truncated away', () => {
  const dir = path.join(tmp('clerk-c6-'), '.claude', 'clerk'); fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'observations.jsonl');
  const common = require(path.join(S, 'common.js')); const rotate = require(path.join(S, 'rotate.js'));
  const realExists = fs.existsSync; let armed = true;
  // The "other writer": the first time anyone asks whether the live log exists, a record lands, then the answer is "no".
  fs.existsSync = (f) => { if (armed && path.resolve(String(f)) === path.resolve(log)) { armed = false; realExists(log) || fs.appendFileSync(log, '{"other":1}\n'); return false; } return realExists(f); };
  try {
    common.appendRecord(dir, { mine: 1 });
    const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.ok(lines.includes('{"other":1}') || armed, 'appendRecord truncated a concurrent record: ' + JSON.stringify(lines));
    // rotation: a capture creates the new live file right after the rename, before the summary is written
    fs.writeFileSync(log, Array.from({ length: 40 }, (_, i) => JSON.stringify({ type: 'observation', n: i })).join('\n') + '\n');
    armed = true;
    const realRename = fs.renameSync;
    fs.renameSync = (a, b) => { realRename(a, b); if (path.resolve(String(a)) === path.resolve(log)) fs.appendFileSync(log, '{"late":1}\n'); };
    try { assert.ok(rotate.maybeRotate(dir, 1), 'rotated'); } finally { fs.renameSync = realRename; }
    const live = fs.readFileSync(log, 'utf8');
    assert.ok(live.includes('{"late":1}'), 'the rotation summary write erased a record written after the rename: ' + live.slice(0, 200));
  } finally { fs.existsSync = realExists; }
});

test('C7 a writer that opened the live log and paused before its write never loses the record to a rotation', () => {
  const dir = path.join(tmp('clerk-c7-'), '.claude', 'clerk'); fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'observations.jsonl');
  const common = require(path.join(S, 'common.js')); const rotate = require(path.join(S, 'rotate.js'));
  fs.writeFileSync(log, Array.from({ length: 40 }, (_, i) => JSON.stringify({ type: 'observation', n: i, alpha: 1 })).join('\n') + '\n');
  const all = () => {
    let t = ''; for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      if (/^observations.*\.jsonl$/.test(f)) t += fs.readFileSync(p, 'utf8');
      if (/^observations.*\.jsonl\.gz$/.test(f)) t += require('zlib').gunzipSync(fs.readFileSync(p)).toString('utf8');
    }
    return t;
  };
  // The writer: holds the append guard the way appendRecord does, opens the file, and pauses (the rotator runs now).
  const hold = common.withAppendGuard ? (fn) => common.withAppendGuard(dir, fn, 1000) : (fn) => ({ held: true, value: fn() });
  hold(() => {
    const fd = fs.openSync(log, 'a');
    const r = rotate.maybeRotate(dir, 1);   // a real rotation attempt while the writer is between open and write
    fs.writeSync(fd, JSON.stringify({ type: 'observation', beta: 1 }) + '\n'); fs.closeSync(fd);
    return r;
  });
  assert.ok(all().includes('"beta":1'), 'the paused writer\'s record is in neither the live log nor an archive');
  assert.ok(rotate.maybeRotate(dir, 1), 'the deferred rotation runs on the next call');
  assert.ok(all().includes('"beta":1') && all().includes('"alpha":1'), 'after the rotation both records are kept');
});

// ---------- the append guard under contention (Uran's acceptance checks for the guard, review of c3eb57f3) ----------
function guardDir() { const d = path.join(tmp('clerk-g-'), '.claude', 'clerk'); fs.mkdirSync(d, { recursive: true }); return d; }
const lines = (dir) => {
  let t = ''; for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (/^observations.*\.jsonl$/.test(f)) t += fs.readFileSync(p, 'utf8');
    if (/^observations.*\.jsonl\.gz$/.test(f)) t += require('zlib').gunzipSync(fs.readFileSync(p)).toString('utf8');
  }
  return t.split('\n').filter(Boolean);
};
const count = (dir, key) => lines(dir).filter((l) => l.includes(key)).length;
test('G1 a LIVE holder older than any age limit keeps the guard: rotation defers; a timed-out writer saves a pending record; release -> exactly once', () => {
  const dir = guardDir(); const common = require(path.join(S, 'common.js')); const rotate = require(path.join(S, 'rotate.js'));
  const log = path.join(dir, 'observations.jsonl'); const lock = path.join(dir, '.append.lock');
  fs.writeFileSync(log, Array.from({ length: 40 }, (_, i) => JSON.stringify({ type: 'observation', n: i, alpha: 1 })).join('\n') + '\n');
  fs.writeFileSync(lock, process.pid + ':livebutold'); const old = new Date(Date.now() - 60000); fs.utimesSync(lock, old, old);
  assert.strictEqual(rotate.maybeRotate(dir, 1), false, 'rotation must defer while a live owner holds the guard');
  assert.ok(fs.existsSync(log) && fs.existsSync(lock), 'the live owner lost its guard or its file');
  process.env.CLERK_APPEND_WAIT_MS = '150';
  try { common.appendRecord(dir, { type: 'observation', gamma: 1 }); } finally { delete process.env.CLERK_APPEND_WAIT_MS; }
  assert.strictEqual(count(dir, '"gamma":1'), 0, 'a writer that timed out wrote without the guard');
  assert.strictEqual(fs.readdirSync(path.join(dir, 'pending')).filter((f) => f.endsWith('.json')).length, 1, 'no pending record kept');
  fs.unlinkSync(lock);                                   // the live owner finishes
  common.appendRecord(dir, { type: 'observation', delta: 1 });
  assert.strictEqual(count(dir, '"gamma":1'), 1, 'the pending record was not written exactly once');
  assert.strictEqual(count(dir, '"delta":1'), 1);
  assert.ok(rotate.maybeRotate(dir, 1), 'the deferred rotation runs once the guard is free');
  for (const k of ['"gamma":1', '"delta":1']) assert.strictEqual(count(dir, k), 1, k + ' after the rotation');
  assert.strictEqual(count(dir, '"alpha":1'), 40);
});
test('G2 a guard whose owner process is dead is broken and the append goes through', () => {
  const dir = guardDir(); const common = require(path.join(S, 'common.js'));
  const k = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
  const deadPid = Number(k.stdout.trim()); assert.ok(deadPid > 0);
  fs.writeFileSync(path.join(dir, '.append.lock'), deadPid + ':crashed');
  common.appendRecord(dir, { type: 'observation', after: 1 });
  assert.strictEqual(count(dir, '"after":1'), 1);
  assert.ok(!fs.existsSync(path.join(dir, '.append.lock')), 'the dead guard (or ours) was left behind');
});
test('G3 a holder releases only its own guard', () => {
  const dir = guardDir(); const common = require(path.join(S, 'common.js')); const lock = path.join(dir, '.append.lock');
  common.withAppendGuard(dir, () => { fs.writeFileSync(lock, process.pid + ':someone-else'); }, 500);
  assert.strictEqual(fs.readFileSync(lock, 'utf8'), process.pid + ':someone-else', 'the release removed a guard it did not own');
});
