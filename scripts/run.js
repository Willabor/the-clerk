#!/usr/bin/env node
/**
 * CLERK — the stable launcher (v1.3). Every hook runs `node <clerk home>/run.js <script.js>`. This file lives in the
 * clerk home, OUTSIDE the version folders, and only picks which version runs:
 *   1. versions/<active> from active.json (written by an atomic rename, so it is old or new, never half),
 *   2. versions/<previous> from the same file,
 *   3. scripts/  (the pre-launcher install, v1.2 and v1.3.0, which an update never moves or deletes).
 * A version folder counts only when it holds the script AND its `.complete` marker (written after its self-test).
 * So an update that stops at any point leaves a runnable copy behind a path that never changes (Uran B2).
 * If no copy is found a hook still answers {"continue":true}: the Clerk must never block Claude Code.
 * CLERK_RUN_VERSION=<v> selects only that version (the updater uses it to probe a new version before switching).
 */
'use strict';
const fs = require('fs');
const path = require('path');

// CLERK_RUN_HOME: the updater probes a NEW version's own run.js (still inside its version folder) against the real
// home BEFORE that launcher replaces the working one.
const HOME = process.env.CLERK_RUN_HOME || __dirname;
const name = process.argv[2] || '';

function candidates() {
  const v = (x) => typeof x === 'string' && /^\d+\.\d+\.\d+$/.test(x);
  const dir = (x) => path.join(HOME, 'versions', x);
  if (process.env.CLERK_RUN_VERSION) return v(process.env.CLERK_RUN_VERSION) ? [dir(process.env.CLERK_RUN_VERSION)] : [];
  let a = null;
  try { a = JSON.parse(fs.readFileSync(path.join(HOME, 'active.json'), 'utf8')); } catch { /* none or unreadable */ }
  const out = [];
  if (a && v(a.active)) out.push(dir(a.active));
  if (a && v(a.previous)) out.push(dir(a.previous));
  return out.concat({ legacy: path.join(HOME, 'scripts') });
}

function pick() {
  if (!/^[a-z0-9-]+\.js$/.test(name)) return null;
  for (const c of candidates()) {
    const d = typeof c === 'string' ? c : c.legacy;
    const f = path.join(d, name);
    const ok = typeof c === 'string' ? fs.existsSync(path.join(d, '.complete')) : fs.existsSync(path.join(d, 'common.js'));
    if (ok && fs.existsSync(f)) return f;
  }
  return null;
}

const file = pick();
if (!file) {
  process.stdout.write(JSON.stringify({ continue: true, suppressOutput: true }));
  process.exit(0);
}
// Run it as the main module, with its own path in argv[1], so `require.main === module` and its argument parsing
// behave exactly as when it is started directly.
process.argv.splice(1, 2, file);
require('module').runMain();
