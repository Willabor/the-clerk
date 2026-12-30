#!/usr/bin/env node
/**
 * recall.js finds the agent's log from a subfolder and never answers "0 hits" when there is no log (2026-12-30:
 * Tax's shell was inside another folder, recall printed "0 hit(s)", and Tax told Willabor the history was gone).
 * Runs the REAL CLI as a child process; no --dir, cwd set per case. Needs no node:sqlite (the scan path answers).
 */
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

const S = process.env.CLERK_SCRIPTS || path.join(__dirname, '..', 'scripts');
let passed = 0, failed = 0;
const env = () => { const e = { ...process.env }; delete e.CLAUDE_PROJECT_DIR; delete e.CLERK_OFF; return e; };
const run = (cwd, args, extra) => spawnSync(process.execPath, [path.join(S, 'recall.js'), ...args], { cwd, encoding: 'utf8', timeout: 60000, env: { ...env(), ...extra } });
const rec = { session: 's1', ts: '2026-07-01T10:00:00.000Z', type: 'observation', tool: 'mcp__spike-chat__post_to_chat',
  summary: 'mcp spike-chat.post_to_chat: ' + JSON.stringify({ to: 'W', text: 'the bankfeeds branch passed review' }) };

const agent = fs.mkdtempSync(path.join(os.tmpdir(), 'clerk-dir-'));
fs.mkdirSync(path.join(agent, '.claude', 'clerk'), { recursive: true });
fs.writeFileSync(path.join(agent, '.claude', 'clerk', 'observations.jsonl'), JSON.stringify(rec) + '\n');
const sub = path.join(agent, 'repos', 'bankfeeds'); fs.mkdirSync(sub, { recursive: true });
const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'clerk-none-'));

function test(name, fn) { try { fn(); passed++; console.log('  ok   ' + name); } catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); } }

test('from the agent folder: the hit', () => {
  const r = run(agent, ['--scan', 'bankfeeds']);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /1 hit\(s\)/);
});
test('from a subfolder of the agent folder: the SAME hit (walks up to the log)', () => {
  const r = run(sub, ['--scan', 'bankfeeds']);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /1 hit\(s\)/);
  assert.ok(r.stdout.includes(path.join(agent, '.claude', 'clerk')), 'the answer names the log it searched: ' + r.stdout);
});
test('a folder with no log anywhere above: exit 2 and says so, never "0 hit(s)"', () => {
  const r = run(elsewhere, ['--scan', 'bankfeeds']);
  assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /no Clerk log in/); assert.doesNotMatch(r.stdout, /hit\(s\)/);
});
test('--dir naming a folder with no log: exit 2 and says so', () => {
  const r = run(agent, ['--dir', path.join(elsewhere, '.claude', 'clerk'), 'bankfeeds']);
  assert.strictEqual(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /no Clerk log in/);
});
test('a real miss in a real log is still exit 1 with "0 hit(s)"', () => {
  const r = run(sub, ['--scan', 'nothinglikethis']);
  assert.strictEqual(r.status, 1, r.stdout + r.stderr); assert.match(r.stdout, /0 hit\(s\)/);
});

test('the shell in the HOME folder (whose .claude/clerk is the Clerk install): exit 2, not the install log', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clerk-home-'));
  fs.mkdirSync(path.join(home, '.claude', 'clerk'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'clerk', 'observations.jsonl'), JSON.stringify(rec) + '\n');
  const r = run(home, ['--scan', 'bankfeeds'], { USERPROFILE: home, HOME: home });
  fs.rmSync(home, { recursive: true, force: true });
  assert.strictEqual(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /no Clerk log in/);
});

test('CLAUDE_PROJECT_DIR set to a subfolder: walks up from it', () => {
  const r = run(elsewhere, ['--scan', 'bankfeeds'], { CLAUDE_PROJECT_DIR: sub });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /1 hit\(s\)/);
});
test('a log kept only as an archive (.gz) is a log', () => {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), 'clerk-gz-'));
  fs.mkdirSync(path.join(p, '.claude', 'clerk'), { recursive: true }); fs.mkdirSync(path.join(p, 'r'));
  fs.writeFileSync(path.join(p, '.claude', 'clerk', 'observations_archive_20261203.jsonl.gz'), require('zlib').gzipSync(JSON.stringify(rec) + '\n'));
  const r = run(path.join(p, 'r'), ['--scan', 'bankfeeds']);
  fs.rmSync(p, { recursive: true, force: true });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /1 hit\(s\)/);
});
test('a FOLDER named observations.jsonl is not a log: the walk goes on to the real one', () => {
  fs.mkdirSync(path.join(sub, '.claude', 'clerk', 'observations.jsonl'), { recursive: true });
  const r = run(sub, ['--scan', 'bankfeeds']);
  fs.rmSync(path.join(sub, '.claude'), { recursive: true, force: true });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr); assert.ok(r.stdout.includes(path.join(agent, '.claude', 'clerk')), r.stdout);
});
test('--index from a subfolder never builds into the agent folder (no walk for --index)', () => {
  run(sub, ['--index']);
  assert.ok(!fs.existsSync(path.join(agent, '.claude', 'clerk', 'recall.db')), 'recall.db appeared in the agent folder');
});
test('--skills from a subfolder is not refused for a missing log', () => {
  const r = run(sub, ['--skills'], { CLERK_SKILL_DIRS: path.join(os.tmpdir(), 'clerk-no-skills') });
  assert.notStrictEqual(r.status, 2, r.stdout + r.stderr);
});
test('--dir with no value: exit 2', () => {
  const r = run(agent, ['bankfeeds', '--dir']);
  assert.strictEqual(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /--dir needs a folder/);
});

for (const d of [agent, elsewhere]) fs.rmSync(d, { recursive: true, force: true });
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
