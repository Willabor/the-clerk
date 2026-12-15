/**
 * The Clerk v1.3.4 - Uran's review of ce91a67b: similar identifiers took every slot, names fell out before ranking,
 * the plan pointer depended on JSON field order and lost the DM recipient, and failed saves counted as history.
 * His replay runs here unchanged (tests/review-ce91a67b, SHA256SUMS): the real capture, index and user-prompt
 * processes on synthetic records, twice (build, then an explicit rebuild); his assess.py scores both (29 + 29).
 * Run: node tests/test-review-ce91.js   (Linux/macOS: it writes under /tmp)
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let sqliteOk = true; try { require('node:sqlite'); } catch { sqliteOk = false; }
if (!sqliteOk) { console.log('SKIP: node:sqlite unavailable'); process.exit(0); }
if (process.platform === 'win32') { console.log('SKIP: Uran\'s ce91a67b replay writes under /tmp; run it on Linux'); process.exit(0); }
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'clerk-rce91-'));
const r = spawnSync('bash', [path.join(__dirname, 'review-ce91a67b', 'replay.sh'), path.join(__dirname, '..'), out],
  { encoding: 'utf8', timeout: 1200000 });
process.stdout.write((r.stdout || '').split('\n').filter((l) => /passed|FAIL|^cases|^rebuild/.test(l)).join('\n') + '\n');
const ok = r.status === 0 && !r.signal && !r.error;
if (!ok) console.log(`FAIL: replay exit ${r.status} signal ${r.signal || '-'}${r.error ? ' ' + r.error.message : ''}; logs kept in ${out}\n${(r.stderr || '').slice(-2000)}`);
else fs.rmSync(out, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
