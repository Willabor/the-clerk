/**
 * The Clerk v1.3.3 - Uran's review of 822e2c17 (5 findings, 12 of his 40 checks failed). His checks run here unchanged
 * (tests/review-822e2c17, SHA256SUMS) and his assess.py scores them; README.txt there names the one adaptation (install).
 *   1 a late prompt in a source not yet indexed must never pair with an earlier ask (both directions, hidden wakes, queue)
 *   2 a transient rotation or an indexed live log must not block the catch-up (warm build 0/6,000 on 822e2c17)
 *   3 compressOld between commits / before the open: relist, never throw
 *   4 the release version advances, so an install over 1.3.0 really replaces the indexer and its helper
 *   5 the CLI counts include the catch-up work
 * Run: node tests/test-review-822.js   (Linux/macOS: counts.cjs writes under /tmp)
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let sqliteOk = true; try { require('node:sqlite'); } catch { sqliteOk = false; }
if (!sqliteOk) { console.log('SKIP: node:sqlite unavailable'); process.exit(0); }
if (process.platform === 'win32') { console.log('SKIP: Uran\'s 822e2c17 checks write under /tmp; run them on Linux'); process.exit(0); }
const PY = ['python3', 'python'].find((p) => spawnSync(p, ['--version'], { encoding: 'utf8' }).status === 0);
if (!PY) { console.log('FAIL: python is needed to score the checks'); process.exit(1); }

const CTL = path.join(__dirname, 'review-822e2c17');
const root = path.join(__dirname, '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'clerk-r822-'));
// Children never see the caller's home or Git config (Uran P2 on 31f5b1eb).
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'clerk-r822-home-')), gitcfg = path.join(box, '.gitconfig'); fs.writeFileSync(gitcfg, '');
const env = { ...process.env, CLERK_OFF: '', CLERK_TEST_CRASH: '', CLERK_TEST_FAIL: '', HOME: box, USERPROFILE: box,
  XDG_CONFIG_HOME: path.join(box, '.config'), GIT_CONFIG_GLOBAL: gitcfg, GIT_CONFIG_NOSYSTEM: '1' };
const run = (file, args, log, append) => {
  const r = spawnSync(process.execPath, [path.join(CTL, file), ...args], { cwd: root, encoding: 'utf8', timeout: 1200000, env });
  (append ? fs.appendFileSync : fs.writeFileSync)(path.join(out, log + '.log'), r.stdout || '');
  if (r.status !== 0) console.log(`  (${file} ${args.join(' ')} exit ${r.status}: ${(r.stderr || '').split('\n').slice(-3).join(' | ')})`);
};
run('churn.cjs', [], 'churn-src');
run('handover.cjs', [], 'handover-src');
run('readers.cjs', [], 'readers');
run('install-local.cjs', [], 'install');
run('counts.cjs', [], 'install', true);
run('progress.cjs', ['cold'], 'progress');
run('progress.cjs', ['warm'], 'progress', true);
run('rotate.cjs', [], 'rotate');
const a = spawnSync(PY, [path.join(CTL, 'assess.py'), out], { encoding: 'utf8' });
process.stdout.write(a.stdout || ''); if (a.stderr) process.stdout.write(a.stderr);
fs.rmSync(box, { recursive: true, force: true });
if (a.status === 0) fs.rmSync(out, { recursive: true, force: true }); else console.log('logs kept in ' + out);
process.exit(a.status === 0 ? 0 : 1);
