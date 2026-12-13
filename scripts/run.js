#!/usr/bin/env node
/**
 * CLERK — the stable launcher (v1.3). Every hook runs `node <clerk home>/run.js <script.js>`. This file lives in the
 * clerk home, OUTSIDE the version folders, and only picks which version runs:
 *   1. versions/<active> from active.json (written by an atomic rename, so it is old or new, never half),
 *   2. versions/<previous> from the same file,
 *   3. scripts/  (the pre-launcher install, v1.2 and v1.3.0, which an update never moves or deletes).
 * A copy counts only when it is USABLE (every file its `.complete` lists is present): see usable().
 * So an update that stops at any point leaves a runnable copy behind a path that never changes (Uran B2).
 * If no copy is found a hook still answers {"continue":true}: the Clerk must never block Claude Code.
 * CLERK_RUN_VERSION=<v> selects only that version (the updater uses it to probe a new version before switching).
 */
'use strict';
const fs = require('fs');
const path = require('path');

const VER = /^\d+\.\d+\.\d+$/;

/**
 * A copy is USABLE only when every file it needs is there. A version folder's `.complete` (written after its self-test)
 * lists its files; all must exist. The pre-launcher scripts/ folder needs common.js. The launcher, the updater's idea
 * of what runs, staging, `previous` and pruning all use THIS rule (Uran C2: a folder missing one file is not usable).
 */
function usable(dir, legacy = false) {
  try {
    if (legacy) return fs.existsSync(path.join(dir, 'common.js'));
    const raw = fs.readFileSync(path.join(dir, '.complete'), 'utf8');
    let files;
    try { files = JSON.parse(raw).files; } catch {
      // A marker from before the file list (34fc595c wrote a bare time): the list is that version's own SCRIPTS.
      const m = /const SCRIPTS = \[([^\]]*)\]/.exec(fs.readFileSync(path.join(dir, 'hooks.js'), 'utf8'));
      files = m ? [...m[1].matchAll(/'([a-z0-9-]+\.js)'/g)].map((x) => x[1]) : null;
    }
    return Array.isArray(files) && files.length > 0 && files.every((f) => typeof f === 'string' && fs.existsSync(path.join(dir, f)));
  } catch { return false; }
}

/** The copies in the order the launcher tries them: active, previous (from active.json), then scripts/. */
function candidates(home, env = process.env) {
  const dir = (x) => ({ version: x, dir: path.join(home, 'versions', x), legacy: false });
  if (env.CLERK_RUN_VERSION) return VER.test(env.CLERK_RUN_VERSION) ? [dir(env.CLERK_RUN_VERSION)] : [];
  let a = null;
  try { a = JSON.parse(fs.readFileSync(path.join(home, 'active.json'), 'utf8')); } catch { /* none or unreadable */ }
  const out = [];
  if (a && typeof a.active === 'string' && VER.test(a.active)) out.push(dir(a.active));
  if (a && typeof a.previous === 'string' && VER.test(a.previous)) out.push(dir(a.previous));
  out.push({ version: null, dir: path.join(home, 'scripts'), legacy: true });
  return out;
}

/** The copy that runs: the first USABLE one, chosen before anything starts. null when none is. */
function resolve(home, env = process.env) {
  for (const c of candidates(home, env)) if (usable(c.dir, c.legacy)) return c;
  return null;
}

module.exports = { VER, usable, candidates, resolve };

if (require.main === module) {
  // CLERK_RUN_HOME: the updater probes a NEW version's own run.js (still inside its version folder) against the real
  // home BEFORE that launcher replaces the working one.
  const home = process.env.CLERK_RUN_HOME || __dirname;
  const name = process.argv[2] || '';
  const c = /^[a-z0-9-]+\.js$/.test(name) ? resolve(home) : null;
  const file = c && path.join(c.dir, name);
  if (!file || !fs.existsSync(file)) {
    process.stdout.write(JSON.stringify({ continue: true, suppressOutput: true }));
    process.exit(0);
  }
  // Run it as the main module, with its own path in argv[1], so `require.main === module` and its argument parsing
  // behave exactly as when it is started directly.
  process.argv.splice(1, 2, file);
  require('module').runMain();
}
