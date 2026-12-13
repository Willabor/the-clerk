#!/usr/bin/env node
/**
 * CLERK — auto-update (v1.3).
 *
 * Runs in the background from the session-start hook, at most once a day. It asks the release server which version
 * the configured channel ("stable" or "test") points at; when that differs from the installed one it downloads the
 * version's bundle, checks the Ed25519 signature against the PINNED public key, checks every file's sha256, writes
 * the files to a side folder, runs that copy's self-test, and only then swaps the folder in. The old folder is kept
 * as scripts.prev. Any failure on the way leaves the running version untouched.
 *
 * Trust: the bundle is signed (a server, a proxy or a disk that changes it is refused). The channel pointer is NOT
 * signed — on purpose, like the device agent's release switch: whoever runs the server chooses WHICH signed version
 * machines run (that is how a bad version is taken back). It cannot make a machine run unsigned code.
 *
 * Config: <clerk home>/update.json  { "url": "http://host:port", "channel": "stable", "pubkey": "<64 hex>" }
 *   (written by `node install.js --update-url <url> --update-pubkey <hex> [--channel test]`). No config = no updates.
 * Files on the server: <url>/download/clerk-<channel>.json -> { "version": "1.3.1", "bundle": "clerk-1.3.1.json" }
 *                      <url>/download/clerk-1.3.1.json (+ .sig, hex Ed25519 over the exact bytes)
 * Usage: node update.js --check [--force]     (exit 0 also when nothing to do; the result is in update-state.json)
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const HOME = process.env.CLERK_HOME || path.join(os.homedir(), '.claude', 'clerk');
const SETTINGS = process.env.CLERK_SETTINGS || path.join(os.homedir(), '.claude', 'settings.json');
const DAY_MS = 24 * 3600 * 1000;
const MAX_BYTES = 5 * 1024 * 1024;
const LOCK_STALE_MS = 10 * 60 * 1000;
const SAFE_FILE = /^(?:[a-z0-9-]+\.js|VERSION)$/;

const p = (f) => path.join(HOME, f);
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
function installedVersion() { try { return fs.readFileSync(p('scripts/VERSION'), 'utf8').trim(); } catch { return ''; } }

function saveState(s) {
  try { fs.writeFileSync(p('update-state.json'), JSON.stringify({ ...readJson(p('update-state.json')), ...s }, null, 2)); } catch { /* best effort */ }
}

/** True when a check is due (config present, last check older than a day). Cheap: two small file reads. */
function due() {
  if (!fs.existsSync(p('update.json'))) return false;
  const st = readJson(p('update-state.json')) || {};
  if (st.hooks === 'pending') return true;      // a hook registration to retry
  return !st.lastCheck || Date.now() - Date.parse(st.lastCheck) > DAY_MS;
}

function get(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? require('https') : require('http');
    const req = mod.get(url, { timeout: 20000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode} for ${url}`)); }
      const parts = []; let n = 0;
      res.on('data', (c) => { n += c.length; if (n > MAX_BYTES) { req.destroy(new Error('too large')); } else parts.push(c); });
      res.on('end', () => resolve(Buffer.concat(parts)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/** Raw 32-byte Ed25519 public key (hex) -> KeyObject. */
function pubKey(hex) {
  if (!/^[0-9a-f]{64}$/i.test(hex || '')) throw new Error('pinned public key is not 64 hex characters');
  const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(hex, 'hex')]);
  return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
}

/** Verify and unpack a bundle. Throws on anything wrong; returns { version, files: {name: Buffer} }. */
function verifyBundle(bytes, sigHex, pubHex, wantVersion) {
  const sig = Buffer.from(String(sigHex).trim(), 'hex');
  if (sig.length !== 64 || !crypto.verify(null, bytes, pubKey(pubHex), sig)) throw new Error('bad signature');
  const b = JSON.parse(bytes.toString('utf8'));
  if (b.name !== 'the-clerk') throw new Error('not a Clerk bundle');
  if (wantVersion && b.version !== wantVersion) throw new Error(`bundle is ${b.version}, channel says ${wantVersion}`);
  const files = {};
  for (const [name, f] of Object.entries(b.files || {})) {
    if (!SAFE_FILE.test(name)) throw new Error('unsafe file name ' + name);
    const buf = Buffer.from(f.b64, 'base64');
    if (crypto.createHash('sha256').update(buf).digest('hex') !== f.sha256) throw new Error('sha256 mismatch: ' + name);
    files[name] = buf;
  }
  const { SCRIPTS } = require(path.join(__dirname, 'hooks'));   // the RUNNING version's idea of a complete install
  for (const need of ['VERSION', 'selftest.js', 'hooks.js', 'update.js']) if (!files[need]) throw new Error('bundle lacks ' + need);
  if (Object.keys(files).filter((f) => f.endsWith('.js')).length < Math.min(SCRIPTS.length, 10)) throw new Error('bundle is incomplete');
  return { version: b.version, files };
}

function lock() {
  try { fs.writeFileSync(p('update.lock'), String(process.pid), { flag: 'wx' }); return true; } catch { /* held */ }
  try { if (Date.now() - fs.statSync(p('update.lock')).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(p('update.lock')); return lock(); } } catch { /* raced */ }
  return false;
}

/**
 * Rename with retries. On Windows a folder that was just written (or scanned by antivirus) can refuse a rename for
 * a moment with EPERM/EBUSY/EACCES; that is not a reason to give up an update.
 */
function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try { return fs.renameSync(from, to); } catch (e) {
      if (i >= 9 || !/EPERM|EBUSY|EACCES/.test(e.code || '')) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

/** Stage, self-test, swap. The only step that changes the running install is the pair of renames at the end. */
function install(files) {
  const stage = p('scripts.new');
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  for (const [name, buf] of Object.entries(files)) fs.writeFileSync(path.join(stage, name), buf);
  const t = spawnSync(process.execPath, [path.join(stage, 'selftest.js')], { encoding: 'utf8', timeout: 60000, env: { ...process.env, CLERK_OFF: '' } });
  if (t.status !== 0) { fs.rmSync(stage, { recursive: true, force: true }); throw new Error('self-test failed: ' + String(t.stderr || t.stdout || t.error).trim().slice(0, 300)); }
  const cur = p('scripts'); const prev = p('scripts.prev');
  fs.rmSync(prev, { recursive: true, force: true });
  if (fs.existsSync(cur)) renameRetry(cur, prev);
  try { renameRetry(stage, cur); } catch (e) { if (fs.existsSync(prev)) renameRetry(prev, cur); throw e; }
  return registerHooks();
}

/**
 * Register the INSTALLED version's hooks, in a new process: a require() here would return the hooks.js this updater
 * already loaded (the old version), so a hook event new in this version would never be registered (Uran, 03263ccf).
 * The result is kept in update-state.json; 'pending' is retried by every later check until it succeeds.
 */
function registerHooks() {
  const r = spawnSync(process.execPath, [p('scripts/hooks.js'), '--ensure', SETTINGS, p('scripts')], { encoding: 'utf8', timeout: 30000 });
  let changed = null;
  try { changed = JSON.parse(String(r.stdout || '').trim()).changed; } catch { /* not ok */ }
  if (r.status === 0 && Array.isArray(changed)) { saveState({ hooks: 'ok', hooksError: null }); return { hooks: 'ok', changed }; }
  const why = r.status === 3 ? 'settings file does not parse' : String(r.stderr || r.error || 'exit ' + r.status).trim().slice(0, 200);
  saveState({ hooks: 'pending', hooksError: why });
  return { hooks: 'pending', error: why };
}

async function check({ force = false } = {}) {
  const cfg = readJson(p('update.json'));
  if (!cfg) return { result: 'no-config' };
  if (!force && !due()) return { result: 'not-due' };
  if (!lock()) return { result: 'locked' };
  const now = new Date().toISOString();
  try {
    const base = String(cfg.url || '').replace(/\/+$/, '');
    const channel = /^[a-z]+$/.test(cfg.channel || '') ? cfg.channel : 'stable';
    const ptr = JSON.parse((await get(`${base}/download/clerk-${channel}.json`)).toString('utf8'));
    if (!/^\d+\.\d+\.\d+$/.test(ptr.version || '') || !/^clerk-\d+\.\d+\.\d+\.json$/.test(ptr.bundle || '')) throw new Error('bad channel pointer');
    const have = installedVersion();
    if (ptr.version === have) {
      const st = readJson(p('update-state.json')) || {};
      const h = st.hooks === 'pending' ? registerHooks() : { hooks: st.hooks || 'ok' };
      const result = h.hooks === 'pending' ? 'hooks-pending' : 'up-to-date';
      saveState({ lastCheck: now, result, version: have, error: h.error || null });
      return { result, version: have, ...h };
    }
    const bytes = await get(`${base}/download/${ptr.bundle}`);
    const sig = (await get(`${base}/download/${ptr.bundle}.sig`)).toString('utf8');
    const b = verifyBundle(bytes, sig, cfg.pubkey, ptr.version);
    const h = install(b.files);
    // The scripts are in, but a version whose hooks did not register is not finished: say so, and retry later.
    const result = h.hooks === 'ok' ? 'updated' : 'updated-hooks-pending';
    saveState({ lastCheck: now, result, from: have, version: b.version, error: h.error || null });
    return { result, from: have, version: b.version, ...h };
  } catch (e) {
    saveState({ lastCheck: now, result: 'failed', error: String(e.message || e).slice(0, 300), version: installedVersion() });
    return { result: 'failed', error: String(e.message || e) };
  } finally {
    try { fs.unlinkSync(p('update.lock')); } catch { /* gone */ }
  }
}

/** From the session-start hook: start a background check when one is due. Never waits. */
function checkInBackground() {
  try {
    if (!due()) return false;
    const { spawn } = require('child_process');
    spawn(process.execPath, [__filename, '--check'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return true;
  } catch { return false; }
}

if (require.main === module) {
  const a = process.argv.slice(2);
  if (!a.includes('--check')) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); }
  check({ force: a.includes('--force') }).then((r) => { console.log(JSON.stringify(r)); process.exit(r.result === 'failed' ? 1 : 0); });
}

module.exports = { check, checkInBackground, verifyBundle, installedVersion, due, pubKey };
