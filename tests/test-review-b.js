/**
 * The Clerk v1.3 — pins for Uran's B1 (hook registration of a NEW version) and B2 (no runnable hook after a stop
 * or a storage error), part of tests/test-review-03263ccf.js (same queue; run that file).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { queue, tmp, env0, S, ROOT, http, crypto, spawn, spawnSync } = require('./test-review-03263ccf.js');
const test = (name, fn) => queue.push([name, fn, false]);

const BASE = '19c5b44900e66a56c53b90b7e7fbf8511d2942d4';   // v1.2, the version on the machines today
const V12 = ['capture.js', 'common.js', 'harden.js', 'redact.js', 'rotate.js', 'search.js', 'secure.js', 'session-close.js', 'session-end.js', 'session-start.js', 'user-prompt.js'];
const EVENTS = { SessionStart: 'session-start.js', UserPromptSubmit: 'user-prompt.js', PostToolUse: 'capture.js', Stop: 'session-end.js', SessionEnd: 'session-close.js' };

/**
 * The v1.2 files come from tests/fixtures/v1.2 (a depth-1 clone has no history to `git show`). Each is checked
 * against its git blob id at the base commit (tests/fixtures/v1.2/BLOBS), line endings normalised to LF.
 */
const FIX = path.join(__dirname, 'fixtures', 'v1.2');
const BLOBS = Object.fromEntries(fs.readFileSync(path.join(FIX, 'BLOBS'), 'utf8').trim().split(/\r?\n/).map((l) => l.trim().split(/\s+/).reverse()));
function v12File(f) {
  const b = Buffer.from(fs.readFileSync(path.join(FIX, f), 'utf8').replace(/\r\n/g, '\n'));
  const id = crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest('hex');
  if (id !== BLOBS[f]) throw new Error(`fixture ${f} is not the v1.2 file (${id} != ${BLOBS[f]})`);
  return b;
}
/** A home as v1.2 left it: scripts/ from the base commit, settings pointing at scripts/<file> (ms timeouts). */
function v12Home() {
  const home = tmp('clerk-b2-'); const sdir = path.join(home, 'clerk', 'scripts'); fs.mkdirSync(sdir, { recursive: true });
  for (const f of V12) fs.writeFileSync(path.join(sdir, f), v12File(f));
  const hooks = {};
  for (const [ev, f] of Object.entries(EVENTS)) hooks[ev] = [{ matcher: '', hooks: [{ type: 'command', command: `node ${sdir.replace(/\\/g, '/')}/${f}`, timeout: 10000 }] }];
  const settings = path.join(home, 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ hooks, otherSetting: true }, null, 2));
  return { home, clerk: path.join(home, 'clerk'), settings };
}
const childEnv = (h, extra = {}) => env0({ CLERK_HOME: h.clerk, CLERK_SETTINGS: h.settings, HOME: h.home, USERPROFILE: h.home, ...extra });
// CLERK_INSTALL=<install.js> runs another tree's installer (the red run on the reviewed head).
const INSTALL = process.env.CLERK_INSTALL || path.join(ROOT, 'install.js');
const install = (h, extra) => spawnSync(process.execPath, [INSTALL], { encoding: 'utf8', env: childEnv(h, extra), timeout: 180000 });

/** Run the REGISTERED SessionStart command(s) the way Claude Code does (a shell, JSON on stdin). */
function startSession(h, proj) {
  const s = JSON.parse(fs.readFileSync(h.settings, 'utf8'));
  const cmds = (s.hooks.SessionStart || []).flatMap((g) => g.hooks.map((x) => x.command));
  for (const c of cmds) {
    const r = spawnSync(c, { shell: true, input: JSON.stringify({ session_id: 'b2', cwd: proj, source: 'startup' }), encoding: 'utf8', env: env0({ CLAUDE_PROJECT_DIR: proj, HOME: h.home, USERPROFILE: h.home, CLERK_RECALL: '0' }), timeout: 30000 });
    assert.strictEqual(r.status, 0, `hook "${c}" exited ${r.status}: ${r.stderr}`);
  }
  const log = path.join(proj, '.claude', 'clerk', 'observations.jsonl');
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => /"session_start"/.test(l)).length : 0;
}
function oneClerkHandlerEach(h) {
  const s = JSON.parse(fs.readFileSync(h.settings, 'utf8'));
  assert.strictEqual(s.otherSetting, true, 'the user\'s own settings were lost');
  for (const ev of Object.keys(EVENTS)) {
    const n = (s.hooks[ev] || []).flatMap((g) => g.hooks).filter((x) => /(^|[\s"\/\\])clerk[\\/](scripts[\\/]|run\.js)/.test(x.command)).length;
    assert.strictEqual(n, 1, `${ev}: ${n} Clerk handlers`);
  }
}

test('B2 from v1.2 paths: an install stopped at EVERY step leaves a hook that runs once, without repair', () => {
  for (const point of ['staged', 'renamed', 'probed', 'launcher', 'activated']) {
    const h = v12Home(); const proj = tmp('clerk-b2p-');
    const r = install(h, { CLERK_TEST_CRASH: point });
    assert.strictEqual(r.status, 9, `${point}: the install did not stop there (${r.status}) ${r.stdout}${r.stderr}`);
    assert.strictEqual(startSession(h, proj), 1, `${point}: the registered hook did not run exactly once`);
    const ok = install(h);
    assert.strictEqual(ok.status, 0, `${point}: re-run failed ${ok.stdout}${ok.stderr}`);
    oneClerkHandlerEach(h);
    assert.strictEqual(startSession(h, proj), 2, `${point}: after the re-run the hook did not run exactly once`);
    assert.ok(fs.existsSync(path.join(h.clerk, 'scripts', 'session-start.js')), 'the v1.2 fallback was removed');
  }
});
test('B2 storage errors after the switch: active folder gone -> previous runs; active.json broken -> scripts/ runs', () => {
  const h = v12Home(); const proj = tmp('clerk-b2p-');
  assert.strictEqual(install(h).status, 0);
  const act = JSON.parse(fs.readFileSync(path.join(h.clerk, 'active.json'), 'utf8'));
  // a second version, so there is a previous: copy the active folder as 1.3.99 and switch to it
  fs.cpSync(path.join(h.clerk, 'versions', act.active), path.join(h.clerk, 'versions', '1.3.99'), { recursive: true });
  fs.writeFileSync(path.join(h.clerk, 'active.json'), JSON.stringify({ active: '1.3.99', previous: act.active }));
  fs.rmSync(path.join(h.clerk, 'versions', '1.3.99'), { recursive: true, force: true });   // promotion "lost" its folder
  const legacy = path.join(h.clerk, 'scripts'); fs.renameSync(legacy, legacy + '.away');   // only `previous` can answer
  assert.strictEqual(startSession(h, proj), 1, 'previous version did not take over');
  fs.renameSync(legacy + '.away', legacy);
  fs.writeFileSync(path.join(h.clerk, 'active.json'), '{broken');
  fs.rmSync(path.join(h.clerk, 'versions'), { recursive: true, force: true });              // "restoration" failed too
  assert.strictEqual(startSession(h, proj), 2, 'the v1.2 fallback did not take over');
});

// ---------- B1: updates register the NEW version's hooks; pending is retried ----------
const key = crypto.generateKeyPairSync('ed25519');
const pubHex = key.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
function bundle(version, change = {}) {
  const { SCRIPTS } = require(path.join(S, 'hooks.js')); const files = {};
  for (const f of SCRIPTS) { let b = fs.readFileSync(path.join(S, f)); if (change[f]) b = Buffer.from(change[f](b.toString('utf8'))); files[f] = { sha256: sha(b), b64: b.toString('base64') }; }
  const v = Buffer.from(version + '\n'); files.VERSION = { sha256: sha(v), b64: v.toString('base64') };
  return Buffer.from(JSON.stringify({ name: 'the-clerk', version, files }));
}
async function server(publish) {
  const dir = tmp('clerk-b1-srv-'); publish(dir);
  const s = http.createServer((q, r) => { const f = path.join(dir, path.basename(q.url)); if (!fs.existsSync(f)) { r.writeHead(404); return r.end(); } r.writeHead(200); r.end(fs.readFileSync(f)); });
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok)); return { s, url: `http://127.0.0.1:${s.address().port}` };
}
function pub(dir, version, bytes) {
  fs.writeFileSync(path.join(dir, `clerk-${version}.json`), bytes);
  fs.writeFileSync(path.join(dir, `clerk-${version}.json.sig`), crypto.sign(null, bytes, key.privateKey).toString('hex'));
  fs.writeFileSync(path.join(dir, 'clerk-stable.json'), JSON.stringify({ version, bundle: `clerk-${version}.json` }));
}
const check = (h) => new Promise((ok) => {
  const c = spawn(process.execPath, [path.join(h.clerk, 'run.js'), 'update.js', '--check', '--force'], { env: childEnv(h) });
  let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
  c.on('close', () => { try { ok(JSON.parse(out.trim().split('\n').pop())); } catch { ok({ raw: out }); } });
});
const sixth = (s) => s.replace("SessionEnd: 'session-close.js' };", "SessionEnd: 'session-close.js', Notification: 'session-close.js' };").replace('SessionEnd: 10 };', 'SessionEnd: 10, Notification: 10 };');

test('B1 a signed update that adds a hook event registers it, exactly once', async () => {
  assert.notStrictEqual(sixth(fs.readFileSync(path.join(S, 'hooks.js'), 'utf8')), fs.readFileSync(path.join(S, 'hooks.js'), 'utf8'), 'fixture edit did not apply');
  const h = v12Home(); assert.strictEqual(install(h).status, 0);
  const { s, url } = await server((d) => pub(d, '1.3.1', bundle('1.3.1', { 'hooks.js': sixth })));
  try {
    fs.writeFileSync(path.join(h.clerk, 'update.json'), JSON.stringify({ url, channel: 'stable', pubkey: pubHex }));
    const r = await check(h); assert.strictEqual(r.result, 'updated', JSON.stringify(r));
    const hk = JSON.parse(fs.readFileSync(h.settings, 'utf8')).hooks;
    assert.strictEqual((hk.Notification || []).length, 1, 'the new event was not registered');
    assert.strictEqual((await check(h)).result, 'up-to-date'); oneClerkHandlerEach(h);
  } finally { s.close(); }
});
test('B1 unreadable settings: the update says hooks-pending, every later check retries, repair completes it', async () => {
  const h = v12Home(); assert.strictEqual(install(h).status, 0);
  const { s, url } = await server((d) => pub(d, '1.3.1', bundle('1.3.1', { 'hooks.js': sixth })));
  try {
    fs.writeFileSync(path.join(h.clerk, 'update.json'), JSON.stringify({ url, channel: 'stable', pubkey: pubHex }));
    fs.writeFileSync(h.settings, '{ not json');
    assert.strictEqual((await check(h)).result, 'updated-hooks-pending');
    assert.strictEqual(fs.readFileSync(h.settings, 'utf8'), '{ not json', 'a broken settings file was rewritten');
    assert.strictEqual((await check(h)).result, 'hooks-pending', 'the version matched and the retry was skipped');
    fs.writeFileSync(h.settings, JSON.stringify({ otherSetting: true }));
    assert.strictEqual((await check(h)).result, 'up-to-date'); oneClerkHandlerEach(h);
    assert.strictEqual(JSON.parse(fs.readFileSync(h.settings, 'utf8')).hooks.Notification.length, 1);
  } finally { s.close(); }
});
test('B2 a new version whose OWN launcher is broken never replaces the working launcher or goes active', async () => {
  const h = v12Home(); assert.strictEqual(install(h).status, 0);
  const runBefore = fs.readFileSync(path.join(h.clerk, 'run.js')); const actBefore = fs.readFileSync(path.join(h.clerk, 'active.json'), 'utf8');
  const { s, url } = await server((d) => pub(d, '1.3.1', bundle('1.3.1', { 'run.js': (x) => x.includes('if (require.main === module) {') ? x.replace('if (require.main === module) {', 'if (require.main === module) { process.exit(1);') : 'process.exit(1);\n' })));
  try {
    fs.writeFileSync(path.join(h.clerk, 'update.json'), JSON.stringify({ url, channel: 'stable', pubkey: pubHex }));
    const r = await check(h); assert.strictEqual(r.result, 'failed', JSON.stringify(r)); assert.match(r.error, /probe failed/);   // its rule loads fine (self-test passes); only STARTING through it fails
    assert.ok(fs.readFileSync(path.join(h.clerk, 'run.js')).equals(runBefore), 'the broken launcher replaced the working one');
    assert.strictEqual(fs.readFileSync(path.join(h.clerk, 'active.json'), 'utf8'), actBefore);
    assert.strictEqual(startSession(h, tmp('clerk-b2p-')), 1);
  } finally { s.close(); }
});
test('B2 a version that failed its self-test is not tried again by itself (no loop)', async () => {
  const h = v12Home(); assert.strictEqual(install(h).status, 0);
  const bad = bundle('1.3.1', { 'redact.js': (x) => x + '\nmodule.exports.redact = (t) => ({ text: t, redactions: [] });\n' });
  const { s, url } = await server((d) => pub(d, '1.3.1', bad));
  try {
    fs.writeFileSync(path.join(h.clerk, 'update.json'), JSON.stringify({ url, channel: 'stable', pubkey: pubHex }));
    assert.strictEqual((await check(h)).result, 'failed');
    // the daily check comes round again (no --force): the failed version must be skipped, not re-installed
    fs.writeFileSync(path.join(h.clerk, 'update-state.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(h.clerk, 'update-state.json'), 'utf8')), lastCheck: '2000-01-01T00:00:00Z' }));
    const again = await new Promise((ok) => { const k = spawn(process.execPath, [path.join(h.clerk, 'run.js'), 'update.js', '--check'], { env: childEnv(h) }); let o = ''; k.stdout.on('data', (d) => { o += d; }); k.on('close', () => ok(JSON.parse(o.trim() || '{}'))); });
    assert.strictEqual(again.result, 'skipped-failed', JSON.stringify(again));
  } finally { s.close(); }
});

// ---------- second round on e483696f (Uran): registration bound to the running version; a real fallback ----------
const checkWith = (h, args, extra) => new Promise((ok) => {
  const c = spawn(process.execPath, [path.join(h.clerk, 'run.js'), 'update.js', ...args], { env: childEnv(h, extra) });
  let out = ''; c.stdout.on('data', (d) => { out += d; }); c.on('close', (code) => { try { ok({ code, ...JSON.parse(out.trim().split('\n').pop()) }); } catch { ok({ code, raw: out }); } });
});
const ageState = (h) => { const f = path.join(h.clerk, 'update-state.json'); fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), lastCheck: '2000-01-01T00:00:00Z' })); };
const events = (h) => Object.keys(JSON.parse(fs.readFileSync(h.settings, 'utf8')).hooks || {}).sort();

test('B1 an update stopped right after the switch: the next DAILY check registers the new version\'s hooks', async () => {
  const h = v12Home(); assert.strictEqual(install(h).status, 0);
  const { s, url } = await server((d) => pub(d, '1.3.1', bundle('1.3.1', { 'hooks.js': sixth })));
  try {
    fs.writeFileSync(path.join(h.clerk, 'update.json'), JSON.stringify({ url, channel: 'stable', pubkey: pubHex }));
    const r = await checkWith(h, ['--check', '--force'], { CLERK_TEST_CRASH: 'activated' });
    assert.strictEqual(r.code, 9, 'the update did not stop at activated');
    assert.ok(!events(h).includes('Notification'));
    try { fs.unlinkSync(path.join(h.clerk, 'update.lock')); } catch { /* none */ }
    const st = path.join(h.clerk, 'update-state.json'); if (!fs.existsSync(st)) fs.writeFileSync(st, '{}');
    fs.writeFileSync(st, JSON.stringify({ ...JSON.parse(fs.readFileSync(st, 'utf8')), lastCheck: new Date().toISOString() }));
    const daily = await checkWith(h, ['--check']);   // checked today already: due only because the hooks are behind
    assert.strictEqual(daily.result, 'hooks-repaired', JSON.stringify(daily));
    assert.ok(events(h).includes('Notification'), 'the new event is still not registered');
    oneClerkHandlerEach(h);
  } finally { s.close(); }
});
test('B1 taking a version back removes the hook event only the newer version used', async () => {
  const h = v12Home(); assert.strictEqual(install(h).status, 0);
  let dir;
  const { s, url } = await server((d) => { dir = d; pub(d, '1.3.1', bundle('1.3.1', { 'hooks.js': sixth })); });
  try {
    fs.writeFileSync(path.join(h.clerk, 'update.json'), JSON.stringify({ url, channel: 'stable', pubkey: pubHex }));
    assert.strictEqual((await check(h)).result, 'updated'); assert.ok(events(h).includes('Notification'));
    pub(dir, '1.3.0', bundle('1.3.0'));
    assert.strictEqual((await check(h)).result, 'updated');
    assert.ok(!events(h).includes('Notification'), 'event #6 stayed after the rollback'); oneClerkHandlerEach(h);
  } finally { s.close(); }
});
test('B2 after the active folder is lost, the next update keeps the version that REALLY ran as previous', async () => {
  const h = v12Home(); assert.strictEqual(install(h).status, 0);   // the package version is active
  const INSTALLED = require(path.join(__dirname, '..', 'package.json')).version;
  let dir;
  const { s, url } = await server((d) => { dir = d; pub(d, '1.3.1', bundle('1.3.1')); });
  try {
    fs.writeFileSync(path.join(h.clerk, 'update.json'), JSON.stringify({ url, channel: 'stable', pubkey: pubHex }));
    assert.strictEqual((await check(h)).result, 'updated');
    fs.rmSync(path.join(h.clerk, 'versions', '1.3.1'), { recursive: true, force: true });       // active lost: the installed version runs
    assert.strictEqual(require(path.join(S, 'versions.js')).runningVersion(h.clerk), INSTALLED);
    pub(dir, '1.3.2', bundle('1.3.2'));
    assert.strictEqual((await check(h)).result, 'updated');
    const a = JSON.parse(fs.readFileSync(path.join(h.clerk, 'active.json'), 'utf8'));
    assert.deepStrictEqual([a.active, a.previous], ['1.3.2', INSTALLED]);
    assert.ok(fs.existsSync(path.join(h.clerk, 'versions', INSTALLED, '.complete')), 'the working fallback was pruned');
  } finally { s.close(); }
});

module.exports = { v12Home, childEnv, install, startSession, oneClerkHandlerEach, bundle, server, pub, check, checkWith, sixth, pubHex, events, EVENTS };
require('./test-review-c.js');   // the second round on e483696f (same queue)
