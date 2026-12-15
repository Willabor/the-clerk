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
  'common.js', 'rotate.js', 'redact.js', 'search.js', 'secure.js', 'harden.js', 'recall.js', 'recall-hint.js', 'recall-index.js', 'recall-skills.js', 'recall-dates.js', 'recall-pairing.js', 'recall-catchup.js', 'recall-words.js', 'recall-planmeta.js', 'recall-plans.js', 'recall-upgrade.js', 'recall-doc.js',
  'hooks.js', 'update.js', 'selftest.js', 'run.js', 'versions.js'];

// Claude Code reads a command hook's `timeout` in SECONDS (code.claude.com/docs/en/hooks, common fields). Up to v1.3
// head 03263ccf these were milliseconds, i.e. 1.4 to 4 hours: no fallback at all. ensureHooks repairs old entries.
const TIMEOUT_S = { SessionStart: 15, UserPromptSubmit: 5, PostToolUse: 5, Stop: 10, SessionEnd: 10 };
const FILE = { SessionStart: 'session-start.js', UserPromptSubmit: 'user-prompt.js', PostToolUse: 'capture.js',
  Stop: 'session-end.js', SessionEnd: 'session-close.js' };

/**
 * Hook commands go through the stable launcher in the clerk HOME (run.js), never into a version folder. The path is
 * quoted: a home with a space in it must still run (Uran R4 'space').
 */
const norm = (p) => { const x = String(p || '').replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? x.toLowerCase() : x; };
function hookCommand(home, event) { return `node "${home.replace(/\\/g, '/')}/run.js" ${FILE[event]}`; }
function hooksConfig(home) {
  const out = {};
  for (const ev of Object.keys(FILE)) {
    out[ev] = [{ matcher: '', hooks: [{ type: 'command', command: hookCommand(home, ev), timeout: TIMEOUT_S[ev] }] }];
  }
  return out;
}

/**
 * True when a hook command belongs to THIS install: `node <home>/run.js <script>` (v1.3) or
 * `node <home>/scripts/<script>.js` (v1.2), quoted or not, either slash. Any other command - another tool's own
 * run.js included - is not ours and is never touched (Uran R4 'neighbor').
 */
function owned(cmd, home) {
  const c = String(cmd || '').replace(/\\/g, '/').replace(/"/g, '').trim();
  const m = /^node\s+(.+?)\/(?:run\.js\s+[a-z0-9-]+\.js|scripts\/[a-z0-9-]+\.js)(?:\s.*)?$/i.exec(c);
  return !!m && norm(m[1]) === norm(home);
}

const plain = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
/**
 * The settings, or null when they cannot be SAFELY rewritten (Uran C3): not JSON, not an object, a `hooks` that is
 * present but not an object, an event value that is not a list, or a group that is not an object with a `hooks` list.
 * A missing `hooks` is an empty section. On null nothing is written and no registration is recorded.
 */
function readSettings(settingsFile) {
  let settings = {};
  if (fs.existsSync(settingsFile)) {
    try { settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8')); } catch { return null; }
  }
  if (!plain(settings)) return null;
  if (settings.hooks === undefined) return settings;
  if (!plain(settings.hooks)) return null;
  for (const list of Object.values(settings.hooks)) {
    if (!Array.isArray(list)) return null;
    for (const g of list) if (!plain(g) || !Array.isArray(g.hooks)) return null;
  }
  return settings;
}
function writeSettings(settingsFile, settings) {
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  const tmp = settingsFile + '.clerk-tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
  fs.renameSync(tmp, settingsFile);
}

/**
 * Reconcile the hooks this install OWNS with `want` ({event: handler} or {} to remove all): across EVERY event,
 * owned handlers are taken out (groups emptied by that go too; other hooks and their matchers stay as they were),
 * then each wanted event gets one Clerk group with the empty matcher. So a rollback drops an event the newer
 * version added, a duplicate goes, and a v1.2 entry becomes the launcher form. Returns the events changed, or null
 * when the settings file does not parse (left alone: a rewrite would drop the user's own settings).
 */
function reconcile(settingsFile, home, want) {
  const settings = readSettings(settingsFile);
  if (!settings) return null;
  const hooks = settings.hooks || {};
  const changed = [];
  for (const event of new Set([...Object.keys(hooks), ...Object.keys(want)])) {
    const before = JSON.stringify(hooks[event]);
    const orig = hooks[event] || [];
    if (!want[event] && !orig.some((g) => g.hooks.some((h) => h && owned(h.command, home)))) continue;   // not ours
    const list = orig.flatMap((g) => {
      const kept = g.hooks.filter((h) => !(h && owned(h.command, home)));
      if (kept.length === g.hooks.length) return [g];
      return kept.length ? [{ ...g, hooks: kept }] : [];
    });
    if (want[event]) list.push({ matcher: '', hooks: [want[event]] });
    if (list.length) hooks[event] = list; else delete hooks[event];
    if (JSON.stringify(hooks[event]) !== before) changed.push(event);
  }
  if (changed.length) {
    if (Object.keys(hooks).length) settings.hooks = hooks; else delete settings.hooks;
    writeSettings(settingsFile, settings);
  }
  return changed;
}

/** Exactly one Clerk handler per event this version uses; none elsewhere. */
function ensureHooks(settingsFile, home) {
  const want = {};
  for (const [ev, groups] of Object.entries(hooksConfig(home))) want[ev] = groups[0].hooks[0];
  return reconcile(settingsFile, home, want);
}
/** Remove every hook this install owns (uninstall). */
function removeHooks(settingsFile, home) { return reconcile(settingsFile, home, {}); }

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
    if (changed === null) { console.error('settings file cannot be safely rewritten'); process.exit(3); }
    // Report WHICH version registered (this file's own folder) and its events: the receipt names what really ran.
    let version = ''; try { version = fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8').trim(); } catch { /* none */ }
    console.log(JSON.stringify({ changed, version, events: Object.keys(FILE) }));
  } catch (e) { console.error(String(e.message || e)); process.exit(2); }
}

module.exports = { SCRIPTS, TIMEOUT_S, hookCommand, hooksConfig, owned, ensureHooks, removeHooks };
