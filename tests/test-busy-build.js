/**
 * The Clerk v1.3.3 - the index must build on a BUSY log (rollout finding on 8fbdfb6, 2026-12-14).
 *
 * On a real project (357k records, ~300 MB of archives) the first build takes ~100 s. A live session keeps writing
 * the whole time: the live log grows and recall.dirty is touched. v1.3.0 published everything in ONE transaction and
 * rolled back whenever anything moved, 40 times, so the index stayed EMPTY. This test keeps a writer running during
 * the build (a separate process) and asks for Uran's three properties:
 *   1. a first usable snapshot appears while writes continue,
 *   2. later changes catch up,
 *   3. readers keep a consistent snapshot (every archive in the index is complete; a reader never sees half of one).
 * Run: node tests/test-busy-build.js   (needs node:sqlite, Node 22+)
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const assert = require('assert');
const { spawn } = require('child_process');

const S = path.join(__dirname, '..', 'scripts');
let sqliteOk = true; try { require('node:sqlite'); } catch { sqliteOk = false; }
if (!sqliteOk) { console.log('SKIP: node:sqlite unavailable'); process.exit(0); }
const ix = require(path.join(S, 'recall-index.js'));

const ARCHIVES = Number(process.env.BUSY_ARCHIVES || 24);
const PER = Number(process.env.BUSY_PER || 2500);
const rec = (i, a) => JSON.stringify({ type: 'observation', ts: `2026-11-${String(1 + (a % 28)).padStart(2, '0')}T10:${String(i % 60).padStart(2, '0')}:00Z`,
  session: `s${a}`, tool: 'Bash', summary: `archive${a} record${i} quartz${a}x${i} lantern`, response: 'x'.repeat(200) });

function makeLog() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clerk-busy-'));
  for (let a = 0; a < ARCHIVES; a++) {
    const lines = []; for (let i = 0; i < PER; i++) lines.push(rec(i, a));
    const day = String(1 + a).padStart(2, '0');
    fs.writeFileSync(path.join(dir, `observations_archive_202609${day}.jsonl.gz`), zlib.gzipSync(lines.join('\n') + '\n'));
  }
  fs.writeFileSync(path.join(dir, 'observations.jsonl'), [rec(1, 999), rec(2, 999)].join('\n') + '\n');
  return dir;
}

// The busy session: a complete record appended to the live log every 5 ms (a session writes all the time), and
// recall.dirty touched every dirtyMs. HARSH (20 ms) is shorter than any build attempt, the way a real first build
// (~100 s) always outlasts the gap between two changes: that is the red control, on 8fbdfb6 the index stays empty.
// CALM (2 s) is longer than a small publication, so the live log itself can be published while writes go on.
const HARSH_MS = Number(process.env.BUSY_HARSH_MS || 20);
const CALM_MS = Number(process.env.BUSY_CALM_MS || 2000);
function startWriter(dir, dirtyMs) {
  const code = `const fs=require('fs'),p=require('path');const d=${JSON.stringify(dir)};let n=0;
setInterval(()=>{const t=new Date();try{fs.writeFileSync(p.join(d,'recall.dirty'),'');fs.utimesSync(p.join(d,'recall.dirty'),t,t);}catch{}},${dirtyMs});
setInterval(()=>{const t=new Date();fs.appendFileSync(p.join(d,'observations.jsonl'),JSON.stringify({type:'observation',ts:t.toISOString(),session:'live',tool:'Bash',summary:'livewriter'+(n++)+' heron'})+'\\n');},5);`;
  return spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
}
const count = (dir, match) => {
  const db = new (require('node:sqlite').DatabaseSync)(path.join(dir, ix.INDEX_FILE), { readOnly: true });
  try { return db.prepare('SELECT count(*) c FROM hits WHERE hits MATCH ?').get(match).c; } finally { db.close(); }
};
const sources = (dir) => {
  const db = new (require('node:sqlite').DatabaseSync)(path.join(dir, ix.INDEX_FILE), { readOnly: true });
  try { return db.prepare('SELECT name, size, offset FROM sources').all(); } finally { db.close(); }
};

let pass = 0; let fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  ok  ', name); } catch (e) { fail++; console.log('  FAIL', name, '-', e.message); } };

const dir = makeLog();
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let w = startWriter(dir, HARSH_MS);
sleep(150);   // the writer is running before the build starts
try {
  const t0 = Date.now(); const r1 = ix.buildIndex(dir); const ms = Date.now() - t0;
  console.log(`  build under a harsh writer (mark every ${HARSH_MS} ms): ${JSON.stringify(r1)} in ${ms} ms (${ARCHIVES} archives x ${PER})`);
  t('1 RED CONTROL: every archive record is searchable while the writer never stops (8fbdfb6: none)', () => {
    const n = count(dir, 'lantern');   // the 2 seed live records also say lantern, and may or may not be published yet
    assert.ok(n === ARCHIVES * PER || n === ARCHIVES * PER + 2, `searchable archive records: ${n} of ${ARCHIVES * PER}`);
  });
  t('3 every indexed archive is complete (no half source)', () => {
    const arch = sources(dir).filter(s => s.name !== 'observations.jsonl');
    assert.strictEqual(arch.length, ARCHIVES);
    for (const s of arch) assert.strictEqual(s.offset, s.size, `${s.name} is half indexed`);
  });
} finally { w.kill(); }
w = startWriter(dir, CALM_MS);
sleep(150);
try {
  const r2 = ix.buildIndex(dir);
  t('2 the live log catches up while a calmer writer still runs', () => {
    assert.ok(r2 && r2.ok !== false, 'build not ok: ' + JSON.stringify(r2));
    assert.ok(count(dir, 'heron') > 0, 'live records written during the builds are not searchable');
    assert.strictEqual(count(dir, 'lantern'), ARCHIVES * PER + 2, 'archive records + the 2 seed live records, each once');
  });
} finally { w.kill(); }
const before = count(dir, 'heron');
fs.appendFileSync(path.join(dir, 'observations.jsonl'), rec(7, 555).replace('lantern', 'lantern finalmark') + '\n');
const r3 = ix.buildIndex(dir);
t('2 after the writer stops, the next build includes the last record', () => {
  assert.ok(r3 && r3.ok !== false); assert.strictEqual(count(dir, 'finalmark'), 1); assert.ok(count(dir, 'heron') >= before);
});
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
