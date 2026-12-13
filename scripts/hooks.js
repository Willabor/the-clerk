/**
 * CLERK — what an install consists of (v1.3): the script list and the hook registration. Shared by install.js
 * (first install, by hand) and update.js (every later version, automatic), so the two can never disagree about
 * which files make up the Clerk or which hook events it needs.
 */
'use strict';
const fs = require('fs');
const path = require('path');

// Every script the hooks need, including the helpers they require.
const SCRIPTS = ['session-start.js', 'capture.js', 'user-prompt.js', 'session-end.js', 'session-close.js',
  'common.js', 'rotate.js', 'redact.js', 'search.js', 'secure.js', 'harden.js', 'recall.js', 'recall-hint.js', 'recall-index.js', 'recall-skills.js', 'recall-dates.js',
  'hooks.js', 'update.js', 'selftest.js'];

// Claude Code reads a command hook's `timeout` in SECONDS (code.claude.com/docs/en/hooks, common fields). Up to v1.3
// head 03263ccf these were milliseconds, i.e. 1.4 to 4 hours: no fallback at all. ensureHooks repairs old entries.
const TIMEOUT_S = { SessionStart: 15, UserPromptSubmit: 5, PostToolUse: 5, Stop: 10, SessionEnd: 10 };
const FILE = { SessionStart: 'session-start.js', UserPromptSubmit: 'user-prompt.js', PostToolUse: 'capture.js',
  Stop: 'session-end.js', SessionEnd: 'session-close.js' };

function hooksConfig(scriptsDir) {
  const p = scriptsDir.replace(/\\/g, '/');   // forward slashes work in every shell Claude Code uses
  const out = {};
  for (const ev of Object.keys(FILE)) {
    out[ev] = [{ matcher: '', hooks: [{ type: 'command', command: `node ${p}/${FILE[ev]}`, timeout: TIMEOUT_S[ev] }] }];
  }
  return out;
}

/**
 * Per EVENT: add the Clerk handler where that event has none, and give an existing CLERK handler the timeout in
 * seconds. Never removes or rewrites anyone else's hooks. Returns the events changed. A settings file that does not
 * parse is left alone (returns null): rewriting it would drop the user's own settings.
 */
function ensureHooks(settingsFile, scriptsDir) {
  let settings = {};
  if (fs.existsSync(settingsFile)) {
    try { settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8')); } catch { return null; }
  }
  settings.hooks = settings.hooks || {};
  const added = [];
  // A Clerk handler is one that runs a script from the standard folder OR from this install's folder (a custom
  // CLERK_HOME): matching only 'clerk/scripts/' re-added every hook on each update of a custom install.
  const mine = scriptsDir.replace(/\\/g, '/') + '/';
  const isClerk = (cmd) => { const c = String(cmd || '').replace(/\\/g, '/'); return c.includes('clerk/scripts/') || c.includes(mine); };
  for (const [event, handlers] of Object.entries(hooksConfig(scriptsDir))) {
    const list = settings.hooks[event] || (settings.hooks[event] = []);
    const ours = list.flatMap((g) => (g && Array.isArray(g.hooks) ? g.hooks : [])).filter((h) => h && isClerk(h.command));
    if (!ours.length) { list.push(...handlers); added.push(event); continue; }
    let fixed = false;
    for (const h of ours) if (h.timeout !== TIMEOUT_S[event]) { h.timeout = TIMEOUT_S[event]; fixed = true; }
    if (fixed) added.push(event);
  }
  if (added.length) {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
  }
  return added;
}

/**
 * CLI, for update.js: `node hooks.js --ensure <settings.json> <scriptsDir>`. The updater runs THIS in a new process
 * after a swap, so the NEW version's hooks.js registers (a require() in the updater would return the cached old one).
 * Prints {"changed":[...]}; exit 3 when the settings file does not parse, 2 on any other error.
 */
if (require.main === module) {
  const a = process.argv.slice(2);
  if (a[0] !== '--ensure' || !a[1] || !a[2]) { console.error('usage: node hooks.js --ensure <settings.json> <scriptsDir>'); process.exit(2); }
  try {
    const changed = ensureHooks(a[1], a[2]);
    if (changed === null) { console.error('settings file does not parse'); process.exit(3); }
    console.log(JSON.stringify({ changed }));
  } catch (e) { console.error(String(e.message || e)); process.exit(2); }
}

module.exports = { SCRIPTS, TIMEOUT_S, hooksConfig, ensureHooks };
