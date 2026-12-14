#!/usr/bin/env node
/**
 * The Clerk v1.3 — recall. Runs the REAL scripts as child processes (the way Claude Code runs the hooks) against
 * throwaway project folders. Every positive check has a negative twin: a search that "finds" must also be shown
 * to stay silent when the words do not match, or a hook that always prints something would pass.
 * Tests that need node:sqlite are skipped (and said so) on Node < 22.5; the no-sqlite behaviour is tested on
 * every Node through CLERK_TEST_NO_SQLITE=1.
 */
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const assert = require('assert');

const S = process.env.CLERK_SCRIPTS || path.join(__dirname, '..', 'scripts');
const HAS_SQLITE = (() => { try { require('node:sqlite'); return true; } catch { return false; } })();
let passed = 0, failed = 0, skipped = 0;
const queue = [];
const test = (name, fn, needsSqlite = true) => queue.push([name, fn, needsSqlite]);

const OLD = '2026-07-01T10:00:00.000Z';
function tmpProject() { return fs.mkdtempSync(path.join(os.tmpdir(), 'clerk13-')); }
const dirOf = (p) => path.join(p, '.claude', 'clerk');
// Every run sees ONLY a throwaway skill folder unless a test gives its own (never the real ~/.claude/skills).
const NO_SKILLS = path.join(os.tmpdir(), 'clerk13-no-skills');
function envFor(extra) { const e = { CLERK_SKILL_DIRS: NO_SKILLS, ...process.env, ...extra }; if (!(extra && extra.CLERK_SKILL_DIRS)) e.CLERK_SKILL_DIRS = NO_SKILLS; delete e.CLERK_OFF; delete e.CLERK_RECALL; return e; }
function node(args, opts = {}) {
  return spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60000, env: envFor(opts.env), input: opts.input });
}
const recallCli = (p, args, env) => node([path.join(S, 'recall.js'), '--dir', dirOf(p), ...args], { env });
const hook = (p, prompt, env) => node([path.join(S, 'user-prompt.js')],
  { input: JSON.stringify({ session_id: 'sNOW', cwd: p, prompt }), env: { CLAUDE_PROJECT_DIR: p, ...env } });
const rec = (o) => JSON.stringify({ ts: OLD, session: 'sOLD', ...o });

/** A project with one gz archive and a live log, all records old enough to be recalled. */
function seeded() {
  const p = tmpProject(); const d = dirOf(p); fs.mkdirSync(d, { recursive: true });
  const archive = [
    rec({ type: 'observation', tool: 'Bash', summary: 'cmd: ssh gm2 type hosts', response: 'GM2 hosts file pins GM1 to 192.168.1.30 quickbooks server' }),
    rec({ type: 'observation', tool: 'Write', summary: 'write: C:\\p\\.claude\\skills\\alpha-skill\\SKILL.md', response_preview: '{"type":"create"}' }),
    rec({ type: 'user_prompt', message: 'please fix the zebra printer label offset' }),
    rec({ type: 'user_prompt', message: '<task-notification>zebra printer label offset noise</task-notification>' }),
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(d, 'observations_archive_20260701.jsonl.gz'), zlib.gzipSync(archive));
  fs.writeFileSync(path.join(d, 'observations.jsonl'), [
    rec({ type: 'observation', tool: 'mcp__spike-chat__post_to_chat', summary: 'mcp spike-chat.post_to_chat: {"to":"W","text":"Vaultwarden backup runs nightly on nas507"}' }),
    rec({ type: 'observation', tool: 'Write', summary: 'write: C:\\p\\.claude\\skills\\beta-skill\\SKILL.md', response: '{"type":"create"}', ts: '2026-07-02T00:00:00.000Z' }),
    rec({ type: 'observation', tool: 'Edit', summary: 'edit: C:\\p\\.claude\\skills\\alpha-skill\\SKILL.md', ts: '2026-07-03T00:00:00.000Z' }),
  ].join('\n') + '\n');
  return p;
}
// A hook started on a project without a finished build starts a background build (recall.stamp is missing), so the
// test's own build can meet its lock. Wait for that lock to go, then build: the test must not race the hook.
const build = (p, env) => {
  let r;
  for (let i = 0; i < 100; i++) {                        // bounded: 100 tries, 100 ms apart
    r = recallCli(p, ['--index'], env); assert.strictEqual(r.status, 0, r.stderr);
    if (!/locked/.test(r.stdout + r.stderr)) return r;   // this build ran to the end
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},100)']);
  }
  assert.fail('the build never ran: the index stayed locked');
};

test('index + search: a planted archive record is found by its words', () => {
  const p = seeded(); build(p);
  const r = recallCli(p, ['gm2', 'hosts', 'quickbooks']);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /192\.168\.1\.30/);
});
test('negative: words that are in no record give exit 1 and no hits', () => {
  const p = seeded(); build(p);
  const r = recallCli(p, ['kangaroo', 'trampoline']);
  assert.strictEqual(r.status, 1); assert.match(r.stdout, /^0 hit/m);
});
test('one shared common word is not a hit (needs two key words)', () => {
  const p = seeded(); build(p);
  const r = recallCli(p, ['hosts', 'kangaroo']);
  assert.strictEqual(r.status, 1, r.stdout);
});
test('task notifications are not indexed (no words of their own)', () => {
  const p = seeded(); build(p);
  const r = recallCli(p, ['zebra', 'printer', 'label', 'offset', '--json']);
  const hits = r.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.strictEqual(hits.length, 1, r.stdout);
  assert.match(hits[0].text, /^USER: please fix/);
});
test('a message shows its own text, not the JSON call', () => {
  const p = seeded(); build(p);
  const r = recallCli(p, ['vaultwarden', 'nas507']);
  assert.match(r.stdout, /post_to_chat: Vaultwarden backup runs nightly on nas507/);
  assert.doesNotMatch(r.stdout, /"to":"W"/);
});
test('incremental: an appended record is found; a half-written line waits; no duplicates', () => {
  const p = seeded(); build(p);
  const live = path.join(dirOf(p), 'observations.jsonl');
  fs.appendFileSync(live, rec({ type: 'user_prompt', message: 'orbstack memory cap raised' }) + '\n' + '{"type":"user_prompt","ts":"' + OLD + '","message":"pelican harbour');
  build(p);
  assert.strictEqual(recallCli(p, ['orbstack', 'memory']).status, 0);
  assert.strictEqual(recallCli(p, ['pelican', 'harbour']).status, 1, 'half line was indexed');
  fs.appendFileSync(live, ' crossing"}\n');
  build(p); build(p);
  const r = recallCli(p, ['pelican', 'harbour', '--json']);
  assert.strictEqual(r.stdout.trim().split('\n').length, 1, 'expected exactly one hit: ' + r.stdout);
});
test('rotation: the live file shrinks into an archive -> each record once', () => {
  const p = seeded(); build(p);
  const d = dirOf(p); const live = path.join(d, 'observations.jsonl');
  fs.writeFileSync(path.join(d, 'observations_archive_20260702.jsonl.gz'), zlib.gzipSync(fs.readFileSync(live)));
  fs.writeFileSync(live, '');
  build(p);
  const r = recallCli(p, ['vaultwarden', 'nas507', '--json']);
  assert.strictEqual(r.stdout.trim().split('\n').filter(Boolean).length, 1, r.stdout);
});
test('old unredacted secrets are redacted on the way out', () => {
  const p = seeded(); build(p);
  const secret = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  // Written straight into the index's source as an OLD unredacted record (pre-1.1 logs look like this).
  fs.appendFileSync(path.join(dirOf(p), 'observations.jsonl'), rec({ type: 'observation', tool: 'Bash', summary: `cmd: git push https://${secret}@github.com/x/y deploykey` }) + '\n');
  build(p);
  const r = recallCli(p, ['deploykey', 'github', 'push']);
  assert.strictEqual(r.status, 0, r.stdout);
  assert.ok(!r.stdout.includes(secret), 'secret value printed');
  assert.match(r.stdout, /REDACTED/);
});
// Read the index itself: the CLI merges look-alike hits, so duplicates and stored secrets are invisible from it.
function indexRows(p, sql, ...args) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(dirOf(p), 'recall.db'));
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}
test('the index file itself holds no secret value (redacted before it is stored)', () => {
  const p = seeded();
  const secret = 'ghp_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2';
  fs.appendFileSync(path.join(dirOf(p), 'observations.jsonl'), rec({ type: 'observation', tool: 'Bash', summary: `cmd: export T=${secret} storedcheck` }) + '\n');
  build(p);
  assert.strictEqual(indexRows(p, "SELECT text FROM hits WHERE text LIKE '%storedcheck%'").length, 1);
  assert.strictEqual(indexRows(p, 'SELECT text FROM hits WHERE text LIKE ?', `%${secret}%`).length, 0, 'secret stored in recall.db');
});
test('a secret already inside an index (built by an older version) is still redacted on output', () => {
  const p = seeded(); build(p);
  const secret = 'ghp_' + 'M1n2B3v4C5x6Z7a8S9d0F1g2H3j4K5l6Q7w8';
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(dirOf(p), 'recall.db'));
  db.prepare('INSERT INTO hits (text, ts, session, tool, src) VALUES (?, ?, ?, ?, ?)').run(`legacyrow pushed with ${secret} upstream`, OLD, 's', 'Bash', 'x');
  db.close();
  const r = recallCli(p, ['legacyrow', 'upstream']);
  assert.strictEqual(r.status, 0, r.stdout); assert.ok(!r.stdout.includes(secret), 'secret printed');
});
test('rotation leaves exactly one copy of each record IN THE INDEX', () => {
  const p = seeded(); build(p);
  const d = dirOf(p); const live = path.join(d, 'observations.jsonl');
  fs.writeFileSync(path.join(d, 'observations_archive_20260702.jsonl.gz'), zlib.gzipSync(fs.readFileSync(live)));
  fs.writeFileSync(live, '');
  build(p);
  assert.strictEqual(indexRows(p, "SELECT 1 FROM hits WHERE text LIKE '%Vaultwarden backup%'").length, 1);
});
test('a lone half-written line is not indexed until it is complete', () => {
  const p = seeded(); build(p);
  const live = path.join(dirOf(p), 'observations.jsonl');
  fs.appendFileSync(live, '{"type":"user_prompt","ts":"' + OLD + '","message":"heron estuary');
  build(p);
  assert.strictEqual(indexRows(p, "SELECT 1 FROM hits WHERE text LIKE '%heron%'").length, 0, 'partial line indexed');
  fs.appendFileSync(live, ' survey"}\n');
  build(p);
  assert.strictEqual(indexRows(p, "SELECT 1 FROM hits WHERE text LIKE '%heron estuary survey%'").length, 1);
});
test('an unchanged archive is not indexed again (rows keep their ids)', () => {
  const p = seeded(); build(p);
  const q = "SELECT min(rowid) AS m FROM hits WHERE src = 'observations_archive_20260701.jsonl.gz'";
  const before = indexRows(p, q)[0].m;
  build(p);
  assert.strictEqual(indexRows(p, q)[0].m, before);
});
test('hook: a matching message gets [CLERK RECALL] context with the hit', () => {
  const p = seeded(); build(p);
  const r = hook(p, 'GM2 cannot reach quickbooks, check the hosts file');
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.continue, true);
  assert.match(out.hookSpecificOutput.additionalContext, /\[CLERK RECALL\][\s\S]*192\.168\.1\.30/);
});
test('hook: a message with no match stays silent (and the prompt is still logged)', () => {
  const p = seeded(); build(p);
  const r = hook(p, 'kangaroo trampoline marathon');
  assert.deepStrictEqual(JSON.parse(r.stdout), { continue: true, suppressOutput: true });
  assert.match(fs.readFileSync(path.join(dirOf(p), 'observations.jsonl'), 'utf8'), /kangaroo trampoline marathon/);
});
test('hook: work from the last 3 hours is not recalled (still in context)', () => {
  const p = seeded();
  fs.appendFileSync(path.join(dirOf(p), 'observations.jsonl'),
    JSON.stringify({ type: 'user_prompt', ts: new Date().toISOString(), session: 'x', message: 'walrus inventory recount' }) + '\n');
  build(p);
  assert.strictEqual(recallCli(p, ['walrus', 'inventory']).status, 0, 'CLI must still see it');
  const r = hook(p, 'walrus inventory');
  assert.deepStrictEqual(JSON.parse(r.stdout), { continue: true, suppressOutput: true });
});
test('hook: a doorbell wake (task notification) is searched by its output file', () => {
  const p = seeded(); build(p);
  const wake = path.join(p, 'wake.output');
  fs.writeFileSync(wake, '"wake":"(DM) W: is the vaultwarden backup on nas507 working?"\n');
  const msg = `<task-notification>\n<task-id>b1</task-id>\n<output-file>${wake}</output-file>\n<status>completed</status>\n</task-notification>`;
  const out = JSON.parse(hook(p, msg).stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /Vaultwarden backup runs nightly/);
});
test('hook: a finished background task that is NOT a wake gives no recall (own work, not a message)', () => {
  const p = seeded(); build(p);
  const out = path.join(p, 'build.output');
  fs.writeFileSync(out, 'index ok: vaultwarden backup nas507 records added\n[exited with code 0]\n');
  const msg = `<task-notification>\n<task-id>b2</task-id>\n<output-file>${out}</output-file>\n<status>completed</status>\n<summary>vaultwarden nas507 backup</summary>\n</task-notification>`;
  assert.deepStrictEqual(JSON.parse(hook(p, msg).stdout), { continue: true, suppressOutput: true });
});
test('hook: a corrupt index never blocks (valid JSON, continue:true)', () => {
  const p = seeded();
  fs.writeFileSync(path.join(dirOf(p), 'recall.db'), 'this is not a database');
  const r = hook(p, 'GM2 quickbooks hosts');
  assert.strictEqual(JSON.parse(r.stdout).continue, true);
});
test('no node:sqlite: hook silent, CLI falls back to a scan and still finds', () => {
  const p = seeded();
  const env = { CLERK_TEST_NO_SQLITE: '1' };
  assert.deepStrictEqual(JSON.parse(hook(p, 'GM2 quickbooks hosts', env).stdout), { continue: true, suppressOutput: true });
  const r = recallCli(p, ['gm2', 'hosts', 'quickbooks'], env);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /via scan/);
  assert.ok(!fs.existsSync(path.join(dirOf(p), 'recall.db')), 'no index may be created without sqlite');
}, false);
test('--skills: creates in time order, edits counted, archive + live', () => {
  const p = seeded();
  const r = recallCli(p, ['--skills', '--json']);
  const rows = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(rows.map((e) => e.name), ['alpha-skill', 'beta-skill']);
  assert.strictEqual(rows[0].changes, 2); assert.ok(rows[0].created && rows[1].created);
  assert.ok(rows.every((e) => !e.onDisk), 'no skill folder given, so both are deleted-from-disk');
}, false);
/** A skill folder with one skill the log never saw (made before the Clerk) and alpha-skill (also in the log). */
function skillDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'clerk13-skills-'));
  const mk = (name, desc, body) => { fs.mkdirSync(path.join(d, name)); fs.writeFileSync(path.join(d, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\n${body}\n`); };
  mk('label-printing', 'Print Zebra shipping labels from the warehouse PC', 'Use the ZPL template; calibrate the gap sensor first.');
  mk('alpha-skill', 'Alpha procedure', 'alpha body');
  return d;
}
test('skills on disk that the log never saw are listed (before the log) and merged with log history', () => {
  const p = seeded(); const d = skillDir();
  const rows = recallCli(p, ['--skills', '--json'], { CLERK_SKILL_DIRS: d }).stdout.trim().split('\n').map((l) => JSON.parse(l));
  const by = Object.fromEntries(rows.map((e) => [e.name, e]));
  assert.ok(by['label-printing'].onDisk && !by['label-printing'].inLog);
  assert.strictEqual(by['label-printing'].description, 'Print Zebra shipping labels from the warehouse PC');
  assert.ok(by['alpha-skill'].onDisk && by['alpha-skill'].inLog && by['alpha-skill'].created);
  assert.ok(!by['beta-skill'].onDisk, 'beta is only in the log: deleted');
  assert.strictEqual(rows[0].name, 'label-printing', 'never-logged skills come first');
}, false);
test('skill text is searchable and the hook names the skill, even when the file is brand new', () => {
  const p = seeded(); const d = skillDir(); const env = { CLERK_SKILL_DIRS: d };
  build(p, env);
  const r = recallCli(p, ['zebra', 'labels', 'warehouse'], env);
  assert.match(r.stdout, /skill label-printing: Print Zebra shipping labels/);
  const out = JSON.parse(hook(p, 'the zebra labels at the warehouse print with a gap', env).stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /Skills you have for this:\n- skill label-printing/);
});
test('a changed skill file is re-indexed; a removed one leaves the index', () => {
  const p = seeded(); const d = skillDir(); const env = { CLERK_SKILL_DIRS: d };
  build(p, env);
  const f = path.join(d, 'label-printing', 'SKILL.md');
  fs.writeFileSync(f, '---\nname: label-printing\ndescription: Print labels\n---\nnow mentions the flamingo spooler\n');
  const later = new Date(Date.now() + 5000); fs.utimesSync(f, later, later);
  build(p, env);
  assert.strictEqual(recallCli(p, ['flamingo', 'spooler'], env).status, 0, 'edit not re-indexed');
  assert.strictEqual(indexRows(p, "SELECT 1 FROM hits WHERE tool = 'SKILL' AND text LIKE '%label-printing%'").length, 1, 'old copy kept');
  fs.rmSync(path.join(d, 'label-printing'), { recursive: true });
  build(p, env);
  assert.strictEqual(indexRows(p, "SELECT 1 FROM hits WHERE text LIKE '%flamingo%'").length, 0, 'removed skill still indexed');
});
/** One project whose log has two turns: a request, the work, and the message that closed each turn. */
function episodic() {
  const p = tmpProject(); const d = dirOf(p); fs.mkdirSync(d, { recursive: true });
  const at = (m) => '2026-07-01T10:' + String(m).padStart(2, '0') + ':00.000Z';
  fs.writeFileSync(path.join(d, 'observations.jsonl'), [
    rec({ ts: at(0), type: 'user_prompt', message: 'why does the badger printer jam' }),
    rec({ ts: at(1), type: 'observation', tool: 'Bash', summary: 'cmd: badger printer status', response: 'paper jam sensor dirty' }),
    rec({ ts: at(2), type: 'observation', tool: 'Bash', summary: 'cmd: badger printer clean sensor', response: 'ok' }),
    rec({ ts: at(3), type: 'observation', tool: 'mcp__spike-chat__post_to_chat', summary: 'mcp spike-chat.post_to_chat: {"to":"W","text":"Fixed: cleaned the jam sensor, prints again"}' }),
    rec({ ts: at(4), type: 'user_prompt', message: '<task-notification>wake</task-notification>' }),
    rec({ ts: at(5), type: 'observation', tool: 'Bash', summary: 'cmd: badger printer reorder toner', response: 'ordered' }),
  ].join('\n') + '\n');
  return p;
}
test('episodes: a hit carries what was asked and what the agent finally said', () => {
  const p = episodic(); build(p);
  const hits = recallCli(p, ['badger', 'printer', 'sensor', '--json']).stdout.trim().split('\n').map((l) => JSON.parse(l));
  // Episode 1 has four matching records (prompt, two commands, the message); it must give ONE hit. Episode 2 (toner) is another.
  const eps = hits.map((h) => h.ep);
  assert.strictEqual(new Set(eps).size, eps.length, 'two hits from one episode: ' + eps.join(','));
  const first = hits.find((h) => h.ask);
  assert.ok(first, 'no hit carries the request');
  assert.strictEqual(first.ask, 'why does the badger printer jam');
  assert.strictEqual(first.told, 'Fixed: cleaned the jam sensor, prints again');
  const txt = recallCli(p, ['badger', 'printer', 'sensor']).stdout;
  assert.match(txt, /asked: "why does the badger printer jam" -> outcome told: "Fixed: cleaned the jam sensor/);
});
test('episodes: a wake starts a new episode (no outcome borrowed from the turn before)', () => {
  const p = episodic(); build(p);
  const hits = recallCli(p, ['badger', 'printer', 'toner', '--json']).stdout.trim().split('\n').map((l) => JSON.parse(l));
  const toner = hits.find((h) => /toner/.test(h.text));
  assert.ok(toner, 'toner hit missing');
  assert.strictEqual(toner.told, ''); assert.strictEqual(toner.ask, '');
});
test('episodes: rotation drops the live file\'s episodes with its rows (no stale story)', () => {
  const p = episodic(); build(p);
  const live = path.join(dirOf(p), 'observations.jsonl');
  fs.writeFileSync(path.join(dirOf(p), 'observations_archive_20260702.jsonl.gz'), zlib.gzipSync(fs.readFileSync(live)));
  fs.writeFileSync(live, '');
  build(p);
  assert.strictEqual(indexRows(p, "SELECT 1 FROM episodes WHERE ep LIKE 'observations.jsonl#%'").length, 0);
  assert.strictEqual(indexRows(p, "SELECT 1 FROM episodes WHERE told LIKE 'Fixed:%'").length, 1);
});
test('episodes: a turn added later gets a NEW episode (an old hit keeps its own outcome)', () => {
  const p = episodic(); build(p);
  fs.appendFileSync(path.join(dirOf(p), 'observations.jsonl'), [
    rec({ ts: '2026-07-01T11:00:00.000Z', type: 'user_prompt', message: 'order more ribbons' }),
    rec({ ts: '2026-07-01T11:01:00.000Z', type: 'observation', tool: 'mcp__spike-chat__post_to_chat', summary: 'mcp spike-chat.post_to_chat: {"to":"W","text":"Ribbons ordered"}' }),
  ].join('\n') + '\n');
  build(p);
  const hits = recallCli(p, ['badger', 'printer', 'sensor', '--json']).stdout.trim().split('\n').map((l) => JSON.parse(l));
  const first = hits.find((h) => h.ask);
  assert.strictEqual(first.ask, 'why does the badger printer jam');
  assert.strictEqual(first.told, 'Fixed: cleaned the jam sensor, prints again');
});
test('an index from an older schema is rebuilt, not misread', () => {
  const p = episodic();
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(dirOf(p), { recursive: true });
  const db = new DatabaseSync(path.join(dirOf(p), 'recall.db'));
  db.exec("CREATE VIRTUAL TABLE hits USING fts5(text, ts UNINDEXED, session UNINDEXED, tool UNINDEXED, src UNINDEXED); CREATE TABLE sources (name TEXT PRIMARY KEY, size INTEGER, offset INTEGER); CREATE TABLE skill_files (path TEXT PRIMARY KEY, name TEXT, scope TEXT, description TEXT, mtime INTEGER); INSERT INTO sources VALUES ('observations.jsonl', 999999, 999999);");
  db.close();
  assert.deepStrictEqual(JSON.parse(hook(p, 'badger printer sensor').stdout), { continue: true, suppressOutput: true }, 'old index must be ignored by the hook');
  build(p);
  assert.match(recallCli(p, ['badger', 'printer', 'sensor']).stdout, /outcome told/);
});
test('CLERK_RECALL=0 turns the hook context off', () => {
  const p = seeded(); build(p);
  const r = node([path.join(S, 'user-prompt.js')], { input: JSON.stringify({ session_id: 's', cwd: p, prompt: 'GM2 quickbooks hosts' }),
    env: { CLAUDE_PROJECT_DIR: p, CLERK_RECALL: '0' } });
  // envFor() deletes CLERK_RECALL, so pass it after: spawn directly.
  const r2 = spawnSync(process.execPath, [path.join(S, 'user-prompt.js')], { encoding: 'utf8',
    input: JSON.stringify({ session_id: 's', cwd: p, prompt: 'GM2 quickbooks hosts' }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: p, CLERK_RECALL: '0' } });
  assert.ok(r.stdout); // first run (CLERK_RECALL removed) is the control
  assert.deepStrictEqual(JSON.parse(r2.stdout), { continue: true, suppressOutput: true });
});
test('dates: a busy day is shown spread from morning to evening, not only its first requests', () => {
  const p = tmpProject(); const d = dirOf(p); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'observations.jsonl'), Array.from({ length: 12 }, (_, i) =>
    rec({ ts: `2026-07-03T${String(8 + i).padStart(2, '0')}:00:00.000Z`, type: 'user_prompt', message: 'request number ' + i })).join('\n') + '\n');
  build(p);
  const rows = require(path.join(S, 'recall-dates.js')).dayRecall(d, '2026-07-03', { limit: 4 });
  assert.deepStrictEqual(rows.map((r) => r.ts.slice(11, 13)), ['08', '11', '14', '17']);
  assert.strictEqual(rows[0].total, 12);
});
test('dates: parseDay reads the usual ways to name a day, and nothing else', () => {
  const { parseDay } = require(path.join(S, 'recall-dates.js'));
  const now = new Date('2026-12-13T18:00:00Z');
  const want = { 'What did we work on on July 18 of 2026?': '2026-07-18', 'july 1': '2026-07-01', '2026-07-01': '2026-07-01',
    '1st of July 2026': '2026-07-01', 'Sep 3, 2026': '2026-09-03', 'on dec 25': '2025-12-25', 'Feb 30 2026': '',
    'may I ask something': '', 'version 2026-13-01': '', 'fix the printer': '',
    'Bundle: ~/jenny-handoff/jenny-clean-2026-12-13.bundle': '', 'see backup-2026-07-18': '', 'what about 2026-07-18?': '2026-07-18' };
  for (const [t, d] of Object.entries(want)) assert.strictEqual(parseDay(t, now), d, t);
});
test('dates: a message naming a day lists that day\'s requests with their outcome (not a word search)', () => {
  const p = episodic();
  fs.appendFileSync(path.join(dirOf(p), 'observations.jsonl'), rec({ ts: '2026-07-01T11:00:00.000Z', type: 'user_prompt', message: 'order more ribbons' }) + '\n'
    + rec({ ts: '2026-07-02T09:00:00.000Z', type: 'observation', tool: 'Bash', summary: 'cmd: ls' }) + '\n');
  build(p);
  const out = JSON.parse(hook(p, 'what did we do on July 1 2026?').stdout).hookSpecificOutput.additionalContext;
  assert.match(out, /Your work on 2026-07-01 \(UTC\), 2 of 2 request/);
  assert.match(out, /10:00 asked: "why does the badger printer jam" -> told: "Fixed: cleaned the jam sensor, prints again"/);
  assert.match(out, /11:00 asked: "order more ribbons"/);
  assert.ok(!/task-notification|wake/.test(out), 'a doorbell wake is not a request');
  const none = hook(p, 'what did we do on July 2 2026?');
  assert.deepStrictEqual(JSON.parse(none.stdout), { continue: true, suppressOutput: true });
});

(async () => {
  for (const [name, fn, needs] of queue) {
    if (needs && !HAS_SQLITE) { skipped++; console.log(`  SKIP ${name} (node:sqlite not in Node ${process.version})`); continue; }
    try { await fn(); passed++; console.log(`  ok   ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}\n       ${String(e && e.message || e).split('\n').join('\n       ')}`); }
  }
  console.log(`\nv1.3 recall: ${passed} passed, ${failed} failed, ${skipped} skipped`);
  process.exit(failed ? 1 : 0);
})();
