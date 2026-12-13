#!/usr/bin/env node
/**
 * The Clerk — Uninstaller
 * Removes hooks from settings.json and optionally deletes scripts.
 * Does NOT delete per-project observation data — that's yours to keep.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const CLERK_DIR = process.env.CLERK_HOME || path.join(os.homedir(), '.claude', 'clerk');
const SETTINGS_FILE = process.env.CLERK_SETTINGS || path.join(os.homedir(), '.claude', 'settings.json');
// The program files of this install (v1.2 scripts/; v1.3 launcher, versions and their state). Logs and other files stay.
const PROGRAM = ['scripts', 'versions', 'run.js', 'active.json', 'hooks-registered.json', 'update-state.json', 'update.lock'];

function uninstall() {
  console.log('');
  console.log('  The Clerk — Uninstalling...');
  console.log('  ===========================');
  console.log('');

  // 1. Remove exactly the hooks this install owns (other tools' hooks and matchers stay as they are).
  const { removeHooks } = require('./scripts/hooks');
  const removed = removeHooks(SETTINGS_FILE, CLERK_DIR);
  if (removed === null) {
    // The hooks may still be registered: keep the program so they keep working. Fix settings.json and re-run.
    console.log('  [1/2] settings.json does not parse — nothing removed (fix it and re-run)');
    process.exitCode = 1;
    return;
  }
  console.log(removed.length ? `  [1/2] Removed the Clerk hooks from: ${removed.join(', ')}` : '  [1/2] No Clerk hooks registered');

  // 2. Only after the hooks are gone: remove the program files.
  let gone = 0;
  for (const f of PROGRAM) {
    const full = path.join(CLERK_DIR, f);
    if (fs.existsSync(full)) { fs.rmSync(full, { recursive: true, force: true }); gone++; }
  }
  console.log(gone ? `  [2/2] Removed the Clerk program files from ${CLERK_DIR}` : '  [2/2] No program files found');
  try { if (fs.readdirSync(CLERK_DIR).length === 0) fs.rmdirSync(CLERK_DIR); } catch { /* kept */ }

  console.log('');
  console.log('  Uninstall complete!');
  console.log('');
  console.log('  The Clerk hooks have been removed from Claude Code.');
  console.log('  Your per-project observation data was NOT deleted.');
  console.log('  To remove a project\'s data: rm -rf {project}/.claude/clerk/');
  console.log('');
}

try {
  uninstall();
} catch (err) {
  console.error('  Uninstall failed:', err.message);
  process.exit(1);
}
