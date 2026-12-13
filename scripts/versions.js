/**
 * CLERK — versioned installs (v1.3), shared by install.js (by hand) and update.js (automatic).
 *
 * Layout in the clerk home:   run.js          the stable launcher every hook calls (scripts/run.js)
 *                             versions/<v>/   one folder per version, never changed after it is complete
 *                             active.json     {"active": "<v>", "previous": "<v>"}, replaced by an atomic rename
 *                             scripts/        the pre-launcher install; kept as the last fallback, never touched
 *
 * Order of an install, and what a stop at each point leaves (the test seam CLERK_TEST_CRASH=<point> exits there):
 *   staged     new files in versions/.stage-*, self-tested      -> hooks run the old selection
 *   renamed    versions/<v> complete                            -> hooks run the old selection
 *   probed     a NEW process ran <v>'s self-test through <v>'s  -> hooks run the old selection
 *              OWN run.js (so a broken launcher never replaces the working one)
 *   launcher   run.js in place                                  -> hooks run the old selection (or scripts/)
 *   activated  active.json names <v>, the old one as previous   -> hooks run <v>, fall back to previous
 *   hooks      settings point at run.js (written by rename)     -> done
 * A version whose self-test or probe failed is recorded by the updater and not tried again automatically.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const VER = /^\d+\.\d+\.\d+$/;

function crashPoint(point) {
  if (process.env.CLERK_TEST_CRASH === point) process.exit(9);
  // CLERK_TEST_FAIL=<point>: a storage error (EIO) there instead, for the retry tests.
  if (process.env.CLERK_TEST_FAIL === point) throw Object.assign(new Error('EIO: test storage error at ' + point), { code: 'EIO' });
}

/** Rename with retries: on Windows a just-written folder (antivirus, indexer) can refuse for a moment. */
function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try { return fs.renameSync(from, to); } catch (e) {
      if (i >= 9 || !/EPERM|EBUSY|EACCES/.test(e.code || '')) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

/** Replace a file in one step: write a side file, then rename it over the target. */
function writeAtomic(file, data) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, data);
  renameRetry(tmp, file);
}

function readActive(home) {
  try {
    const a = JSON.parse(fs.readFileSync(path.join(home, 'active.json'), 'utf8'));
    return { active: VER.test(a.active || '') ? a.active : null, previous: VER.test(a.previous || '') ? a.previous : null };
  } catch { return { active: null, previous: null }; }
}

/** The version the hooks run now: active.json, else the pre-launcher scripts/VERSION. */
const complete = (home, v) => !!v && fs.existsSync(path.join(home, 'versions', v, '.complete'));

/** The version the launcher really runs: the same order as run.js (active, previous, then scripts/). */
function runningVersion(home) {
  const a = readActive(home);
  if (complete(home, a.active)) return a.active;
  if (complete(home, a.previous)) return a.previous;
  try { return fs.readFileSync(path.join(home, 'scripts', 'VERSION'), 'utf8').trim(); } catch { return ''; }
}

/** Write `files` ({name: Buffer|string}) as versions/<version>, self-tested in a new process. Returns its folder. */
function stageVersion(home, version, files) {
  if (!VER.test(version)) throw new Error('bad version ' + version);
  const root = path.join(home, 'versions');
  fs.mkdirSync(root, { recursive: true });
  const target = path.join(root, version);
  const act = readActive(home);
  if (act.active === version && fs.existsSync(path.join(target, '.complete'))) return target;   // already there
  const stage = path.join(root, `.stage-${version}-${process.pid}`);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage);
  for (const [name, buf] of Object.entries(files)) fs.writeFileSync(path.join(stage, name), buf);
  const env = { ...process.env, CLERK_OFF: '' };
  delete env.CLERK_TEST_CRASH; delete env.CLERK_TEST_FAIL;
  const t = spawnSync(process.execPath, [path.join(stage, 'selftest.js')], { encoding: 'utf8', timeout: 60000, env });
  if (t.status !== 0) {
    fs.rmSync(stage, { recursive: true, force: true });
    throw new Error('self-test failed: ' + String(t.stderr || t.stdout || t.error).trim().slice(0, 300));
  }
  fs.writeFileSync(path.join(stage, '.complete'), new Date().toISOString());
  crashPoint('staged');
  // A folder of this version that is not the running one is replaced (an earlier, unfinished attempt).
  if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
  renameRetry(stage, target);
  crashPoint('renamed');
  return target;
}

/** Put run.js from `fromDir` into the home, atomically, when it differs. */
function placeLauncher(home, fromDir) {
  const src = fs.readFileSync(path.join(fromDir, 'run.js'));
  const dst = path.join(home, 'run.js');
  let cur = null; try { cur = fs.readFileSync(dst); } catch { /* none yet */ }
  if (!cur || !cur.equals(src)) writeAtomic(dst, src);
  crashPoint('launcher');
}

/** A NEW process starts <version> through ITS OWN launcher (against the real home) and runs its self-test. */
function probe(home, version) {
  const env = { ...process.env, CLERK_RUN_VERSION: version, CLERK_RUN_HOME: home, CLERK_OFF: '' };
  delete env.CLERK_TEST_CRASH; delete env.CLERK_TEST_FAIL;
  const r = spawnSync(process.execPath, [path.join(home, 'versions', version, 'run.js'), 'selftest.js'], { encoding: 'utf8', timeout: 60000, env });
  const ok = r.status === 0 && /selftest ok/.test(r.stdout || '');
  if (ok) crashPoint('probed');
  return ok ? { ok } : { ok, error: String(r.stderr || r.stdout || r.error || 'exit ' + r.status).trim().slice(0, 300) };
}

/** Make <version> active; the one it replaces becomes `previous` (the launcher's fallback). */
function activate(home, version) {
  // `previous` must be a copy that WORKS: the one the launcher runs now (a lost active folder is not a fallback).
  const cur = readActive(home);
  const working = complete(home, cur.active) ? cur.active : (complete(home, cur.previous) ? cur.previous : null);
  const previous = working && working !== version ? working : (complete(home, cur.previous) && cur.previous !== version ? cur.previous : null);
  writeAtomic(path.join(home, 'active.json'), JSON.stringify({ active: version, previous: previous || null, at: new Date().toISOString() }, null, 2));
  crashPoint('activated');
}

/** Register the hooks with the ACTIVE version's hooks.js, in a new process (never a cached module). */
function registerHooks(home, settings) {
  const r = spawnSync(process.execPath, [path.join(home, 'run.js'), 'hooks.js', '--ensure', settings, home], { encoding: 'utf8', timeout: 30000 });
  let changed = null;
  try { changed = JSON.parse(String(r.stdout || '').trim()).changed; } catch { /* not ok */ }
  if (r.status === 0 && Array.isArray(changed)) {
    // Durable binding: the hooks are registered FOR this version in this settings file. Any check that finds another
    // running version (a stop after `activate`, a rollback, a fallback) registers again.
    writeAtomic(path.join(home, 'hooks-registered.json'), JSON.stringify({ version: runningVersion(home), settings, at: new Date().toISOString() }));
    return { hooks: 'ok', changed };
  }
  const why = r.status === 3 ? 'settings file does not parse' : String(r.stderr || r.error || 'exit ' + r.status).trim().slice(0, 200);
  return { hooks: 'pending', error: why };
}

/** True when the hooks were registered for the version that runs now, in this settings file. */
function hooksCurrent(home, settings) {
  if (!fs.existsSync(path.join(home, 'run.js'))) return true;   // no launcher yet: only an install can register
  try {
    const m = JSON.parse(fs.readFileSync(path.join(home, 'hooks-registered.json'), 'utf8'));
    return m.version === runningVersion(home) && m.settings === settings;
  } catch { return false; }
}

/** Remove version folders that are neither active nor previous, and stage leftovers of other runs. */
function prune(home) {
  const root = path.join(home, 'versions');
  const keep = new Set(Object.values(readActive(home)).filter(Boolean));
  let names = [];
  try { names = fs.readdirSync(root); } catch { return; }
  for (const n of names) {
    if (keep.has(n) || n.endsWith('-' + process.pid)) continue;
    try { fs.rmSync(path.join(root, n), { recursive: true, force: true }); } catch { /* in use: next time */ }
  }
}

/** The whole install: stage, launcher, probe, activate, register, prune. Throws before `activate` on any failure. */
function installVersion(home, version, files, settings) {
  const dir = stageVersion(home, version, files);
  const pr = probe(home, version);
  if (!pr.ok) throw new Error('probe failed: ' + pr.error);
  placeLauncher(home, dir);
  activate(home, version);
  const h = registerHooks(home, settings);
  prune(home);
  return h;
}

module.exports = { VER, crashPoint, renameRetry, writeAtomic, readActive, runningVersion, stageVersion, placeLauncher,
  probe, activate, registerHooks, hooksCurrent, prune, installVersion };
