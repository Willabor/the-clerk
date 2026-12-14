#!/usr/bin/env node
/**
 * CLERK — self-test (v1.3). update.js runs this from the STAGED copy of a new version before it replaces the
 * running one: a version that cannot load its modules, redact a key, or answer a hook as Claude Code expects never
 * goes live. Uses a throwaway project folder; touches nothing of the real install.
 * Exit 0 = good, 1 = a check failed (the reason on stderr).
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const here = __dirname;
function fail(why) { process.stderr.write('selftest: ' + why + '\n'); process.exit(1); }

// 1. every file of the install is present and every module loads
const { SCRIPTS } = require('./hooks');
for (const f of SCRIPTS) if (!fs.existsSync(path.join(here, f))) fail('missing ' + f);
for (const m of ['common', 'rotate', 'redact', 'search', 'recall', 'recall-index', 'recall-hint', 'recall-skills', 'recall-dates', 'hooks', 'versions', 'update']) {
  const src = path.join(here, m + '.js');
  // search.js and recall.js run main() only when started directly, so requiring them is safe.
  try { if (m !== 'search') require(src); } catch (e) { fail(`cannot load ${m}.js: ${e.message}`); }
}

// 2. redaction still works (a broken redact would write keys into every log)
const planted = 'ghp_' + 'Q'.repeat(36);
const { redact } = require('./redact');
if (redact('token ' + planted).text.includes(planted)) fail('redact() let a GitHub token through');

// 3. the hooks answer the way Claude Code expects and write the project's log
const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'clerk-selftest-'));
try {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: proj, CLERK_RECALL: '0' };
  delete env.CLERK_OFF;
  const run = (file, input) => spawnSync(process.execPath, [path.join(here, file)], { input: JSON.stringify(input), env, encoding: 'utf8', timeout: 20000 });
  const u = run('user-prompt.js', { session_id: 'selftest', cwd: proj, prompt: 'selftest prompt' });
  let out; try { out = JSON.parse(u.stdout); } catch { fail('user-prompt.js did not answer JSON: ' + (u.stdout || u.stderr).slice(0, 200)); }
  if (out.continue !== true) fail('user-prompt.js did not answer continue:true');
  const c = run('capture.js', { session_id: 'selftest', cwd: proj, tool_name: 'Bash', tool_input: { command: 'echo ' + planted }, tool_response: 'ok' });
  if (c.status !== 0) fail('capture.js exited ' + c.status);
  const log = fs.readFileSync(path.join(proj, '.claude', 'clerk', 'observations.jsonl'), 'utf8');
  if (!/selftest prompt/.test(log)) fail('the prompt was not logged');
  if (log.includes(planted)) fail('capture.js wrote a key into the log');
  if (!/"tool":"Bash"/.test(log)) fail('the tool call was not logged');
} finally {
  fs.rmSync(proj, { recursive: true, force: true });
}
process.stdout.write('selftest ok\n');
process.exit(0);
