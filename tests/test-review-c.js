/**
 * The Clerk v1.3 — pins for Uran's second round on e483696f (R1-R5 and the storage-retry observation), part of
 * tests/test-review-03263ccf.js (same queue; run that file).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { queue, tmp, S, spawnSync } = require('./test-review-03263ccf.js');
const B = require('./test-review-b.js');
const test = (name, fn, needsSqlite = false) => queue.push([name, fn, needsSqlite]);
// CLERK_UNINSTALL=<uninstall.js> runs another tree's uninstaller (the red run on the reviewed head).
const UNINSTALL = process.env.CLERK_UNINSTALL || path.join(__dirname, '..', 'uninstall.js');

// ---------- R1: one generation of the log and the index per operation ----------
const day = '2025-07-18';
const rec = (o) => JSON.stringify(o) + '\n';
const ask = (m, s) => rec({ type: 'user_prompt', ts: day + 'T10:00:00Z', message: m, session: s });
const tell = (m, s) => rec({ type: 'observation', ts: day + 'T10:05:00Z', tool: 'post_to_chat', summary: m, session: s });
function gen() {
  const dir = path.join(tmp('clerk-r1-'), '.claude', 'clerk'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'observations.jsonl');
  fs.writeFileSync(file, ask('apricot orchard north', 'one') + tell('orchard count 72', 'one'));
  const rotate = () => {
    if (!require(path.join(S, 'rotate.js')).maybeRotate(dir, 1)) throw new Error('no rotation');
    fs.appendFileSync(file, ask('cobalt shelves west', 'two') + tell('cobalt count 13', 'two'));
  };
  const ix = require(path.join(S, fs.existsSync(path.join(S, 'recall-index.js')) ? 'recall-index.js' : 'recall.js'));
  const build = (o) => { const r = ix.buildIndex(dir, o); if (!r.ok) throw new Error(r.why); };
  const day1 = () => require(path.join(S, 'recall-dates.js')).dayRecall(dir, day).map((r) => r.text + ' => ' + r.told).sort();
  return { dir, file, rotate, build, day1 };
}
const ONCE = ['USER: apricot orchard north => orchard count 72', 'USER: cobalt shelves west => cobalt count 13'];

test('R1a the log rotates while a build reads it: every record once, now and after the next builds', () => {
  const g = gen();
  // Rotate right after the builder has read the live bytes (the first read of that file), before it publishes.
  const readSync = fs.readSync; let rotated = 0;
  fs.readSync = function (...a) { const n = readSync.apply(this, a); if (!rotated) { rotated++; fs.readSync = readSync; g.rotate(); } return n; };
  try { g.build(); } finally { fs.readSync = readSync; }
  assert.strictEqual(rotated, 1, 'the schedule was not hit');
  assert.deepStrictEqual(g.day1(), ONCE, 'right after the build');
  g.build(); assert.deepStrictEqual(g.day1(), ONCE, 'next build');
  g.build(); assert.deepStrictEqual(g.day1(), ONCE, 'third build');
  g.build({ rebuild: true }); assert.deepStrictEqual(g.day1(), ONCE, 'rebuild');
}, true);

test('R1b a build of a rotated log between the hit and its episode: a hit keeps its OWN request and answer', () => {
  const g = gen(); g.build();
  const recall = require(path.join(S, 'recall.js'));
  const q = () => recall.query(g.dir, 'apricot orchard').map((x) => [x.text, x.ask, x.told].join(' | '));
  const want = ['USER: apricot orchard north | apricot orchard north | orchard count 72'];
  assert.deepStrictEqual(q(), want);
  const proto = require('node:sqlite').StatementSync.prototype; const all = proto.all; let fired = false;
  proto.all = function (...a) {
    const rows = all.apply(this, a);
    if (!fired && rows.some((x) => x.text && String(x.text).includes('apricot orchard north'))) {
      fired = true; proto.all = all; g.rotate();
      const c = spawnSync(process.execPath, [path.join(S, 'recall.js'), '--index', '--dir', g.dir], { encoding: 'utf8', timeout: 20000 });
      assert.ok(c.status === 0 && /index ok/.test(c.stdout), 'the second writer failed: ' + c.stdout + c.stderr);
    }
    return rows;
  };
  let during; try { during = q(); } finally { proto.all = all; }
  assert.ok(fired, 'the schedule was not hit');
  assert.deepStrictEqual(during, want, 'a hit was paired with another generation\'s episode');
  assert.deepStrictEqual(q(), want);
}, true);

// ---------- R4: exactly the hooks this install owns ----------
test('R4 a neighbour tool\'s run.js hook and its matcher stay; uninstall leaves it too', () => {
  const h = B.v12Home();
  const s = JSON.parse(fs.readFileSync(h.settings, 'utf8'));
  const neighbour = { matcher: 'startup', hooks: [{ type: 'command', command: 'node /opt/bookclerk/run.js daily.js', timeout: 7 }] };
  s.hooks.SessionStart.unshift(JSON.parse(JSON.stringify(neighbour)));
  fs.writeFileSync(h.settings, JSON.stringify(s, null, 2));
  assert.strictEqual(B.install(h).status, 0);
  const after = JSON.parse(fs.readFileSync(h.settings, 'utf8')).hooks.SessionStart;
  assert.deepStrictEqual(after.filter((g) => g.matcher === 'startup'), [neighbour], 'the neighbour was changed');
  const mine = after.filter((g) => g.hooks.some((x) => x.command.includes(h.clerk.replace(/\\/g, '/') + '/run.js')));
  assert.strictEqual(mine.length, 1); assert.strictEqual(mine[0].matcher, '', 'Clerk sits under another matcher');
  B.oneClerkHandlerEach(h);
  const u = spawnSync(process.execPath, [UNINSTALL], { encoding: 'utf8', env: B.childEnv(h) });
  assert.strictEqual(u.status, 0, u.stdout + u.stderr);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(h.settings, 'utf8')).hooks.SessionStart, [neighbour], 'uninstall touched the neighbour');
});
test('R4 a home with a space in its path: the migrated hooks really run', () => {
  const h = B.v12Home();
  const spaced = path.join(h.home, 'my clerk'); fs.renameSync(h.clerk, spaced);
  const s = fs.readFileSync(h.settings, 'utf8').split(h.clerk.replace(/\\/g, '/')).join(spaced.replace(/\\/g, '/'));
  // v1.2 with a corrected, quoted entry: it works before the migration
  fs.writeFileSync(h.settings, s.replace(/"node ([^"]+?\.js)"/g, (m, p) => JSON.stringify(`node "${p.replace(/ ([a-z-]+\.js)$/, '')}"`)));
  h.clerk = spaced;
  const proj = tmp('clerk-r4p-');
  assert.strictEqual(B.startSession(h, proj), 1, 'the quoted v1.2 entry did not run');
  assert.strictEqual(B.install(h).status, 0);
  assert.strictEqual(B.startSession(h, proj), 2, 'the migrated entry did not run');
  const ups = JSON.parse(fs.readFileSync(h.settings, 'utf8')).hooks.UserPromptSubmit[0].hooks[0].command;
  const r = spawnSync(ups, { shell: true, input: JSON.stringify({ session_id: 'b2', cwd: proj, prompt: 'hello' }), encoding: 'utf8', env: B.childEnv(h, { CLAUDE_PROJECT_DIR: proj, CLERK_RECALL: '0' }) });
  assert.strictEqual(r.status, 0, r.stderr);
});

// ---------- R5: uninstall removes the program ----------
test('R5 uninstall removes the program files, keeps logs and other files, and a second run is clean', () => {
  const h = B.v12Home(); assert.strictEqual(B.install(h).status, 0);
  fs.writeFileSync(path.join(h.clerk, 'notes.txt'), 'mine');
  const un = () => spawnSync(process.execPath, [UNINSTALL], { encoding: 'utf8', env: B.childEnv(h) });
  const u = un(); assert.strictEqual(u.status, 0, u.stdout + u.stderr);
  for (const f of ['run.js', 'active.json', 'versions', 'scripts']) assert.ok(!fs.existsSync(path.join(h.clerk, f)), f + ' is still there');
  assert.ok(fs.existsSync(path.join(h.clerk, 'notes.txt')), 'an unrelated file was deleted');
  assert.deepStrictEqual(B.events(h), [], 'hooks are left');
  assert.strictEqual(un().status, 0, 'a second uninstall failed');
});
test('R5 uninstall with an unreadable settings file changes nothing and the install keeps working', () => {
  const h = B.v12Home(); assert.strictEqual(B.install(h).status, 0);
  const good = fs.readFileSync(h.settings, 'utf8'); fs.writeFileSync(h.settings, '{broken');
  const u = spawnSync(process.execPath, [UNINSTALL], { encoding: 'utf8', env: B.childEnv(h) });
  assert.notStrictEqual(u.status, 0);
  assert.ok(fs.existsSync(path.join(h.clerk, 'run.js')) && fs.existsSync(path.join(h.clerk, 'active.json')));
  fs.writeFileSync(h.settings, good);
  assert.strictEqual(B.startSession(h, tmp('clerk-r5p-')), 1);
});

// ---------- R2: release server OFFLINE after a stop at `activated` ----------
test('R2 stop at activated, release server gone: the next automatic check registers all six, once', async () => {
  const h = B.v12Home(); assert.strictEqual(B.install(h).status, 0);
  const { s, url } = await B.server((d) => B.pub(d, '1.3.1', B.bundle('1.3.1', { 'hooks.js': B.sixth })));
  fs.writeFileSync(path.join(h.clerk, 'update.json'), JSON.stringify({ url, channel: 'stable', pubkey: B.pubHex }));
  const r = await B.checkWith(h, ['--check', '--force'], { CLERK_TEST_CRASH: 'activated' });
  assert.strictEqual(r.code, 9);
  await new Promise((ok) => s.close(ok));                                   // offline from here on
  try { fs.unlinkSync(path.join(h.clerk, 'update.lock')); } catch { /* none */ }
  const st = path.join(h.clerk, 'update-state.json');
  const old = fs.existsSync(st) ? JSON.parse(fs.readFileSync(st, 'utf8')) : {};
  fs.writeFileSync(st, JSON.stringify({ ...old, lastCheck: '2000-01-01T00:00:00Z' }));   // a daily check is due
  const c = await B.checkWith(h, ['--check']);
  assert.strictEqual(c.result, 'failed', 'the fetch should fail offline: ' + JSON.stringify(c));
  assert.ok(B.events(h).includes('Notification'), 'event #6 is not registered');
  B.oneClerkHandlerEach(h);
  const n = JSON.parse(fs.readFileSync(h.settings, 'utf8')).hooks.Notification.flatMap((g) => g.hooks).length;
  assert.strictEqual(n, 1);
});

// ---------- R3: the last working fallback survives two losses ----------
test('R3 lose the active folder, update, lose it again: 1.3.0 still answers (no scripts/ fallback)', async () => {
  const h = B.v12Home(); assert.strictEqual(B.install(h).status, 0);
  let dir; const { s, url } = await B.server((d) => { dir = d; B.pub(d, '1.3.1', B.bundle('1.3.1')); });
  try {
    fs.writeFileSync(path.join(h.clerk, 'update.json'), JSON.stringify({ url, channel: 'stable', pubkey: B.pubHex }));
    assert.strictEqual((await B.check(h)).result, 'updated');
    fs.rmSync(path.join(h.clerk, 'versions', '1.3.1'), { recursive: true, force: true });
    fs.rmSync(path.join(h.clerk, 'scripts'), { recursive: true, force: true });              // no legacy fallback
    const proj = tmp('clerk-r3p-');
    assert.strictEqual(B.startSession(h, proj), 1, '1.3.0 did not answer after the first loss');
    B.pub(dir, '1.3.2', B.bundle('1.3.2'));
    assert.strictEqual((await B.check(h)).result, 'updated');
    fs.rmSync(path.join(h.clerk, 'versions', '1.3.2'), { recursive: true, force: true });
    assert.strictEqual(B.startSession(h, proj), 2, 'no working fallback after the second loss');
  } finally { s.close(); }
});

// ---------- observation: a storage error is retried, a failed self-test is not ----------
test('storage error while publishing: the next due check installs the same release (not skipped-failed)', async () => {
  const h = B.v12Home(); assert.strictEqual(B.install(h).status, 0);
  const { s, url } = await B.server((d) => B.pub(d, '1.3.1', B.bundle('1.3.1')));
  try {
    fs.writeFileSync(path.join(h.clerk, 'update.json'), JSON.stringify({ url, channel: 'stable', pubkey: B.pubHex }));
    const f = await B.checkWith(h, ['--check', '--force'], { CLERK_TEST_FAIL: 'probed' });   // EIO while publishing
    assert.strictEqual(f.result, 'failed', JSON.stringify(f));
    const st = path.join(h.clerk, 'update-state.json');
    fs.writeFileSync(st, JSON.stringify({ ...JSON.parse(fs.readFileSync(st, 'utf8')), lastCheck: '2000-01-01T00:00:00Z' }));
    const c = await B.checkWith(h, ['--check']);
    assert.strictEqual(c.result, 'updated', JSON.stringify(c));
  } finally { s.close(); }
});

test('R2 after a clean update the receipt is current: a second check the same day does nothing (not-due)', async () => {
  const h = B.v12Home(); assert.strictEqual(B.install(h).status, 0);
  const { s, url } = await B.server((d) => B.pub(d, '1.3.1', B.bundle('1.3.1')));
  try {
    fs.writeFileSync(path.join(h.clerk, 'update.json'), JSON.stringify({ url, channel: 'stable', pubkey: B.pubHex }));
    assert.strictEqual((await B.check(h)).result, 'updated');
    const again = await B.checkWith(h, ['--check']);
    assert.strictEqual(again.result, 'not-due', JSON.stringify(again));
  } finally { s.close(); }
});

// ---------- third round on 34fc595c (Uran C1-C3): his controls, unchanged, scored by his assess.py ----------
const CTL = path.join(__dirname, 'review-34fc595c');
const PY = ['python3', 'python'].find((p) => spawnSync(p, ['--version'], { encoding: 'utf8' }).status === 0);
test('C1-C3 Uran\'s settle / rotate / follow controls all pass (assess.py)', () => {
  const out = tmp('clerk-c13-');
  const root = process.env.CLERK_SCRIPTS ? path.dirname(process.env.CLERK_SCRIPTS) : path.join(__dirname, '..');
  for (const c of ['settle', 'rotate', 'follow']) {
    const r = spawnSync(process.execPath, [path.join(CTL, c + '.cjs')], { cwd: root, encoding: 'utf8', timeout: 900000, env: { ...process.env, CLERK_OFF: '', CLERK_TEST_CRASH: '', CLERK_TEST_FAIL: '' } });
    fs.writeFileSync(path.join(out, c + '.log'), r.stdout);
  }
  assert.ok(PY, 'python is needed to score the controls');
  const a = spawnSync(PY, [path.join(CTL, 'assess.py'), out], { encoding: 'utf8' });
  assert.strictEqual(a.status, 0, a.stdout.split('\n').filter((l) => /^FAIL/.test(l)).join('; ') || a.stderr);
}, true);

test('C2 upgrade from a 34fc595c marker (bare time), stopped after the new launcher, no scripts/: logs once', async () => {
  const h = B.v12Home(); assert.strictEqual(B.install(h).status, 0);
  const act = JSON.parse(fs.readFileSync(path.join(h.clerk, 'active.json'), 'utf8')).active;
  fs.writeFileSync(path.join(h.clerk, 'versions', act, '.complete'), new Date().toISOString());   // the old marker format
  fs.rmSync(path.join(h.clerk, 'scripts'), { recursive: true, force: true });
  const { s, url } = await B.server((d) => B.pub(d, '1.3.1', B.bundle('1.3.1')));
  try {
    fs.writeFileSync(path.join(h.clerk, 'update.json'), JSON.stringify({ url, channel: 'stable', pubkey: B.pubHex }));
    const r = await B.checkWith(h, ['--check', '--force'], { CLERK_TEST_CRASH: 'launcher' });
    assert.strictEqual(r.code, 9, 'did not stop after placing the launcher');
    const proj = tmp('clerk-c2m-');
    const ups = JSON.parse(fs.readFileSync(h.settings, 'utf8')).hooks.UserPromptSubmit[0].hooks[0].command;
    const p = spawnSync(ups, { shell: true, input: JSON.stringify({ session_id: 'm', cwd: proj, prompt: 'marker check' }), encoding: 'utf8', env: B.childEnv(h, { CLAUDE_PROJECT_DIR: proj, CLERK_RECALL: '0' }) });
    assert.strictEqual(p.status, 0, p.stderr);
    const log = path.join(proj, '.claude', 'clerk', 'observations.jsonl');
    const n = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => /marker check/.test(l)).length : 0;
    assert.strictEqual(n, 1, 'the prompt was not logged exactly once');
  } finally { s.close(); }
});

// ---------- direct pins for each guard of the third round (each layer alone) ----------
test('C1 a crash left x.jsonl AND x.jsonl.gz (compress stopped before removing the plain file): records once', () => {
  const g = gen(); g.build();
  const zlib = require('zlib');
  const arch = path.join(g.dir, 'observations_archive_20250718.jsonl');
  fs.renameSync(g.file, arch); fs.writeFileSync(arch + '.gz', zlib.gzipSync(fs.readFileSync(arch)));
  fs.writeFileSync(g.file, ask('cobalt shelves west', 'two') + tell('cobalt count 13', 'two'));
  g.build(); assert.deepStrictEqual(g.day1(), ONCE);
  fs.unlinkSync(arch); g.build(); assert.deepStrictEqual(g.day1(), ONCE, 'after the plain file went');
}, true);
test('C1 the live log deleted (no rotation): its rows leave the index', () => {
  const g = gen(); g.build();
  fs.unlinkSync(g.file); g.build();
  assert.deepStrictEqual(g.day1(), []);
}, true);
test('C3 ensureHooks refuses a hooks array and a non-list event, and leaves the file byte-identical', () => {
  const h = require(path.join(S, 'hooks.js')); const home = tmp('clerk-c3-');
  for (const bad of [{ hooks: [], otherSetting: 17 }, { hooks: { UserPromptSubmit: { x: 1 } }, otherSetting: 17 }]) {
    const f = path.join(home, 'settings.json'); const text = JSON.stringify(bad, null, 2); fs.writeFileSync(f, text);
    assert.strictEqual(h.ensureHooks(f, home), null, JSON.stringify(bad));
    assert.strictEqual(fs.readFileSync(f, 'utf8'), text);
  }
});
test('C3 an event with an empty list that holds no Clerk handler stays as it is', () => {
  const h = B.v12Home();
  const s = JSON.parse(fs.readFileSync(h.settings, 'utf8')); s.hooks.Extra = []; fs.writeFileSync(h.settings, JSON.stringify(s, null, 2));
  assert.strictEqual(B.install(h).status, 0);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(h.settings, 'utf8')).hooks.Extra, []);
});
test('C2 a hooks.js that reports success but writes nothing: no receipt, hooks pending', async () => {
  const h = B.v12Home(); assert.strictEqual(B.install(h).status, 0);
  const liar = (x) => B.sixth(x).replace('const changed = ensureHooks(a[1], a[2]);', 'const changed = [];');
  const { s, url } = await B.server((d) => B.pub(d, '1.3.1', B.bundle('1.3.1', { 'hooks.js': liar })));
  try {
    fs.writeFileSync(path.join(h.clerk, 'update.json'), JSON.stringify({ url, channel: 'stable', pubkey: B.pubHex }));
    const r = await B.check(h);
    assert.strictEqual(r.result, 'updated-hooks-pending', JSON.stringify(r));
    const rc = JSON.parse(fs.readFileSync(path.join(h.clerk, 'hooks-registered.json'), 'utf8'));
    assert.notStrictEqual(rc.version, '1.3.1', 'a receipt names the version whose hooks are not on disk');
  } finally { s.close(); }
});

test('C4 a signed bundle whose VERSION file is blank or differs from its manifest is refused before staging; nothing changes', async () => {
  const crypto = require('crypto');
  const h = B.v12Home(); assert.strictEqual(B.install(h).status, 0);
  const snap = () => ['active.json', 'hooks-registered.json'].map((f) => { try { return fs.readFileSync(path.join(h.clerk, f), 'utf8'); } catch { return null; } })
    .concat(fs.readFileSync(h.settings, 'utf8'));
  for (const bad of ['1.3.0\n', '\n']) {
    const j = JSON.parse(B.bundle('1.3.1').toString('utf8')); const v = Buffer.from(bad);
    j.files.VERSION = { sha256: crypto.createHash('sha256').update(v).digest('hex'), b64: v.toString('base64') };
    const before = snap();
    const { s, url } = await B.server((d) => B.pub(d, '1.3.1', Buffer.from(JSON.stringify(j))));
    try {
      fs.writeFileSync(path.join(h.clerk, 'update.json'), JSON.stringify({ url, channel: 'stable', pubkey: B.pubHex }));
      const r = await B.check(h);
      assert.strictEqual(r.result, 'failed', JSON.stringify(r)); assert.match(r.error, /VERSION file says/);
      assert.deepStrictEqual(snap(), before, 'active copy, receipt or settings changed for ' + JSON.stringify(bad));
      assert.ok(!fs.existsSync(path.join(h.clerk, 'versions', '1.3.1')), 'a folder was staged for the refused bundle');
    } finally { s.close(); }
  }
});

test('C5 --rebuild while a rotation is in flight keeps the old snapshot readable during the wait and after it gives up', async () => {
  const { spawn } = require('child_process');
  const g = gen(); g.build(); const before = g.day1();
  assert.strictEqual(before.length, 1);
  fs.writeFileSync(path.join(g.dir, '.rotate.lock'), String(process.pid));
  const k = spawn(process.execPath, [path.join(S, 'recall.js'), '--rebuild', '--dir', g.dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; k.stdout.on('data', (d) => { out += d; }); k.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((ok) => k.on('close', ok));
  await new Promise((ok) => setTimeout(ok, 1500));
  assert.deepStrictEqual(g.day1(), before, 'the index was empty while --rebuild waited');
  const code = await exited;
  assert.strictEqual(code, 0, out); assert.match(out, /rotating/);
  assert.deepStrictEqual(g.day1(), before, 'the index was empty after --rebuild gave up');
  fs.unlinkSync(path.join(g.dir, '.rotate.lock'));
  g.build({ rebuild: true }); assert.deepStrictEqual(g.day1(), before, 'a settled rebuild');
}, true);

test('C5b --rebuild keeps an unchanged skill searchable (skill hits and skill_files stay together)', () => {
  const sk = tmp('clerk-c5b-skills-'); fs.mkdirSync(path.join(sk, 'zeta-skill'));
  fs.writeFileSync(path.join(sk, 'zeta-skill', 'SKILL.md'), '---\nname: zeta-skill\ndescription: quasar ledger folding\n---\nbody\n');
  const old = process.env.CLERK_SKILL_DIRS; process.env.CLERK_SKILL_DIRS = sk;
  try {
    const g = gen(); g.build();
    const { INDEX_FILE } = require(path.join(S, 'recall-index.js'));
    const skills = () => { const db = new (require('node:sqlite').DatabaseSync)(path.join(g.dir, INDEX_FILE || 'recall.db'));
      try { return db.prepare("SELECT count(*) n FROM hits WHERE tool = 'SKILL' AND hits MATCH 'quasar'").get().n; } finally { db.close(); } };
    assert.strictEqual(skills(), 1, 'the skill is indexed');
    g.build({ rebuild: true }); assert.strictEqual(skills(), 1, 'after the first rebuild');
    g.build({ rebuild: true }); assert.strictEqual(skills(), 1, 'after a second rebuild');
  } finally { if (old === undefined) delete process.env.CLERK_SKILL_DIRS; else process.env.CLERK_SKILL_DIRS = old; }
}, true);

test('C5c --rebuild of an unreadable index file (not a database) recovers; the release corrected later still installs', async () => {
  const g = gen(); g.build();
  const { INDEX_FILE } = require(path.join(S, 'recall-index.js'));
  fs.writeFileSync(path.join(g.dir, INDEX_FILE), 'this is not a sqlite file at all, just text');
  for (const f of ['-wal', '-shm']) { try { fs.unlinkSync(path.join(g.dir, INDEX_FILE + f)); } catch { /* none */ } }
  g.build({ rebuild: true }); assert.strictEqual(g.day1().length, 1, 'rebuilt from the log');
  // C4 follow-up: after a refused VERSION, the same release done right installs on a later (forced) check.
  const crypto = require('crypto');
  const h = B.v12Home(); assert.strictEqual(B.install(h).status, 0);
  const j = JSON.parse(B.bundle('1.3.1').toString('utf8')); const v = Buffer.from('1.3.0\n');
  j.files.VERSION = { sha256: crypto.createHash('sha256').update(v).digest('hex'), b64: v.toString('base64') };
  const { s, url } = await B.server((d) => B.pub(d, '1.3.1', Buffer.from(JSON.stringify(j))));
  try {
    fs.writeFileSync(path.join(h.clerk, 'update.json'), JSON.stringify({ url, channel: 'stable', pubkey: B.pubHex }));
    assert.strictEqual((await B.check(h)).result, 'failed');
  } finally { s.close(); }
  const s2 = await B.server((d) => B.pub(d, '1.3.1', B.bundle('1.3.1')));
  try {
    fs.writeFileSync(path.join(h.clerk, 'update.json'), JSON.stringify({ url: s2.url, channel: 'stable', pubkey: B.pubHex }));
    const r = await B.check(h);
    assert.strictEqual(r.result, 'updated', JSON.stringify(r));
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(h.clerk, 'active.json'), 'utf8')).active, '1.3.1');
  } finally { s2.s.close(); }
}, true);


require('./test-review-d.js');
