#!/usr/bin/env node
/**
 * The Clerk v1.3 — auto-update. A real local HTTP server, a throwaway Ed25519 key, and a throwaway Clerk home with
 * the current scripts installed as 1.3.0. Runs the INSTALLED update.js as a child process, the way session-start
 * starts it. Each refusal test checks that the running install is byte-for-byte untouched afterwards.
 * CLERK_SCRIPTS=<dir> installs another copy (mutation runs).
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');

const S = process.env.CLERK_SCRIPTS || path.join(__dirname, '..', 'scripts');
const { SCRIPTS } = require(path.join(S, 'hooks.js'));
let passed = 0, failed = 0;
const queue = [];
const test = (name, fn) => queue.push([name, fn]);

const key = crypto.generateKeyPairSync('ed25519');
const other = crypto.generateKeyPairSync('ed25519');
const pubHex = key.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** A bundle from the scripts under test, with optional per-file changes. */
function bundle(version, { change = {}, extra = {}, drop = [] } = {}) {
  const files = {};
  for (const f of SCRIPTS) {
    if (drop.includes(f)) continue;
    const buf = change[f] ? Buffer.from(change[f](fs.readFileSync(path.join(S, f), 'utf8'))) : fs.readFileSync(path.join(S, f));
    files[f] = { sha256: sha(buf), b64: buf.toString('base64') };
  }
  const v = Buffer.from(version + '\n'); files.VERSION = { sha256: sha(v), b64: v.toString('base64') };
  Object.assign(files, extra);
  return Buffer.from(JSON.stringify({ name: 'the-clerk', version, files }));
}
const sign = (bytes, k = key) => crypto.sign(null, bytes, k.privateKey).toString('hex');

/** Server dir + throwaway Clerk home with 1.3.0 installed and update.json pointing at the server. */
async function setup() {
  const srv = fs.mkdtempSync(path.join(os.tmpdir(), 'clerk-upd-srv-'));
  const server = http.createServer((req, res) => {
    const f = path.join(srv, path.basename(decodeURIComponent(req.url.replace(/^\/download\//, ''))));
    if (!req.url.startsWith('/download/') || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200); res.end(fs.readFileSync(f));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clerk-upd-home-'));
  fs.mkdirSync(path.join(home, 'scripts'));
  for (const f of SCRIPTS) fs.copyFileSync(path.join(S, f), path.join(home, 'scripts', f));
  fs.writeFileSync(path.join(home, 'scripts', 'VERSION'), '1.3.0\n');
  fs.writeFileSync(path.join(home, 'update.json'), JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, channel: 'stable', pubkey: pubHex }));
  const publish = (version, bytes, sig, channel = 'stable', pointerVersion = version) => {
    fs.writeFileSync(path.join(srv, `clerk-${version}.json`), bytes);
    fs.writeFileSync(path.join(srv, `clerk-${version}.json.sig`), sig);
    fs.writeFileSync(path.join(srv, `clerk-${channel}.json`), JSON.stringify({ version: pointerVersion, bundle: `clerk-${version}.json` }));
  };
  const settings = path.join(home, 'settings.json');
  const run = (args = ['--check', '--force']) => new Promise((resolve) => {
    // As session-start starts it: through the launcher once there is one, else the pre-launcher folder.
    const entry = fs.existsSync(path.join(home, 'run.js')) ? [path.join(home, 'run.js'), 'update.js'] : [path.join(home, 'scripts', 'update.js')];
    const c = spawn(process.execPath, [...entry, ...args],
      { env: { ...process.env, CLERK_HOME: home, CLERK_SETTINGS: settings, CLERK_OFF: '' } });
    let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    c.on('close', (code) => resolve({ code, out }));
  });
  const version = () => require(path.join(S, 'versions.js')).runningVersion(home);
  const active = () => { try { return JSON.parse(fs.readFileSync(path.join(home, 'active.json'), 'utf8')); } catch { return null; } };
  const snapshot = () => fs.readdirSync(path.join(home, 'scripts')).sort().map((f) => f + ':' + sha(fs.readFileSync(path.join(home, 'scripts', f)))).join('|');
  const state = () => JSON.parse(fs.readFileSync(path.join(home, 'update-state.json'), 'utf8'));
  return { home, srv, server, publish, run, version, active, snapshot, state, settings, close: () => server.close() };
}

/** A refused update must leave everything as it was. */
async function refused(t, why) {
  const before = t.snapshot();
  const r = await t.run();
  assert.strictEqual(t.version(), '1.3.0', 'version changed');
  assert.strictEqual(t.snapshot(), before, 'running scripts changed');
  assert.strictEqual(t.active(), null, 'a version was made active');
  const vs = fs.existsSync(path.join(t.home, 'versions')) ? fs.readdirSync(path.join(t.home, 'versions')) : [];
  assert.deepStrictEqual(vs.filter((n) => n.startsWith('.stage-') || fs.existsSync(path.join(t.home, 'versions', n, '.complete'))), [], 'staging or a complete version left behind');
  assert.strictEqual(t.state().result, 'failed', r.out);
  assert.match(t.state().error, why);
}

test('a signed newer version is installed; the old one is kept; hooks registered', async () => {
  const t = await setup();
  try {
    const b = bundle('1.3.1'); t.publish('1.3.1', b, sign(b));
    const r = await t.run();
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(t.version(), '1.3.1');
    // The pre-launcher copy is never touched: it stays the launcher's last fallback.
    assert.strictEqual(fs.readFileSync(path.join(t.home, 'scripts', 'VERSION'), 'utf8').trim(), '1.3.0');
    assert.strictEqual(t.state().result, 'updated');
    const hooksOf = () => JSON.parse(fs.readFileSync(t.settings, 'utf8')).hooks;
    assert.match(JSON.stringify(hooksOf().UserPromptSubmit), /run\.js\\*"? user-prompt\.js/);
    assert.strictEqual(hooksOf().UserPromptSubmit[0].hooks[0].timeout, 5, 'timeout in seconds');
    const again = await t.run();
    assert.strictEqual(t.state().result, 'up-to-date', again.out);
    const b2 = bundle('1.3.2'); t.publish('1.3.2', b2, sign(b2));
    await t.run(); assert.strictEqual(t.version(), '1.3.2');
    assert.deepStrictEqual([t.active().active, t.active().previous], ['1.3.2', '1.3.1']);
    for (const [ev, list] of Object.entries(hooksOf())) assert.strictEqual(list.length, 1, ev + ' registered twice after two updates');
  } finally { t.close(); }
});
test('signed by another key: refused', async () => {
  const t = await setup();
  try { const b = bundle('1.3.1'); t.publish('1.3.1', b, sign(b, other)); await refused(t, /bad signature/); } finally { t.close(); }
});
test('changed after signing: refused', async () => {
  const t = await setup();
  try { const b = bundle('1.3.1'); const s = sign(b); const evil = Buffer.from(b.toString().replace('"version":"1.3.1"', '"version":"1.3.1" ')); t.publish('1.3.1', evil, s); await refused(t, /bad signature/); } finally { t.close(); }
});
test('a file whose bytes do not match its listed sha256 (signed anyway): refused', async () => {
  const t = await setup();
  try {
    const j = JSON.parse(bundle('1.3.1').toString());
    j.files['capture.js'].b64 = Buffer.from('process.exit(0)').toString('base64');   // sha256 left as the real file's
    const b = Buffer.from(JSON.stringify(j)); t.publish('1.3.1', b, sign(b)); await refused(t, /sha256 mismatch: capture\.js/);
  } finally { t.close(); }
});
test('a version whose self-test fails (redaction broken) never goes live', async () => {
  const t = await setup();
  try {
    const b = bundle('1.3.1', { change: { 'redact.js': (s) => s + "\nmodule.exports.redact = (t) => ({ text: t, redactions: [] });\n" } });
    t.publish('1.3.1', b, sign(b)); await refused(t, /self-test failed: .*redact/);
  } finally { t.close(); }
});
test('bundle version differs from what the channel names: refused', async () => {
  const t = await setup();
  try { const b = bundle('1.3.2'); t.publish('1.3.2', b, sign(b), 'stable', '1.3.3'); t.publish('1.3.2', b, sign(b), 'stable', '1.3.3'); await refused(t, /bad channel pointer|bundle is 1\.3\.2, channel says 1\.3\.3/); } finally { t.close(); }
});
test('a file name that could leave the folder: refused', async () => {
  const t = await setup();
  try {
    const evil = Buffer.from('x'); const b = bundle('1.3.1', { extra: { '../evil.js': { sha256: sha(evil), b64: evil.toString('base64') } } });
    t.publish('1.3.1', b, sign(b)); await refused(t, /unsafe file name/);
    assert.ok(!fs.existsSync(path.join(t.home, 'evil.js')));
  } finally { t.close(); }
});
test('a bundle without its self-test: refused', async () => {
  const t = await setup();
  try { const b = bundle('1.3.1', { drop: ['selftest.js'] }); t.publish('1.3.1', b, sign(b)); await refused(t, /lacks selftest\.js/); } finally { t.close(); }
});
test('server down: nothing changes, the failure is recorded', async () => {
  const t = await setup();
  t.close();
  await refused(t, /ECONNREFUSED|socket|connect/i);
});
test('taking a version back: the channel names an OLDER signed version and machines return to it', async () => {
  const t = await setup();
  try {
    const b1 = bundle('1.3.1'); t.publish('1.3.1', b1, sign(b1));
    await t.run(); assert.strictEqual(t.version(), '1.3.1');
    const b0 = bundle('1.3.0'); t.publish('1.3.0', b0, sign(b0));
    await t.run(); assert.strictEqual(t.version(), '1.3.0');
  } finally { t.close(); }
});
test('once a day: a recent check is not repeated without --force; no update.json = never asks', async () => {
  const t = await setup();
  try {
    const b = bundle('1.3.1'); t.publish('1.3.1', b, sign(b));
    fs.writeFileSync(path.join(t.home, 'update-state.json'), JSON.stringify({ lastCheck: new Date().toISOString() }));
    const r = await t.run(['--check']);
    assert.match(r.out, /not-due/); assert.strictEqual(t.version(), '1.3.0');
    fs.unlinkSync(path.join(t.home, 'update.json'));
    const r2 = await t.run(['--check', '--force']);
    assert.match(r2.out, /no-config/); assert.strictEqual(t.version(), '1.3.0');
  } finally { t.close(); }
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log(`  ok   ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}\n       ${String(e && e.message || e).split('\n').join('\n       ')}`); }
  }
  console.log(`\nv1.3 update: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
