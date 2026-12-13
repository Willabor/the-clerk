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
  'hooks.js', 'update.js', 'selftest.js', 'run.js', 'versions.js'];

// Claude Code reads a command hook's `timeout` in SECONDS (code.claude.com/docs/en/hooks, common fields). Up to v1.3
// head 03263ccf these were milliseconds, i.e. 1.4 to 4 hours: no fallback at all. ensureHooks repairs old entries.
const TIMEOUT_S = { SessionStart: 15, UserPromptSubmit: 5, PostToolUse: 5, Stop: 10, SessionEnd: 10 };
const FILE = { SessionStart: 'session-start.js', UserPromptSubmit: 'user-prompt.js', PostToolUse: 'capture.js',
  Stop: 'session-end.js', SessionEnd: 'session-close.js' };

/** Hook commands go through the stable launcher in the clerk HOME (run.js), never into a version folder. */
function hookCommand(home, event) { return `node ${home.replace(/\\/g, '/')}/run.js ${FILE[event]}`; }
function hooksConfig(home) {
  const out = {};
  for (const ev of Object.keys(FILE)) {
    out[ev] = [{ matcher: '', hooks: [{ type: 'command', command: hookCommand(home, ev), timeout: TIMEOUT_S[ev] }] }];
  }
  return out;
}

/**
 * Per EVENT exactly one Clerk handler, running through the launcher with the timeout in seconds. A Clerk handler is
 * one whose command runs a script from a clerk home ('clerk/scripts/', 'clerk/run.js', or this home): the first is
 * rewritten to the launcher form (that is the migration from v1.2 paths), any further one is removed. Other hooks
 * are never touched. Returns the events changed; null when the settings file does not parse (it is left alone, a
 * rewrite would drop the user's own settings). The file is replaced by an atomic rename.
 */
function ensureHooks(settingsFile, home) {
  let settings = {};
  if (fs.existsSync(settingsFile)) {
    try { settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8')); } catch { return null; }
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
  settings.hooks = settings.hooks || {};
  const mine = home.replace(/\\/g, '/') + '/';
  const isClerk = (cmd) => { const c = String(cmd || '').replace(/\\/g, '/'); return /clerk\/(scripts\/|run\.js)/.test(c) || c.includes(mine); };
  const changed = [];
  for (const [event, handlers] of Object.entries(hooksConfig(home))) {
    const want = handlers[0].hooks[0];
    const list = settings.hooks[event] || (settings.hooks[event] = []);
    let found = false, dirty = false;
    for (const g of list) {
      if (!g || !Array.isArray(g.hooks)) continue;
      g.hooks = g.hooks.filter((h) => {
        if (!h || !isClerk(h.command)) return true;
        if (found) { dirty = true; return false; }                     // a second Clerk handler: drop it
        found = true;
        if (h.command !== want.command || h.timeout !== want.timeout) { h.command = want.command; h.timeout = want.timeout; dirty = true; }
        return true;
      });
    }
    const kept = list.filter((g) => !(g && Array.isArray(g.hooks) && g.hooks.length === 0));
    if (kept.length !== list.length) { settings.hooks[event] = kept; dirty = true; }
    if (!found) { settings.hooks[event].push(...handlers); dirty = true; }
    if (dirty) changed.push(event);
  }
  // Events this version does not use: remove the Clerk handler a newer version added (a rollback 6 -> 5 events).
  const cfg = hooksConfig(home);
  for (const event of Object.keys(settings.hooks)) {
    if (cfg[event] || !Array.isArray(settings.hooks[event])) continue;
    const list = settings.hooks[event];
    let dirty = false;
    for (const g of list) if (g && Array.isArray(g.hooks)) { const n = g.hooks.length; g.hooks = g.hooks.filter((h) => !(h && isClerk(h.command))); if (g.hooks.length !== n) dirty = true; }
    if (!dirty) continue;
    const kept = list.filter((g) => !(g && Array.isArray(g.hooks) && g.hooks.length === 0));
    if (kept.length) settings.hooks[event] = kept; else delete settings.hooks[event];
    changed.push(event);
  }
  if (changed.length) {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    const tmp = settingsFile + '.clerk-tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
    fs.renameSync(tmp, settingsFile);
  }
  return changed;
}

/**
 * CLI, for update.js: `node hooks.js --ensure <settings.json> <clerkHome>`. The updater runs THIS in a new process
 * after a swap, so the NEW version's hooks.js registers (a require() in the updater would return the cached old one).
 * Prints {"changed":[...]}; exit 3 when the settings file does not parse, 2 on any other error.
 */
if (require.main === module) {
  const a = process.argv.slice(2);
  if (a[0] !== '--ensure' || !a[1] || !a[2]) { console.error('usage: node hooks.js --ensure <settings.json> <clerkHome>'); process.exit(2); }
  try {
    const changed = ensureHooks(a[1], a[2]);
    if (changed === null) { console.error('settings file does not parse'); process.exit(3); }
    console.log(JSON.stringify({ changed }));
  } catch (e) { console.error(String(e.message || e)); process.exit(2); }
}

module.exports = { SCRIPTS, TIMEOUT_S, hookCommand, hooksConfig, ensureHooks };
