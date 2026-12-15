/**
 * The Clerk v1.3.3 - Uran's review of f086f0d9: the catch-up compared the saved queue with a map that had also collected
 * the late prompts from disk, so a stable late prompt voided every archive commit (0/10,000 under a busy writer).
 * His controls run here unchanged (tests/review-f086f0d9, SHA256SUMS); his assess.py scores them. The deterministic
 * readers + matrix checks always run; the timed pressure runs only with CLERK_PRESSURE=1 (a real writer, ~15 s).
 * Run: node tests/test-review-f086.js   (Linux/macOS)
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let sqliteOk = true; try { require('node:sqlite'); } catch { sqliteOk = false; }
if (!sqliteOk) { console.log('SKIP: node:sqlite unavailable'); process.exit(0); }
if (process.platform === 'win32') { console.log('SKIP: Uran\'s f086f0d9 checks write under /tmp; run them on Linux'); process.exit(0); }
const PY = ['python3', 'python'].find((p) => spawnSync(p, ['--version'], { encoding: 'utf8' }).status === 0);
if (!PY) { console.log('FAIL: python is needed to score the checks'); process.exit(1); }

const CTL = path.join(__dirname, 'review-f086f0d9');
const root = path.join(__dirname, '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'clerk-rf086-'));
const box = fs.mkdtempSync(path.join(os.tmpdir(), 'clerk-rf086-home-')), gitcfg = path.join(box, '.gitconfig'); fs.writeFileSync(gitcfg, '');
const env = { ...process.env, CLERK_OFF: '', CLERK_TEST_CRASH: '', CLERK_TEST_FAIL: '', HOME: box, USERPROFILE: box,
  XDG_CONFIG_HOME: path.join(box, '.config'), GIT_CONFIG_GLOBAL: gitcfg, GIT_CONFIG_NOSYSTEM: '1' };
let childFailed = 0;   // Uran's follow-up on f086f0d9: a crashed or failed control fails this run, whatever assess.py says
const run = (file, args, log, append) => {
  const r = spawnSync(process.execPath, [path.join(CTL, file), ...args], { cwd: root, encoding: 'utf8', timeout: 1200000, env });
  (append ? fs.appendFileSync : fs.writeFileSync)(path.join(out, log + '.log'), r.stdout || '');
  if (r.status !== 0 || r.signal || r.error) {
    childFailed++;
    console.log(`  FAIL (${file} ${args.join(' ')} exit ${r.status} signal ${r.signal || '-'}${r.error ? ' error ' + r.error.message : ''}: ${(r.stderr || '').split('\n').slice(-3).join(' | ')})`);
  }
};
run('readers.cjs', [], 'raw');
run('matrix.cjs', [], 'matrix');
const timed = process.env.CLERK_PRESSURE === '1';
if (timed) for (const v of ['normal', 'inArchive', 'inLive']) run('pressure.cjs', ['deferred', v], 'pressure', v !== 'normal');
const a = spawnSync(PY, [path.join(CTL, 'assess.py'), out, ...(timed ? [] : ['--deterministic'])], { encoding: 'utf8' });
process.stdout.write(a.stdout || ''); if (a.stderr) process.stdout.write(a.stderr);
fs.rmSync(box, { recursive: true, force: true });
const ok = a.status === 0 && !a.signal && !childFailed;
if (childFailed) console.log(`FAIL: ${childFailed} control(s) did not finish with exit 0`);
if (ok) fs.rmSync(out, { recursive: true, force: true }); else console.log('logs kept in ' + out);
process.exit(ok ? 0 : 1);
