#!/usr/bin/env node
/**
 * The Clerk v1.2 — project folder, rotation + gzip, turn_end / session_end. Runs the REAL hook scripts as child
 * processes (the way Claude Code runs them). CLERK_SCRIPTS=<dir> runs the same tests against another copy
 * (used to show these tests FAIL on v1.1).
 */
'use strict';
const { spawnSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const assert = require('assert');

const S = process.env.CLERK_SCRIPTS || path.join(__dirname, '..', 'scripts');
let passed = 0, failed = 0;
const queue = [];
const test = (name, fn) => queue.push([name, fn]);

function tmpProject() { return fs.mkdtempSync(path.join(os.tmpdir(), 'clerk12-')); }
function envFor(extra) { const e = { ...process.env, ...extra }; delete e.CLERK_OFF; if (!extra || !('CLAUDE_PROJECT_DIR' in extra)) delete e.CLAUDE_PROJECT_DIR; return e; }
function run(script, input, env) {
  const r = spawnSync(process.execPath, [path.join(S, script)], { input: JSON.stringify(input), env: envFor(env), encoding: 'utf8', timeout: 20000 });
  return r;
}
function runAsync(script, input, env) {
  return new Promise((res) => {
    const p = spawn(process.execPath, [path.join(S, script)], { env: envFor(env) });
    p.on('close', res); p.stdin.end(JSON.stringify(input));
  });
}
const logOf = (proj) => path.join(proj, '.claude', 'clerk', 'observations.jsonl');
const records = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const obs = (cwd, i) => ({ session_id: 's1', cwd, tool_name: 'Bash', tool_input: { command: `echo ${i}` }, tool_response: 'x'.repeat(200) });

// ---- item 3: the project's log, not the shell's folder ----
test('cwd inside .claude/clerk logs to the project (no nested .claude/clerk/.claude/clerk)', () => {
  const p = tmpProject(); const inner = path.join(p, '.claude', 'clerk'); fs.mkdirSync(inner, { recursive: true });
  run('capture.js', obs(inner, 1));
  assert.ok(fs.existsSync(logOf(p)), 'project log missing');
  assert.ok(!fs.existsSync(path.join(inner, '.claude')), 'nested log folder was created');
});
test('cd into a subfolder: CLAUDE_PROJECT_DIR wins over the shell folder', () => {
  const p = tmpProject(); const sub = path.join(p, 'tools', 'x'); fs.mkdirSync(sub, { recursive: true });
  run('capture.js', obs(sub, 1), { CLAUDE_PROJECT_DIR: p });
  run('user-prompt.js', { session_id: 's1', cwd: sub, prompt: 'hi' }, { CLAUDE_PROJECT_DIR: p });
  assert.strictEqual(records(logOf(p)).length, 2);
  assert.ok(!fs.existsSync(path.join(sub, '.claude')), 'stray log folder in the subfolder');
});

// ---- item 5: turn_end vs session_end ----
test('Stop hook writes turn_end, not session_end', () => {
  const p = tmpProject(); run('capture.js', obs(p, 1));
  run('session-end.js', { session_id: 's1', cwd: p });
  const last = records(logOf(p)).pop();
  assert.strictEqual(last.type, 'turn_end');
});
test('SessionEnd hook writes session_end with the reason', () => {
  const p = tmpProject(); run('capture.js', obs(p, 1));
  run('session-close.js', { session_id: 's1', cwd: p, reason: 'exit' });
  const last = records(logOf(p)).pop();
  assert.deepStrictEqual([last.type, last.reason], ['session_end', 'exit']);
});

// ---- item 4: rotation during a session, gzip, read-back ----
test('capture rotates a long session and gzips the archive (byte-exact, index count, summary first)', () => {
  const p = tmpProject(); const env = { CLERK_MAX_BYTES: '4000' };
  for (let i = 0; i < 20; i++) run('capture.js', obs(p, i), env);
  const dir = path.join(p, '.claude', 'clerk');
  const gz = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl.gz'));
  assert.ok(gz.length >= 1, 'no .jsonl.gz archive');
  assert.strictEqual(fs.readdirSync(dir).filter((f) => /^observations_archive_.*\.jsonl$/.test(f)).length, 0, 'plain archive left');
  const idx = JSON.parse(fs.readFileSync(path.join(dir, 'archives.json'), 'utf8'));
  let inArchives = 0;
  for (const f of gz) { const n = zlib.gunzipSync(fs.readFileSync(path.join(dir, f))).toString().split('\n').filter(Boolean).length; assert.strictEqual(idx[f], n, `index count ${f}`); inArchives += n; }
  const live = records(logOf(p));
  assert.strictEqual(live[0].type, 'rotation_summary');
  const all = inArchives + live.length - live.filter((r) => r.type === 'rotation_summary').length
    - 0; // summaries inside archives are counted below
  const obsTotal = gz.reduce((a, f) => a + zlib.gunzipSync(fs.readFileSync(path.join(dir, f))).toString().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.type === 'observation').length, 0)
    + live.filter((r) => r.type === 'observation').length;
  assert.strictEqual(obsTotal, 20, `observations kept: ${obsTotal} of 20`);
  assert.ok(all > 0);
});
test('8 parallel writers across a rotation lose no record', async () => {
  const p = tmpProject(); const env = { CLERK_MAX_BYTES: '3000' };
  const N = 48;
  for (let b = 0; b < N; b += 8) await Promise.all(Array.from({ length: 8 }, (_, k) => runAsync('capture.js', obs(p, b + k), env)));
  const dir = path.join(p, '.claude', 'clerk');
  const seen = new Set();
  for (const f of fs.readdirSync(dir)) {
    if (!/^observations.*\.jsonl(\.gz)?$/.test(f)) continue;
    const buf = fs.readFileSync(path.join(dir, f));
    const txt = (f.endsWith('.gz') ? zlib.gunzipSync(buf) : buf).toString();
    for (const l of txt.split('\n').filter(Boolean)) { const r = JSON.parse(l); if (r.type === 'observation') seen.add(r.summary); }
  }
  assert.strictEqual(seen.size, N, `records kept: ${seen.size} of ${N}`);
  assert.ok(fs.readdirSync(dir).some((f) => f.endsWith('.jsonl.gz')), 'the run never crossed a rotation');
  assert.ok(!fs.existsSync(path.join(dir, '.rotate.lock')), 'lock left behind');
});
test('session-start gzips plain v1.1 archives (read back equal) and still counts them', () => {
  const p = tmpProject(); const dir = path.join(p, '.claude', 'clerk'); fs.mkdirSync(dir, { recursive: true });
  const body = Array.from({ length: 50 }, (_, i) => JSON.stringify({ type: 'observation', ts: '2026-01-01T00:00:00Z', session: 'old', tool: 'Bash', summary: `cmd ${i}` })).join('\n') + '\n';
  fs.writeFileSync(path.join(dir, 'observations_archive_20260101.jsonl'), body);
  const r = run('session-start.js', { session_id: 's2', cwd: p });
  assert.ok(!fs.existsSync(path.join(dir, 'observations_archive_20260101.jsonl')), 'plain archive still there');
  assert.strictEqual(zlib.gunzipSync(fs.readFileSync(path.join(dir, 'observations_archive_20260101.jsonl.gz'))).toString(), body);
  const ctx = JSON.parse(r.stdout).hookSpecificOutput?.additionalContext || r.stdout;
  assert.ok(/5[0-9] records/.test(ctx), `count not in context: ${String(ctx).slice(0, 120)}`);
});
test('search reads a .gz archive', () => {
  const p = tmpProject(); const dir = path.join(p, '.claude', 'clerk'); fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'observations_archive_20260102.jsonl.gz');
  fs.writeFileSync(f, zlib.gzipSync(JSON.stringify({ type: 'observation', ts: '2026-01-02T00:00:00Z', session: 'old', tool: 'Bash', summary: 'cmd needle-4711' }) + '\n'));
  const r = spawnSync(process.execPath, [path.join(S, 'search.js'), '--log', f, 'needle-4711'], { encoding: 'utf8' });
  assert.ok(r.stdout.includes('needle-4711'), `not found: ${r.stdout}${r.stderr}`);
});

(async () => {
  console.log('\n  The Clerk v1.2 — tests\n');
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log(`  PASS  ${name}`); }
    catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`); }
  }
  console.log(`\n  Results: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})();
