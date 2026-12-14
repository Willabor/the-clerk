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
  const rotate = require(path.join(S, 'rotate.js'));
  fs.writeFileSync(log, Array.from({ length: 40 }, (_, i) => JSON.stringify({ type: 'observation', n: i, alpha: 1 })).join('\n') + '\n');
  // The writer, exactly as appendRecord does it: its own marker first, then open; it pauses; a real rotation runs.
  fs.mkdirSync(path.join(dir, 'writers'), { recursive: true });
  const marker = path.join(dir, 'writers', process.pid + '-c7paused'); fs.writeFileSync(marker, String(process.pid));
  const fd = fs.openSync(log, 'a');
  rotate.maybeRotate(dir, 1);
  fs.writeSync(fd, JSON.stringify({ type: 'observation', beta: 1 }) + '\n'); fs.closeSync(fd); fs.unlinkSync(marker);
  assert.strictEqual(count(dir, '"beta":1'), 1, 'the paused writer\'s record is in neither the live log nor an archive');
  assert.ok(rotate.maybeRotate(dir, 1), 'the deferred rotation runs on the next call');
  assert.strictEqual(count(dir, '"beta":1'), 1); assert.strictEqual(count(dir, '"alpha":1'), 40);
});

// ---------- per-process markers under contention (Uran's acceptance checks, reviews of c3eb57f3 and a0e6b94f) ----------
function guardDir() { const d = path.join(tmp('clerk-g-'), '.claude', 'clerk'); fs.mkdirSync(d, { recursive: true }); return d; }
function lines(dir) {
  let t = ''; for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (/^observations.*\.jsonl$/.test(f)) t += fs.readFileSync(p, 'utf8');
    if (/^observations.*\.jsonl\.gz$/.test(f)) t += require('zlib').gunzipSync(fs.readFileSync(p)).toString('utf8');
  }
  return t.split('\n').filter(Boolean);
}
function count(dir, key) { return lines(dir).filter((l) => l.includes(key)).length; }
const bigLog = (dir) => fs.writeFileSync(path.join(dir, 'observations.jsonl'), Array.from({ length: 40 }, (_, i) => JSON.stringify({ type: 'observation', n: i, alpha: 1 })).join('\n') + '\n');
const mark = (dir, kind, name) => { fs.mkdirSync(path.join(dir, kind), { recursive: true }); const f = path.join(dir, kind, name); fs.writeFileSync(f, ''); const old = new Date(Date.now() - 60000); fs.utimesSync(f, old, old); return f; };
const deadPid = () => Number(spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim());
test('G1 a LIVE writer marker of any age defers rotation; it is never removed by anyone else', () => {
  const dir = guardDir(); bigLog(dir); const rotate = require(path.join(S, 'rotate.js'));
  const w = mark(dir, 'writers', process.pid + '-oldbutlive');     // empty file, 60 s old, owner alive
  assert.strictEqual(rotate.maybeRotate(dir, 1), false, 'rotation must defer while a live writer is mid-append');
  require(path.join(S, 'common.js')).appendRecord(dir, { type: 'observation', other: 1 });
  assert.ok(fs.existsSync(w), 'another process\'s live marker was removed');
  fs.unlinkSync(w);
  assert.ok(rotate.maybeRotate(dir, 1), 'rotation runs once the writer is done');
  assert.strictEqual(count(dir, '"other":1'), 1); assert.strictEqual(count(dir, '"alpha":1'), 40);
});
test('G2 a writer that times out behind a LIVE rotation saves a pending record; the next writer adds it exactly once', () => {
  const dir = guardDir(); const common = require(path.join(S, 'common.js'));
  const r = mark(dir, 'rotating', process.pid + '-stuckrotation');
  process.env.CLERK_APPEND_WAIT_MS = '150';
  try { common.appendRecord(dir, { type: 'observation', gamma: 1 }); } finally { delete process.env.CLERK_APPEND_WAIT_MS; }
  assert.strictEqual(count(dir, '"gamma":1'), 0, 'a writer wrote while a live rotation marker existed');
  assert.strictEqual(fs.readdirSync(path.join(dir, 'pending')).filter((f) => f.endsWith('.json')).length, 1, 'no pending record kept');
  assert.ok(fs.existsSync(r), 'the live rotation marker was removed by a writer');
  fs.unlinkSync(r);
  common.appendRecord(dir, { type: 'observation', delta: 1 }); common.appendRecord(dir, { type: 'observation', eps: 1 });
  assert.strictEqual(count(dir, '"gamma":1'), 1, 'the pending record was not written exactly once');
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'pending')), []);
});
test('G3 markers of DEAD owners are removed by name and stop nobody', () => {
  const dir = guardDir(); bigLog(dir); const common = require(path.join(S, 'common.js')); const rotate = require(path.join(S, 'rotate.js'));
  const d1 = deadPid(); const w = mark(dir, 'writers', d1 + '-crashedwriter'); const r = mark(dir, 'rotating', d1 + '-crashedrotation');
  common.appendRecord(dir, { type: 'observation', after: 1 });
  assert.ok(!fs.existsSync(r), 'the dead rotation marker was left'); assert.strictEqual(count(dir, '"after":1'), 1);
  assert.ok(rotate.maybeRotate(dir, 1), 'a dead writer marker blocked the rotation'); assert.ok(!fs.existsSync(w));
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'writers')), []); assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'rotating')), []);
});
test('G4 one rotation at a time: a LIVE rotator marker makes a second rotation defer; a dead one does not', () => {
  const dir = guardDir(); bigLog(dir); const rotate = require(path.join(S, 'rotate.js'));
  const live = mark(dir, 'rotators', process.pid + '-otherrotation');
  assert.strictEqual(rotate.maybeRotate(dir, 1), false, 'two rotations ran at once');
  fs.unlinkSync(live); mark(dir, 'rotators', deadPid() + '-crashedrotation');
  assert.ok(rotate.maybeRotate(dir, 1), 'a dead rotator blocked rotation'); assert.strictEqual(count(dir, '"alpha":1'), 40);
});
test('G5 a marker folder that cannot be read counts as busy: rotation defers, a writer saves its record as pending', () => {
  const dir = guardDir(); bigLog(dir); const rotate = require(path.join(S, 'rotate.js')); const common = require(path.join(S, 'common.js'));
  fs.writeFileSync(path.join(dir, 'writers'), 'not a folder');
  assert.strictEqual(rotate.maybeRotate(dir, 1), false, 'rotation ran although the writer markers could not be read');
  fs.unlinkSync(path.join(dir, 'writers'));
  fs.rmSync(path.join(dir, 'rotating'), { recursive: true, force: true }); fs.writeFileSync(path.join(dir, 'rotating'), 'not a folder');
  process.env.CLERK_APPEND_WAIT_MS = '60'; const t0 = Date.now();
  try { common.appendRecord(dir, { type: 'observation', unsure: 1 }); } finally { delete process.env.CLERK_APPEND_WAIT_MS; }
  assert.ok(Date.now() - t0 < 1000, 'the writer did not respect its deadline');
  assert.strictEqual(count(dir, '"unsure":1'), 0); assert.strictEqual(fs.readdirSync(path.join(dir, 'pending')).filter((f) => f.endsWith('.json')).length, 1);
});
function pendingOf(dir, rec, claimPid) {
  const d = path.join(dir, 'pending'); fs.mkdirSync(d, { recursive: true });
  const base = `${Date.now()}-${process.pid}-${require('crypto').randomBytes(4).toString('hex')}.json`;
  const name = claimPid ? `${base}.${claimPid}-deadbeef.claim` : base;
  fs.writeFileSync(path.join(d, name), JSON.stringify(rec) + '\n'); return name;
}
test('G6 saved records: a dead claimer\'s claim is recovered; one already appended is not appended again, also after a rotation', () => {
  const dir = guardDir(); const common = require(path.join(S, 'common.js')); const rotate = require(path.join(S, 'rotate.js'));
  const d1 = deadPid();
  pendingOf(dir, { type: 'observation', claimedThenDied: 1, clerk_eid: 'e-claimed' }, d1);          // died right after the claim
  common.appendRecord(dir, { type: 'observation', tick: 1 });
  assert.strictEqual(count(dir, '"claimedThenDied":1'), 1, 'a claim left by a dead claimer was not recovered');
  // died after its append, before removing the claim: the record is in the log already
  const rec = { type: 'observation', appendedThenDied: 1, clerk_eid: 'e-appended' };
  fs.appendFileSync(path.join(dir, 'observations.jsonl'), JSON.stringify(rec) + '\n');
  pendingOf(dir, rec, d1);
  bigLog(dir); fs.appendFileSync(path.join(dir, 'observations.jsonl'), JSON.stringify(rec) + '\n');
  assert.ok(rotate.maybeRotate(dir, 1), 'rotation between the cut and the retry');
  common.appendRecord(dir, { type: 'observation', tick: 2 });
  assert.strictEqual(count(dir, '"appendedThenDied":1'), 1, 'an already-appended saved record was written again');
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'pending')), []);
});
test('G7 two identical events are two records; two drains of the same saved record write it once', () => {
  const dir = guardDir(); const common = require(path.join(S, 'common.js'));
  const r = mark(dir, 'rotating', process.pid + '-holdwriters');
  process.env.CLERK_APPEND_WAIT_MS = '30';
  try { for (let i = 0; i < 2; i++) common.appendRecord(dir, { type: 'observation', same: 1 }); } finally { delete process.env.CLERK_APPEND_WAIT_MS; }
  fs.unlinkSync(r);
  const log = path.join(dir, 'observations.jsonl');
  common.drainPending(dir, log); common.drainPending(dir, log);
  assert.strictEqual(count(dir, '"same":1'), 2, 'two identical submissions must appear twice, each once');
});
test('G8 the prompt hook answers inside its budget while a live rotation holds writers back', () => {
  const p = tmp('clerk-g8-'); const dir = path.join(p, '.claude', 'clerk'); fs.mkdirSync(dir, { recursive: true });
  mark(dir, 'rotating', process.pid + '-slowrotation');
  const t0 = Date.now();
  const k = spawnSync(process.execPath, [path.join(S, 'user-prompt.js')], { input: JSON.stringify({ session_id: 's', cwd: p, prompt: 'hello there' }),
    encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: p, CLERK_OFF: '', CLERK_SKILL_DIRS: tmp('clerk-g8-sk-') }, timeout: 5000 });
  const ms = Date.now() - t0;
  assert.ok(ms < 4500, 'the hook took ' + ms + ' ms'); assert.match(String(k.stdout), /"continue":true/);
  assert.strictEqual(fs.readdirSync(path.join(dir, 'pending')).filter((f) => f.endsWith('.json')).length, 1, 'the prompt was not saved');
});
test('G9 a writer that cannot publish its marker saves the record instead of writing unguarded or losing it', () => {
  const dir = guardDir(); const common = require(path.join(S, 'common.js'));
  fs.writeFileSync(path.join(dir, 'writers'), 'not a folder');
  common.appendRecord(dir, { type: 'observation', noMarker: 1 });
  assert.strictEqual(count(dir, '"noMarker":1'), 0, 'written without a marker');
  fs.unlinkSync(path.join(dir, 'writers'));
  common.appendRecord(dir, { type: 'observation', later: 1 });
  assert.strictEqual(count(dir, '"noMarker":1'), 1, 'the saved record was not written exactly once');
});
test('G10 eight parallel writers with large records and a rotation in between: every line whole, every record once', async () => {
  const { spawn } = require('child_process');
  const dir = guardDir(); const common = path.join(S, 'common.js'); const rot = path.join(S, 'rotate.js');
  const code = `const c=require(${JSON.stringify(common)}),r=require(${JSON.stringify(rot)});const w=process.argv[1];
    for(let i=0;i<25;i++){c.appendRecord(${JSON.stringify(dir)},{type:'observation',w,i,pad:'x'.repeat(6000)});if(i%5===0)r.maybeRotate(${JSON.stringify(dir)},40000);}`;
  await Promise.all(Array.from({ length: 8 }, (_, w) => new Promise((ok, no) => {
    const k = spawn(process.execPath, ['-e', code, 'w' + w], { stdio: 'ignore' }); k.on('close', (c) => (c === 0 ? ok() : no(new Error('writer exit ' + c))));
  })));
  const all = lines(dir);
  for (const l of all) JSON.parse(l);                                // throws on a torn or mixed line
  const recs = all.map((l) => JSON.parse(l)).filter((r) => r.w);
  const keys = new Set(recs.map((r) => r.w + ':' + r.i));
  assert.strictEqual(recs.length, 200, 'records: ' + recs.length); assert.strictEqual(keys.size, 200);
  assert.ok(fs.readdirSync(dir).some((f) => /_archive_/.test(f)), 'no rotation happened in this run');
});
test('G6b the cut after the append, then a rotation, with the archive stamped exactly at the submission time: once', () => {
  const dir = guardDir(); const common = require(path.join(S, 'common.js')); const rotate = require(path.join(S, 'rotate.js'));
  const rec = { type: 'observation', boundary: 1, clerk_eid: 'e-boundary' };
  const name = pendingOf(dir, rec, deadPid());                       // claimed, appended below, cleanup interrupted
  const submitted = Number(name.split('-')[0]);
  bigLog(dir); fs.appendFileSync(path.join(dir, 'observations.jsonl'), JSON.stringify(rec) + '\n');
  assert.ok(rotate.maybeRotate(dir, 1));
  for (const f of fs.readdirSync(dir)) if (/_archive_/.test(f)) fs.utimesSync(path.join(dir, f), submitted / 1000, submitted / 1000);
  common.appendRecord(dir, { type: 'observation', tick: 3 });
  assert.strictEqual(count(dir, '"boundary":1'), 1, 'the record at the time boundary was written again');
});
test('G11 an archive compressed between the listing and its read makes the lookup unsure: the claim is kept, then written once', () => {
  const dir = guardDir(); const common = require(path.join(S, 'common.js')); const rotate = require(path.join(S, 'rotate.js'));
  const rec = { type: 'observation', compressedMeanwhile: 1, clerk_eid: 'e-gz' };
  pendingOf(dir, rec, deadPid());
  bigLog(dir); fs.appendFileSync(path.join(dir, 'observations.jsonl'), JSON.stringify(rec) + '\n');
  // a rotation that renames but has not compressed yet: the archive is a plain .jsonl
  const realGz = require('zlib').gzipSync; let plain;
  const comp = rotate.maybeRotate; // run the real rotation, then put the plain archive back to simulate "not compressed yet"
  assert.ok(comp(dir, 1));
  const gz = fs.readdirSync(dir).find((f) => /_archive_.*\.gz$/.test(f)); plain = gz.replace(/\.gz$/, '');
  fs.writeFileSync(path.join(dir, plain), require('zlib').gunzipSync(fs.readFileSync(path.join(dir, gz)))); fs.unlinkSync(path.join(dir, gz));
  // the lookup lists the plain archive; just before it is read, compression publishes the .gz and removes the plain file
  const realRead = fs.readFileSync; let fired = false;
  fs.readFileSync = function (f, ...a) {
    if (!fired && String(f).endsWith(plain)) { fired = true; fs.writeFileSync(path.join(dir, plain + '.gz'), realGz(realRead(f))); fs.unlinkSync(f); }
    return realRead.call(this, f, ...a);
  };
  try { common.appendRecord(dir, { type: 'observation', tick: 4 }); } finally { fs.readFileSync = realRead; }
  assert.ok(fired, 'the compression pause was not reached');
  assert.strictEqual(count(dir, '"compressedMeanwhile":1'), 1, 'written again although it was in the archive');
  common.appendRecord(dir, { type: 'observation', tick: 5 });      // a later writer looks again (claim of a live pid is ours: retried after exit)
  assert.strictEqual(count(dir, '"compressedMeanwhile":1'), 1);
});
test('G12 a reply saved during a rotation and written after the next prompt is never paired with that next prompt', () => {
  const dir = guardDir(); const common = require(path.join(S, 'common.js')); const ix = require(path.join(S, 'recall-index.js'));
  const ts = '2026-12-13T12:00:00Z';
  common.appendRecord(dir, { type: 'user_prompt', ts, session: 's', message: 'how many cobalt umbrellas' });
  const r = mark(dir, 'rotating', process.pid + '-holdreply');
  process.env.CLERK_APPEND_WAIT_MS = '30';
  try { common.appendRecord(dir, { type: 'observation', ts, session: 's', tool: 'post_to_chat', summary: 'Seven cobalt umbrellas on shelf' }); }
  finally { delete process.env.CLERK_APPEND_WAIT_MS; }
  fs.unlinkSync(r);
  common.appendRecord(dir, { type: 'user_prompt', ts, session: 's', message: 'where are the orchard peaches' });   // drains the reply after itself
  const b = ix.buildIndex(dir); assert.ok(b.ok, JSON.stringify(b));
  const db = new (require('node:sqlite').DatabaseSync)(path.join(dir, ix.INDEX_FILE));
  try {
    const told = db.prepare("SELECT told FROM episodes WHERE ask LIKE '%orchard%'").get();
    assert.ok(!told || !told.told || !/cobalt/.test(told.told), 'the late reply was paired with the NEXT prompt: ' + JSON.stringify(told));
    assert.ok(db.prepare("SELECT count(*) n FROM hits WHERE hits MATCH 'cobalt AND shelf'").get().n >= 1, 'the late reply is not searchable');
  } finally { db.close(); }
}, true);
test('G13 fresh saved records always make progress in the hook, even when the uncertain lookup can never finish', () => {
  const dir = guardDir(); const common = require(path.join(S, 'common.js'));
  const d1 = deadPid();
  pendingOf(dir, { type: 'observation', unsure: 1, clerk_eid: 'e-unsure' }, d1);                    // needs the lookup
  for (let i = 0; i < 5; i++) pendingOf(dir, { type: 'observation', fresh: i, clerk_eid: 'e-fresh-' + i });   // never claimed
  const realRead = fs.readFileSync;                                     // every archive/log read is very slow
  fs.writeFileSync(path.join(dir, 'observations.jsonl'), '');
  fs.readFileSync = function (f, ...a) { if (/observations/.test(String(f))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400); return realRead.call(this, f, ...a); };
  const t0 = Date.now();
  try { common.appendRecord(dir, { type: 'observation', now: 1 }); } finally { fs.readFileSync = realRead; }
  assert.ok(Date.now() - t0 < 1500, 'the hook waited ' + (Date.now() - t0) + ' ms');
  for (let i = 0; i < 5; i++) assert.strictEqual(count(dir, '"fresh":' + i), 1, 'fresh record ' + i);
  assert.strictEqual(count(dir, '"now":1'), 1);
  assert.strictEqual(count(dir, '"unsure":1'), 0, 'the uncertain one was written without a finished lookup');
  assert.strictEqual(common.recoverPending(dir), 1, 'the background recovery (long budget) writes the uncertain one');
  assert.strictEqual(count(dir, '"unsure":1'), 1); assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'pending')), []);
});
test('G14 reverse case: prompt A live, prompt B saved, B\'s reply live first -> A never gets B\'s reply; all searchable', () => {
  const dir = guardDir(); const common = require(path.join(S, 'common.js')); const ix = require(path.join(S, 'recall-index.js'));
  common.appendRecord(dir, { type: 'user_prompt', ts: '2026-12-13T12:00:00Z', session: 's', message: 'how many cobalt umbrellas' });
  common.appendRecord(dir, { type: 'observation', ts: '2026-12-13T12:00:05Z', session: 's', tool: 'post_to_chat', summary: 'Seven cobalt umbrellas on shelf' });
  const r = mark(dir, 'rotating', process.pid + '-holdprompt');
  process.env.CLERK_APPEND_WAIT_MS = '30';
  try { common.appendRecord(dir, { type: 'user_prompt', ts: '2026-12-13T12:01:00Z', session: 's', message: 'where are the orchard peaches' }); }
  finally { delete process.env.CLERK_APPEND_WAIT_MS; }
  fs.unlinkSync(r);
  common.appendRecord(dir, { type: 'observation', ts: '2026-12-13T12:01:09Z', session: 's', tool: 'post_to_chat', summary: 'Peaches are in orchard row three' });   // drains B after itself
  assert.ok(ix.buildIndex(dir).ok);
  const db = new (require('node:sqlite').DatabaseSync)(path.join(dir, ix.INDEX_FILE));
  try {
    const a = db.prepare("SELECT told FROM episodes WHERE ask LIKE '%cobalt%'").get();
    assert.ok(!a || !a.told || !/peaches/i.test(a.told), "prompt A inherited B's reply: " + JSON.stringify(a));
    const b = db.prepare("SELECT told FROM episodes WHERE ask LIKE '%orchard%'").get();
    assert.ok(!b || !b.told || !/cobalt/.test(b.told), "prompt B got A's reply: " + JSON.stringify(b));
    for (const w of ['cobalt AND shelf', 'peaches AND row', 'orchard AND peaches']) assert.ok(db.prepare('SELECT count(*) n FROM hits WHERE hits MATCH ?').get(w).n >= 1, w + ' not searchable');
  } finally { db.close(); }
}, true);
test('G15 reverse case, answer side: the reply to a saved prompt does not name the earlier prompt as its question', () => {
  const dir = guardDir(); const common = require(path.join(S, 'common.js')); const ix = require(path.join(S, 'recall-index.js'));
  common.appendRecord(dir, { type: 'user_prompt', ts: '2026-12-13T13:00:00Z', session: 't', message: 'Count the cobalt umbrellas' });
  const r = mark(dir, 'rotating', process.pid + '-holdprompt2');
  process.env.CLERK_APPEND_WAIT_MS = '30';
  try { common.appendRecord(dir, { type: 'user_prompt', ts: '2026-12-13T13:01:00Z', session: 't', message: 'Check the orchard peaches' }); }
  finally { delete process.env.CLERK_APPEND_WAIT_MS; }
  fs.unlinkSync(r);
  common.appendRecord(dir, { type: 'observation', ts: '2026-12-13T13:01:09Z', session: 't', tool: 'post_to_chat', summary: 'Nine orchard peaches in crate' });
  assert.ok(ix.buildIndex(dir).ok);
  const db = new (require('node:sqlite').DatabaseSync)(path.join(dir, ix.INDEX_FILE));
  try {
    const h = db.prepare("SELECT e.ask FROM hits h LEFT JOIN episodes e ON e.ep = h.ep WHERE hits MATCH 'nine AND crate'").get();
    assert.ok(h, 'the reply is not searchable');
    assert.ok(!h.ask || !/cobalt/.test(h.ask), "the reply names the EARLIER prompt as its question: " + JSON.stringify(h));
  } finally { db.close(); }
}, true);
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
