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
// Every case runs with its own home folder, and every fixture lives under it, so the walk stops there and never
// meets the real home's log; no inherited CLERK_SKILL_DIRS (GPT r3 minors).
const testHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'clerk-home-')));
const env = () => { const e = { ...process.env, USERPROFILE: testHome, HOME: testHome }; delete e.CLAUDE_PROJECT_DIR; delete e.CLERK_OFF; delete e.CLERK_SKILL_DIRS; return e; };
const run = (cwd, args, extra) => spawnSync(process.execPath, [path.join(S, 'recall.js'), ...args], { cwd, encoding: 'utf8', timeout: 60000, env: { ...env(), ...extra } });
const tmp = (p) => fs.realpathSync.native(fs.mkdtempSync(path.join(testHome, p)));   // canonical paths: the answer names real paths
const rec = { session: 's1', ts: '2026-07-01T10:00:00.000Z', type: 'observation', tool: 'mcp__spike-chat__post_to_chat',
  summary: 'mcp spike-chat.post_to_chat: ' + JSON.stringify({ to: 'W', text: 'the bankfeeds branch passed review' }) };

const agent = tmp('clerk-dir-');
fs.mkdirSync(path.join(agent, '.claude', 'clerk'), { recursive: true });
fs.writeFileSync(path.join(agent, '.claude', 'clerk', 'observations.jsonl'), JSON.stringify(rec) + '\n');
const sub = path.join(agent, 'repos', 'bankfeeds'); fs.mkdirSync(sub, { recursive: true });
const elsewhere = tmp('clerk-none-');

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
test('--index builds into the folder it runs in, never the agent folder above (no walk for --index)', () => {
  const own = path.join(agent, 'repos', 'own'); fs.mkdirSync(path.join(own, '.claude', 'clerk'), { recursive: true });
  fs.writeFileSync(path.join(own, '.claude', 'clerk', 'observations.jsonl'), JSON.stringify(rec) + '\n');
  const r = run(own, ['--index']);
  let sqlite = true; try { require('node:sqlite'); } catch { sqlite = false; }
  if (sqlite) { assert.strictEqual(r.status, 0, r.stdout + r.stderr); assert.ok(fs.existsSync(path.join(own, '.claude', 'clerk', 'recall.db')), 'no recall.db where it ran'); }
  assert.ok(!fs.existsSync(path.join(agent, '.claude', 'clerk', 'recall.db')), 'recall.db appeared in the agent folder');
  fs.rmSync(own, { recursive: true, force: true });
});
test('--skills lists the skills of the folder it runs in (no walk), not refused for a missing log', () => {
  const sk = path.join(sub, '.claude', 'skills', 'kid-skill'); fs.mkdirSync(sk, { recursive: true });
  fs.writeFileSync(path.join(sk, 'SKILL.md'), '---\nname: kid-skill\ndescription: only in the subfolder\n---\nbody\n');
  const r = run(sub, ['--skills', '--json']);
  fs.rmSync(path.join(sub, '.claude'), { recursive: true, force: true });
  assert.notStrictEqual(r.status, 2, r.stdout + r.stderr);
  const rows = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const kid = rows.find((x) => x.name === 'kid-skill');
  assert.ok(kid && kid.onDisk && kid.scope === 'project', 'kid-skill not listed as a project skill: ' + r.stdout.slice(0, 300));
});
test('--dir followed by another flag: exit 2', () => {
  const r = run(agent, ['--skills', '--dir', '--json']);
  assert.strictEqual(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /--dir needs a folder/);
});
test('a FOLDER named observations.jsonl beside an archive: the scan reads the archive (no EISDIR)', () => {
  const p = tmp('clerk-mix-');
  fs.mkdirSync(path.join(p, '.claude', 'clerk', 'observations.jsonl'), { recursive: true });
  fs.writeFileSync(path.join(p, '.claude', 'clerk', 'observations_archive_20261203.jsonl.gz'), require('zlib').gzipSync(JSON.stringify(rec) + '\n'));
  const r = run(p, ['--scan', 'bankfeeds']);
  fs.rmSync(p, { recursive: true, force: true });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /1 hit\(s\)/);
});
test('a project clerk folder that is a LINK to the home install is not a log (skipped if links need rights)', () => {
  const home = tmp('clerk-h2-'), link = path.join(home, 'work', 'p2', '.claude', 'clerk');
  try {
    fs.mkdirSync(path.join(home, '.claude', 'clerk'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'clerk', 'observations.jsonl'), JSON.stringify(rec) + '\n');
    fs.mkdirSync(path.dirname(link), { recursive: true });   // below the home folder, as an agent folder is
    try { fs.symlinkSync(path.join(home, '.claude', 'clerk'), link, 'junction'); } catch (e) { console.log('       (skipped: ' + e.code + ')'); return; }
    const r = run(path.join(home, 'work', 'p2'), ['--scan', 'bankfeeds'], { USERPROFILE: home, HOME: home });
    assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  } finally { try { fs.rmSync(link); } catch { /* not made */ } fs.rmSync(home, { recursive: true, force: true }); }
});
test('a project LOG FILE that is a link to the home install log is not a log (skipped if links need rights)', () => {
  const home = tmp('clerk-h3-'), proj = path.join(home, 'work', 'p3'), lf = path.join(proj, '.claude', 'clerk', 'observations.jsonl');
  try {
    fs.mkdirSync(path.join(home, '.claude', 'clerk'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'clerk', 'observations.jsonl'), JSON.stringify(rec) + '\n');
    fs.mkdirSync(path.dirname(lf), { recursive: true });
    try { fs.symlinkSync(path.join(home, '.claude', 'clerk', 'observations.jsonl'), lf, 'file'); } catch (e) { console.log('       (skipped: ' + e.code + ')'); return; }
    const r = run(proj, ['--scan', 'bankfeeds'], { USERPROFILE: home, HOME: home });
    assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
test('a log link that cannot be read (a loop) stops recall with the path, never another log (skipped if links need rights)', () => {
  const p = path.join(sub, 'loop'), lf = path.join(p, '.claude', 'clerk', 'observations.jsonl');
  try {
    fs.mkdirSync(path.dirname(lf), { recursive: true });
    try { fs.symlinkSync('observations.jsonl', lf, 'file'); } catch (e) { console.log('       (skipped: ' + e.code + ')'); return; }
    const r = run(p, ['--scan', 'bankfeeds']);
    assert.strictEqual(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /cannot read/);
  } finally { fs.rmSync(p, { recursive: true, force: true }); }
});
test('--index from a subfolder WITHOUT its own log never builds into the agent folder above', () => {
  const r = run(sub, ['--index']);
  assert.ok(!fs.existsSync(path.join(agent, '.claude', 'clerk', 'recall.db')), 'recall.db appeared in the agent folder: ' + r.stdout + r.stderr);
});
test('--dir with no value: exit 2', () => {
  const r = run(agent, ['bankfeeds', '--dir']);
  assert.strictEqual(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /--dir needs a folder/);
});

fs.rmSync(testHome, { recursive: true, force: true });
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
