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
let passed = 0, failed = 0, skipped = 0;
const skip = (e) => { console.log('       (skipped: ' + e.code + ')'); return 'skipped'; };   // counted apart from passes
// Every case runs with its own home folder, and every fixture lives under it, so the walk stops there and never
// meets the real home's log; no inherited CLERK_SKILL_DIRS (GPT r3 minors).
const testHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'clerk-home-')));
const env = () => { const e = { ...process.env, USERPROFILE: testHome, HOME: testHome }; delete e.CLAUDE_PROJECT_DIR; delete e.CLERK_OFF; delete e.CLERK_SKILL_DIRS; return e; };
const run = (cwd, args, extra) => spawnSync(process.execPath, [path.join(S, 'recall.js'), ...args], { cwd, encoding: 'utf8', timeout: 60000, env: { ...env(), ...extra } });
const noLinks = (e) => !!e && ['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(e.code);   // links need rights here
const tmp = (p) => fs.realpathSync.native(fs.mkdtempSync(path.join(testHome, p)));   // canonical paths: the answer names real paths
const rec = { session: 's1', ts: '2026-07-01T10:00:00.000Z', type: 'observation', tool: 'mcp__spike-chat__post_to_chat',
  summary: 'mcp spike-chat.post_to_chat: ' + JSON.stringify({ to: 'W', text: 'the bankfeeds branch passed review' }) };

const agent = tmp('clerk-dir-');
fs.mkdirSync(path.join(agent, '.claude', 'clerk'), { recursive: true });
fs.writeFileSync(path.join(agent, '.claude', 'clerk', 'observations.jsonl'), JSON.stringify(rec) + '\n');
const sub = path.join(agent, 'repos', 'bankfeeds'); fs.mkdirSync(sub, { recursive: true });
const elsewhere = tmp('clerk-none-');

const cases = [];   // run in order, one at a time; a case may return a promise
function test(name, fn) { cases.push([name, fn]); }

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
  const home = tmp('clerk-home2-');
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
  const p = tmp('clerk-gz-');
  fs.mkdirSync(path.join(p, '.claude', 'clerk'), { recursive: true }); fs.mkdirSync(path.join(p, 'r'));
  fs.writeFileSync(path.join(p, '.claude', 'clerk', 'observations_archive_20261203.jsonl.gz'), require('zlib').gzipSync(JSON.stringify(rec) + '\n'));
  const r = run(path.join(p, 'r'), ['--scan', 'bankfeeds']);
  fs.rmSync(p, { recursive: true, force: true });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /1 hit\(s\)/);
  assert.ok(r.stdout.includes(path.join(p, '.claude', 'clerk')), 'the archive folder is the one searched: ' + r.stdout);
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
    try { fs.symlinkSync(path.join(home, '.claude', 'clerk'), link, 'junction'); } catch (e) { if (!noLinks(e)) throw e; return skip(e); }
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
    try { fs.symlinkSync(path.join(home, '.claude', 'clerk', 'observations.jsonl'), lf, 'file'); } catch (e) { if (!noLinks(e)) throw e; return skip(e); }
    const r = run(proj, ['--scan', 'bankfeeds'], { USERPROFILE: home, HOME: home });
    assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
test('a log link that cannot be read (a loop) stops recall with the path, never another log (skipped if links need rights)', () => {
  const p = path.join(sub, 'loop'), lf = path.join(p, '.claude', 'clerk', 'observations.jsonl');
  try {
    fs.mkdirSync(path.dirname(lf), { recursive: true });
    try { fs.symlinkSync('observations.jsonl', lf, 'file'); } catch (e) { if (!noLinks(e)) throw e; return skip(e); }
    const r = run(p, ['--scan', 'bankfeeds']);
    assert.strictEqual(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /cannot read/); assert.ok(r.stderr.includes(lf), 'names the link: ' + r.stderr);
  } finally { fs.rmSync(p, { recursive: true, force: true }); }
});
test('--index from a subfolder WITHOUT its own log never builds into the agent folder above', () => {
  const r = run(sub, ['--index']);
  assert.strictEqual(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /index not built: no clerk dir/);
  assert.ok(!fs.existsSync(path.join(agent, '.claude', 'clerk', 'recall.db')), 'recall.db appeared in the agent folder: ' + r.stdout + r.stderr);
});
test('a project log linked to a MOVED home install (the install is itself a link) is not a log (skipped if links need rights)', () => {
  const home = tmp('clerk-h4-'), real = tmp('clerk-moved-'), proj = path.join(home, 'work', 'p4');
  const lf = path.join(proj, '.claude', 'clerk', 'observations.jsonl');
  try {
    fs.writeFileSync(path.join(real, 'observations.jsonl'), JSON.stringify(rec) + '\n');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); fs.mkdirSync(path.dirname(lf), { recursive: true });
    try { fs.symlinkSync(real, path.join(home, '.claude', 'clerk'), 'junction'); fs.symlinkSync(path.join(real, 'observations.jsonl'), lf, 'file'); }
    catch (e) { if (!noLinks(e)) throw e; return skip(e); }
    const r = run(proj, ['--scan', 'bankfeeds'], { USERPROFILE: home, HOME: home });
    assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  } finally { try { fs.rmSync(path.join(home, '.claude', 'clerk')); } catch { /* not made */ } fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(real, { recursive: true, force: true }); }
});
test('a project log linked to a file under ~/logs/agent IS the agent\'s log (skipped if links need rights)', () => {
  const home = tmp('clerk-h5-'), proj = path.join(home, 'work', 'p5'), store = path.join(home, 'logs', 'agent');
  const lf = path.join(proj, '.claude', 'clerk', 'observations.jsonl');
  try {
    fs.mkdirSync(store, { recursive: true }); fs.writeFileSync(path.join(store, 'observations.jsonl'), JSON.stringify(rec) + '\n');
    fs.mkdirSync(path.join(proj, 'deep'), { recursive: true }); fs.mkdirSync(path.dirname(lf), { recursive: true });
    try { fs.symlinkSync(path.join(store, 'observations.jsonl'), lf, 'file'); } catch (e) { if (!noLinks(e)) throw e; return skip(e); }
    const r = run(path.join(proj, 'deep'), ['--scan', 'bankfeeds'], { USERPROFILE: home, HOME: home });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /1 hit\(s\)/);
    assert.ok(r.stdout.includes(path.join(proj, '.claude', 'clerk')), r.stdout);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
test('the scan reads the CHECKED files: a log replaced by a LINK to another log after the check is not read (skipped if links need rights)', () => {
  const recall = require(path.join(S, 'recall.js'));
  const p = tmp('clerk-swap-'), lf = path.join(p, '.claude', 'clerk', 'observations.jsonl'), other = path.join(tmp('clerk-homelog-'), 'observations.jsonl');
  fs.mkdirSync(path.dirname(lf), { recursive: true }); fs.mkdirSync(path.join(p, 'r'));
  fs.writeFileSync(lf, JSON.stringify({ ...rec, summary: 'nothing to find here' }) + '\n');
  fs.writeFileSync(other, JSON.stringify(rec) + '\n');   // the "home" log, with the words
  const found = recall.findClerkLogs(path.join(p, 'r'));
  assert.ok(found && found.files.length === 1 && found.files[0].path === fs.realpathSync.native(lf), 'checked: ' + (found && found.files.map((x) => x.path)));
  fs.rmSync(lf);
  try { fs.symlinkSync(other, lf, 'file'); } catch (e) { if (!noLinks(e)) throw e; return skip(e); }
  return recall.scan(found.dir, 'bankfeeds', 5, found.files).then((h) => {
    assert.strictEqual(h.changed, true, 'the swap is seen'); assert.strictEqual(h.read, 0); assert.strictEqual(h.length, 0);
  });
});
test('the full retry: the live log swapped for a link to the HOME log after the check, an archive still there -> exit-2 error, no partial hits (skipped if links need rights)', async () => {
  const recall = require(path.join(S, 'recall.js'));
  const home = tmp('clerk-h6-'), p = path.join(home, 'work', 'p6'), c = path.join(p, '.claude', 'clerk'), lf = path.join(c, 'observations.jsonl');
  const env0 = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  try {
    process.env.USERPROFILE = home; process.env.HOME = home;   // os.homedir() reads these on each call
    fs.mkdirSync(path.join(home, '.claude', 'clerk'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'clerk', 'observations.jsonl'), JSON.stringify(rec) + '\n');   // the install log has the words
    fs.mkdirSync(c, { recursive: true });
    fs.writeFileSync(lf, JSON.stringify({ ...rec, summary: 'the live log, nothing here' }) + '\n');
    fs.writeFileSync(path.join(c, 'observations_archive_20261203.jsonl.gz'), require('zlib').gzipSync(JSON.stringify(rec) + '\n'));   // a surviving archive WITH the words
    const found = recall.findClerkLogs(p);
    assert.ok(found && found.files.length === 2, 'checked: ' + (found && found.files.map((x) => x.name)));
    fs.rmSync(lf);
    try { fs.symlinkSync(path.join(home, '.claude', 'clerk', 'observations.jsonl'), lf, 'file'); } catch (e) { if (!noLinks(e)) throw e; return skip(e); }
    let err = null, hits = null;
    try { hits = await recall.scanChecked(found.dir, found.real, 'bankfeeds', 5, found.files, found.roots, found.rid); } catch (e) { err = e; }
    assert.ok(err && /changed while it was read/.test(err.message), 'expected the change error, got ' + (err ? err.message : 'hits ' + (hits && hits.length)));
  } finally {
    for (const k of Object.keys(env0)) { if (env0[k] === undefined) delete process.env[k]; else process.env[k] = env0[k]; }
    fs.rmSync(home, { recursive: true, force: true });
  }
});
test('the checked store itself swapped for a junction to another store after the check: change error, nothing from the other store (skipped if links need rights)', async () => {
  const recall = require(path.join(S, 'recall.js'));
  const p = tmp('clerk-st-'), c = path.join(p, '.claude', 'clerk'), other = tmp('clerk-stB-');
  try {
    fs.mkdirSync(c, { recursive: true }); fs.writeFileSync(path.join(c, 'observations.jsonl'), JSON.stringify({ ...rec, summary: 'store A, nothing here' }) + '\n');
    fs.writeFileSync(path.join(other, 'observations.jsonl'), JSON.stringify(rec) + '\n');   // store B has the words
    const found = recall.findClerkLogs(p);
    assert.ok(found && found.rid, 'checked with an identity');
    fs.rmSync(c, { recursive: true, force: true });
    try { fs.symlinkSync(other, c, 'junction'); } catch (e) { if (!noLinks(e)) throw e; return skip(e); }
    let err = null, hits = null;
    try { hits = await recall.scanChecked(found.dir, found.real, 'bankfeeds', 5, found.files, found.roots, found.rid); } catch (e) { err = e; }
    assert.ok(err && /changed while it was read/.test(err.message), 'expected the change error, got ' + (err ? err.message : 'hits ' + (hits && hits.length)));
  } finally { try { fs.rmSync(c); } catch { /* not a link */ } fs.rmSync(p, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true }); }
});
test('words that are all too common, in a folder with NO log: still "too common", not "no log"', () => {
  const r = run(elsewhere, ['--scan', 'the']);
  assert.strictEqual(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /too common/);
});
test('recall.db linked to another store\'s REAL index is not used: its hits never show (skipped without node:sqlite or link rights)', () => {
  try { require('node:sqlite'); } catch (e) { return skip({ code: 'no node:sqlite' }); }
  const p = tmp('clerk-idx-'), other = tmp('clerk-other-'), c = path.join(p, '.claude', 'clerk'), oc = path.join(other, '.claude', 'clerk');
  try {
    fs.mkdirSync(c, { recursive: true }); fs.writeFileSync(path.join(c, 'observations.jsonl'), JSON.stringify(rec) + '\n');
    fs.mkdirSync(oc, { recursive: true });
    fs.writeFileSync(path.join(oc, 'observations.jsonl'), JSON.stringify({ ...rec, summary: 'mcp spike-chat.post_to_chat: the zanzibar ledger closed' }) + '\n');
    const b = run(other, ['--index']); assert.strictEqual(b.status, 0, 'control index: ' + b.stdout + b.stderr);
    const ctl = run(other, ['zanzibar', 'ledger']); assert.match(ctl.stdout, /1 hit\(s\) via index/, 'control: the other index has the words');
    try { fs.symlinkSync(path.join(oc, 'recall.db'), path.join(c, 'recall.db'), 'file'); } catch (e) { if (!noLinks(e)) throw e; return skip(e); }
    const r = run(p, ['zanzibar', 'ledger']);
    assert.strictEqual(r.status, 1, r.stdout + r.stderr); assert.match(r.stdout, /0 hit\(s\) via scan/);
  } finally { fs.rmSync(p, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true }); }
});
test('words that are all too common: exit 2 and says so, never "no log"', () => {
  const r = run(agent, ['--scan', 'the']);
  assert.strictEqual(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /too common/);
});
test('--dir with no value: exit 2', () => {
  const r = run(agent, ['bankfeeds', '--dir']);
  assert.strictEqual(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /--dir needs a folder/);
});

(async () => {
  for (const [name, fn] of cases) {
    try { if ((await fn()) === 'skipped') { skipped++; console.log('  skip ' + name); } else { passed++; console.log('  ok   ' + name); } } catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
  }
  fs.rmSync(testHome, { recursive: true, force: true });
  console.log(`${passed} passed, ${failed} failed, ${skipped} skipped`);
  process.exit(failed ? 1 : 0);
})();
