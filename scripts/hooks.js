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
  'common.js', 'rotate.js', 'redact.js', 'search.js', 'secure.js', 'harden.js', 'recall.js', 'recall-skills.js', 'recall-dates.js',
  'hooks.js', 'update.js', 'selftest.js'];

function hooksConfig(scriptsDir) {
  const p = scriptsDir.replace(/\\/g, '/');   // forward slashes work in every shell Claude Code uses
  const one = (file, timeout) => [{ matcher: '', hooks: [{ type: 'command', command: `node ${p}/${file}`, timeout }] }];
  return {
    SessionStart: one('session-start.js', 15000),
    UserPromptSubmit: one('user-prompt.js', 5000),
    PostToolUse: one('capture.js', 5000),
    Stop: one('session-end.js', 10000),
    SessionEnd: one('session-close.js', 10000),
  };
}

/**
 * Per EVENT: add the Clerk handler where that event has none. Never removes or rewrites anyone else's hooks.
 * Returns the events added. A settings file that does not parse is left alone (returns null): rewriting it would
 * drop the user's own settings.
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
  for (const [event, handlers] of Object.entries(hooksConfig(scriptsDir))) {
    const list = settings.hooks[event] || (settings.hooks[event] = []);
    const s = JSON.stringify(list).replace(/\\\\/g, '/');
    if (!s.includes('clerk/scripts/') && !s.includes(mine)) { list.push(...handlers); added.push(event); }
  }
  if (added.length) {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
  }
  return added;
}

module.exports = { SCRIPTS, hooksConfig, ensureHooks };
