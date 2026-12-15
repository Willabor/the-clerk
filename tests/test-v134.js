#!/usr/bin/env node
/**
 * The Clerk v1.3.4 — the recall hint puts first what the message NAMES, shows the agent's own plans, and drops a few
 * generic request words. Found on real use 2026-12-15: for "check their Mattermost" the 5 hints were all about other
 * machines (LM, NM) while the agent's own plan already listed GM1 and GM2 as done.
 * Runs the REAL hook (user-prompt.js) as a child process on throwaway projects. Every positive check has a negative
 * twin that shows the same project WITHOUT the trigger gives the old answer.
 */
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

const S = process.env.CLERK_SCRIPTS || path.join(__dirname, '..', 'scripts');
const HAS_SQLITE = (() => { try { require('node:sqlite'); return true; } catch { return false; } })();
let passed = 0, failed = 0, skipped = 0;
const queue = [];
const test = (name, fn, needsSqlite = true) => queue.push([name, fn, needsSqlite]);

const OLD = '2026-07-01T10:00:00.000Z';
const NO_SKILLS = path.join(os.tmpdir(), 'clerk134-no-skills');
function envFor(extra) {
  const e = { ...process.env, CLERK_SKILL_DIRS: NO_SKILLS, CLERK_RECALL_BUDGET_MS: '20000', ...extra };
  delete e.CLERK_OFF; delete e.CLERK_RECALL; return e;
}
const node = (args, opts = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60000, env: envFor(opts.env), input: opts.input });
const dirOf = (p) => path.join(p, '.claude', 'clerk');
const recallCli = (p, args) => node([path.join(S, 'recall.js'), '--dir', dirOf(p), ...args]);
const hook = (p, prompt) => node([path.join(S, 'user-prompt.js')],
  { input: JSON.stringify({ session_id: 'sNOW', cwd: p, prompt }), env: { CLAUDE_PROJECT_DIR: p } });
const ctx = (r) => { const j = JSON.parse(r.stdout); return (j.hookSpecificOutput || {}).additionalContext || ''; };
const rec = (o) => JSON.stringify({ session: 'sOLD', ts: OLD, ...o });
// Each post in its own session: query() keeps one hit per episode, and one shared session would be one episode.
let nSess = 0;
const post = (ts, text) => rec({ ts, session: 's' + (++nSess), type: 'observation', tool: 'mcp__spike-chat__post_to_chat',
  summary: 'mcp spike-chat.post_to_chat: ' + JSON.stringify({ to: 'W', text }) });
// A save as Spike Chat answers it (the response text names the plan and its new version). answer: null = a legacy
// record with no response, or any other text (an error).
const plan = (ts, o, answer) => rec({ ts, type: 'observation', tool: 'mcp__spike-chat__write_plan',
  summary: 'mcp spike-chat.write_plan: ' + JSON.stringify(o),
  ...(answer === null ? {} : { response: JSON.stringify([{ type: 'text', text: answer || `updated "${o.plan}" as version 2 (9 bytes, sha256 0123456789ab…). Next write on this plan must use base_version 2.` }]) }) });

function project(lines) {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), 'clerk134-'));
  fs.mkdirSync(dirOf(p), { recursive: true });
  fs.writeFileSync(path.join(dirOf(p), 'observations.jsonl'), lines.join('\n') + '\n');
  let r;
  for (let i = 0; i < 100; i++) {                         // a hook may hold the build lock: wait, bounded
    r = recallCli(p, ['--index']); assert.strictEqual(r.status, 0, r.stderr);
    if (!/locked/.test(r.stdout + r.stderr)) return p;
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},100)']);
  }
  assert.fail('the build never ran');
}

/** Two newer Mattermost fixes on other machines, one older on gm1 (the 2026-12-15 shape). */
const machines = () => project([
  post('2026-12-12T17:00:00.000Z', 'Mattermost on GM1 is fixed now'),   // fewer of the question\'s words: ranked last before v1.3.4
  post('2026-12-13T21:00:00.000Z', 'Mattermost fixed on HM1 and HM2: hardware acceleration off, delayed start task'),
  post('2026-12-13T22:40:00.000Z', 'Mattermost fixed on LM1 and LM2: hardware acceleration off, delayed start task'),
  post('2026-12-13T21:30:00.000Z', 'Mattermost fixed on NM1 and NM2: hardware acceleration off, delayed start task'),
  post('2026-12-13T22:00:00.000Z', 'Mattermost fixed on the warehouse PC: hardware acceleration off, delayed start task'),
  post('2026-12-13T22:10:00.000Z', 'Mattermost fixed on the office PC: hardware acceleration off, delayed start task'),
]);
const pastLines = (out) => out.split('\nYour past work on this:\n')[1] || '';

test('names: machines, hosts and plan slugs are names; topics, versions and hashes are not', () => {
  const { names } = require(path.join(S, 'recall.js'));
  assert.deepStrictEqual(names('check GM1, nex-mm2 and store-computers-cleanup').sort(), ['gm1', 'nex-mm2', 'store-computers-cleanup']);
  assert.deepStrictEqual(names('Mattermost hardware acceleration fix'), []);
  assert.deepStrictEqual(names('clerk v13 and v1.3.4 at de296cfa2de77a1af58cdef5fcf7285b177ca0c3'), []);
}, false);

test('a named machine comes first even when other machines have newer work', () => {
  const p = machines();
  const first = pastLines(ctx(hook(p, 'GM1 Mattermost hardware acceleration delayed start, is it done?'))).split('\n')[0];
  assert.match(first, /Mattermost on GM1 is fixed/, first);
});
test('negative twin: the NAME decides - the same question naming LM1 or NM2 puts that machine first, not GM1', () => {
  const p = machines();
  for (const [m, re] of [['LM1', /LM1 and LM2/], ['NM2', /NM1 and NM2/], ['HM1', /HM1 and HM2/]]) {
    const first = pastLines(ctx(hook(p, `${m} Mattermost hardware acceleration delayed start, is it done?`))).split('\n')[0];
    assert.match(first, re, `${m}: ${first}`);
  }
});
test('a named machine past the old 12-hit pool is still found and put first', () => {
  const lines = [post('2026-08-01T10:00:00.000Z', 'Mattermost on GM1 fixed long ago')];
  for (let i = 0; i < 30; i++) lines.push(post(`2026-12-1${i % 9}T10:${String(10 + i).padStart(2, '0')}:00.000Z`, `Mattermost hardware acceleration delayed start note ${i} on the till`));
  const p = project(lines);
  const first = pastLines(ctx(hook(p, 'GM1 Mattermost hardware acceleration delayed start?'))).split('\n')[0];
  assert.match(first, /GM1 fixed long ago/, first);
});

test('the agent\'s own plan on the subject is shown first, with its room and last write', () => {
  const recent = new Date(Date.now() - 3600 * 1000).toISOString();   // written an hour ago: still shown
  const p = project([
    plan('2026-12-12T16:00:00.000Z', { project: 'dm', channel: 'chat__w', plan: 'store-computers-cleanup', note: 'GM1 Mattermost fix done' }),
    plan(recent, { project: 'dm', channel: 'chat__w', plan: 'store-computers-cleanup', note: 'HM NM LM Mattermost fix done' }),
    plan('2026-12-12T16:00:00.000Z', { project: 'dm', channel: 'chat__w', plan: 'printer-labels', note: 'zebra offset' }),
    post('2026-12-12T17:00:00.000Z', 'Mattermost fixed on GM1: hardware acceleration off'),
  ]);
  const out = ctx(hook(p, 'can you check their Mattermost fix'));
  const plans = out.split('Your plans on this (read before you act):\n')[1] || '';
  assert.match(plans.split('\n')[0], /^- plan "store-computers-cleanup" in dm\/chat__w \(last written \d{4}-\d\d-\d\d\)$/, out);
  assert.match(plans.split('\n')[0], new RegExp(recent.slice(0, 10)), 'the newest write is the date shown');
  assert.doesNotMatch(out, /printer-labels/, 'a plan on another subject is not shown');
  assert.ok(out.indexOf('Your plans on this') < out.indexOf('Your past work on this'), 'plans come before past work');
});
test('negative twin: no plan matches -> no plans section, and a plan alone still makes a hint', () => {
  const p = project([plan('2026-12-12T16:00:00.000Z', { project: 'dm', channel: 'c', plan: 'store-computers-cleanup', note: 'Mattermost fix' })]);
  assert.doesNotMatch(ctx(hook(p, 'zebra printer label offset')), /Your plans on this/);
  const only = ctx(hook(p, 'store-computers-cleanup status'));
  assert.match(only, /plan "store-computers-cleanup"/, 'one NAME of the message is enough for a plan');
  const none = hook(p, 'kangaroo trampoline');
  assert.deepStrictEqual(JSON.parse(none.stdout), { continue: true, suppressOutput: true });
});

test('generic request words alone are not a match ("check ... if needed ... ones ... couple")', () => {
  const p = project([post('2026-12-12T17:00:00.000Z', 'Rental bridge review: check the ones needed, a couple of fixes')]);
  const r = hook(p, 'The ones that are open, check them if needed, a couple');
  assert.deepStrictEqual(JSON.parse(r.stdout), { continue: true, suppressOutput: true }, r.stdout);
  assert.match(ctx(hook(p, 'rental bridge review')), /Rental bridge review/, 'its real words still find it');
});

test('refresh: an index of the older schema is not read, and the next build makes the plans appear', () => {
  const p = project([plan('2026-12-12T16:00:00.000Z', { project: 'dm', to: 'Alice', plan: 'store-computers-cleanup', body: 'GM1 Mattermost fix' })]);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(dirOf(p), 'recall.db'));
  const cur = db.prepare('PRAGMA user_version').get().user_version;
  db.exec('PRAGMA user_version = 3'); db.close();
  assert.ok(cur >= 4, 'the index is schema 4 or later: ' + cur);
  const { plansFor } = require(path.join(S, 'recall.js'));
  assert.deepStrictEqual(plansFor(dirOf(p), 'GM1 Mattermost'), [], 'an old-schema index is never read');
  assert.strictEqual(recallCli(p, ['--index']).status, 0);
  const got = plansFor(dirOf(p), 'GM1 Mattermost');
  assert.strictEqual(got.length, 1); assert.strictEqual(got[0].to, 'Alice');
  assert.match(ctx(hook(p, 'GM1 Mattermost')), /- plan "store-computers-cleanup" in dm with Alice \(last written 2026-12-12\)/);
});
test('a save with no answer (legacy record) or an error answer is never a plan; the shown hit hides the header', () => {
  const p = project([
    plan('2026-12-12T16:00:00.000Z', { project: 'ops', channel: 'a', plan: 'gm1-legacy', body: 'GM1 Mattermost' }, null),
    plan('2026-12-12T16:01:00.000Z', { project: 'ops', channel: 'b', plan: 'gm1-error', body: 'GM1 Mattermost' }, 'error: CONFLICT: current version is 7'),
  ]);
  const out = ctx(hook(p, 'GM1 Mattermost'));
  assert.doesNotMatch(out, /Your plans on this/, out);
  assert.match(out, /Your past work on this/, 'the records are still past work');
  assert.doesNotMatch(out, /PLANWRITE/, 'the index header is never shown');
});

// An index left by an older version: the same records, but the text without the plan header, and schema 3.
function oldIndex(p) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(dirOf(p), 'recall.db'));
  for (const r of db.prepare('SELECT rowid, text FROM hits').all()) {
    db.prepare('UPDATE hits SET text = ? WHERE rowid = ?').run(r.text.replace(/^PLANWRITE(?:OK|FAILED) \{[^\n]*\}\n/, ''), r.rowid);
  }
  db.exec('PRAGMA user_version = 3'); db.close();
}
const INJECT = path.join(__dirname, 'fixtures', 'inject-index-fail.js');
const injected = (p, mode) => node(['--require', INJECT, path.join(S, 'recall.js'), '--dir', dirOf(p), '--index'], { env: { CLERK_INJECT: mode } });
const userVersion = (p) => { const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(path.join(dirOf(p), 'recall.db')); try { return db.prepare('PRAGMA user_version').get().user_version; } finally { db.close(); } };
const twoPlans = () => project([
  plan('2026-12-12T16:00:00.000Z', { project: 'ops', channel: 'a', plan: 'gm1-cleanup', body: 'GM1 Mattermost' }),
  plan('2026-12-12T16:01:00.000Z', { project: 'ops', channel: 'b', plan: 'gm1-backup', body: 'GM1 Mattermost' }),
]);
test('upgrade: the old index file cannot be removed (EBUSY) -> it is emptied first, and both plans appear', () => {
  const p = twoPlans(); oldIndex(p);
  const { plansFor } = require(path.join(S, 'recall.js'));
  assert.deepStrictEqual(plansFor(dirOf(p), 'GM1 Mattermost'), [], 'the old index is not read');
  const r = injected(p, 'busy');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(dirOf(p), 'recall.db')), 'the injection held: the file was not removed');
  assert.ok(userVersion(p) >= 4);
  assert.strictEqual(plansFor(dirOf(p), 'GM1 Mattermost').length, 2, 'both plans, after the upgrade itself');
  assert.strictEqual(recallCli(p, ['--index']).status, 0);
  assert.strictEqual(plansFor(dirOf(p), 'GM1 Mattermost').length, 2, 'and after the next normal build');
});
test('upgrade: removal AND emptying fail -> the build fails and the index stays the old schema (never marked new)', () => {
  const p = twoPlans(); oldIndex(p);
  const r = injected(p, 'busy+drop');
  assert.notStrictEqual(r.status, 0, 'the build reports the failure');
  assert.strictEqual(userVersion(p), 3, 'still schema 3: readers keep refusing it');
  const { plansFor } = require(path.join(S, 'recall.js'));
  assert.deepStrictEqual(plansFor(dirOf(p), 'GM1 Mattermost'), []);
  assert.strictEqual(recallCli(p, ['--index']).status, 0, 'the next build (no injection) succeeds');
  assert.strictEqual(plansFor(dirOf(p), 'GM1 Mattermost').length, 2);
});

test('stored text: a JSON escape is not glued to the next name; a cut never makes a shorter name', () => {
  const D = require(path.join(S, 'recall-doc.js'));
  assert.strictEqual(D.spaceEscapes('a\\nGM1 \\tLM2 \\u00e9x'), 'a\\n GM1 \\t LM2 \\u00e9 x');
  assert.strictEqual(D.spaceEscapes('C:\\\\new \\"q\\"'), 'C:\\\\new \\"q\\"', 'an escaped backslash and quotes are left alone');
  assert.strictEqual(D.cutWhole('xx GM10 yy', 6), 'xx ', 'GM10 cut to GM1 is dropped');
  assert.strictEqual(D.cutWhole('xx GM1 yy', 6), 'xx GM1', 'a whole name at the cut stays');
  assert.strictEqual(D.cutWhole('xx GM1-b y', 6), 'xx ', 'a name joined to more by a hyphen is dropped');
}, false);
test('plain text stays literal; only a JSON value gets escape spacing', () => {
  const D = require(path.join(S, 'recall-doc.js'));
  const win = 'C:\\nex-mm2\\tools\\run.js';
  const read = D.docOf({ type: 'observation', tool: 'Read', summary: 'read: ' + win, response: JSON.stringify({ stdout: 'ready\nGM1' }) }).text;
  assert.ok(read.startsWith('read: ' + win + ' | '), 'the Read path is unchanged: ' + read);
  assert.ok(read.includes('ready\\n GM1'), 'the object response is spaced: ' + read);
  const post = D.docOf({ type: 'observation', tool: 'mcp__spike-chat__post_to_chat', summary: 'mcp spike-chat.post_to_chat: ' + JSON.stringify({ text: 'a\nGM1' }), response: win }).text;
  assert.ok(post.includes('a\\n GM1') && post.endsWith(' | ' + win), 'JSON arguments spaced, plain response literal: ' + post);
  const w = D.docOf({ type: 'observation', tool: 'mcp__spike-chat__write_plan', summary: 'mcp spike-chat.write_plan: ' + JSON.stringify({ project: 'ops', channel: 'b', to: 'Printer', plan: 'p', body: 'x' }), response: '' }).text;
  assert.ok(!/Printer/.test(w), 'a channel write drops its ignored to: ' + w);
  const big = '[INFO] Reading ' + win + ' ' + 'x'.repeat(600 * 1024) + ' [DONE]}';
  assert.ok(D.docOf({ type: 'observation', tool: 'Bash', summary: 'cmd: run', response: big }).text.includes(win), 'a large plain response that only LOOKS like JSON stays literal');
  assert.ok(D.isJsonValue(JSON.stringify({ out: 'y'.repeat(600 * 1024) })), 'a large real object is JSON');
}, false);
test('plan identity is Spike Chat\'s: canonical slug, `to` ignored with a channel, a too-long name never shown', () => {
  const p = project([
    plan('2026-12-12T16:00:00.000Z', { project: 'Ops', channel: 'Dispatch', to: 'Bob', plan: 'Desktop-Setup', body: 'GM1 Mattermost' },
      'updated "desktop-setup" as version 2 (9 bytes, sha256 0123456789ab…).'),
    plan('2026-12-12T16:01:00.000Z', { project: 'ops', channel: 'b', plan: 'x'.repeat(201), body: 'GM1 Mattermost' },
      `updated "${'x'.repeat(201)}" as version 2 (9 bytes).`),
  ]);
  const out = ctx(hook(p, 'GM1 Mattermost'));
  assert.match(out, /- plan "desktop-setup" in ops\/dispatch \(last written 2026-12-12\)/, out);
  const plans = (out.split('Your plans on this (read before you act):\n')[1] || '').split('\n').filter((l) => l.startsWith('- plan '));
  assert.strictEqual(plans.length, 1, out);
  assert.doesNotMatch(plans[0], /Bob|xxxxx/, 'no ignored recipient, no shortened name');
});

(async () => {
  for (const [name, fn, needs] of queue) {
    if (needs && !HAS_SQLITE) { skipped++; console.log(`  SKIP ${name} (node:sqlite not in Node ${process.version})`); continue; }
    try { await fn(); passed++; console.log(`  ok   ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}\n       ${String(e && e.message || e).split('\n').join('\n       ')}`); }
  }
  console.log(`\nv1.3.4 hint: ${passed} passed, ${failed} failed, ${skipped} skipped`);
  process.exit(failed ? 1 : 0);
})();
