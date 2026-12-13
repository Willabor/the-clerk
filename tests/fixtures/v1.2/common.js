/**
 * CLERK — shared helpers (v1.2).
 *
 * WHERE the log goes. v1.0/1.1 used the hook input's `cwd`, which is the SHELL's folder at that moment. An agent
 * that ran `cd tools/x` then logged into tools/x/.claude/clerk, and one that cd'ed into its own log folder
 * started .claude/clerk/.claude/clerk (seen on fin 2026-12-10; spike-chat had 6 stray log folders, some of them
 * committed to git). The log belongs to the PROJECT: Claude Code gives every hook CLAUDE_PROJECT_DIR (the folder
 * the session started in). Without it we fall back to cwd, and in both cases we never log below a `.claude`
 * folder: if the path runs through one, the project is the folder that holds it.
 */
'use strict';
const fs = require('fs');
const path = require('path');

function projectDir(input) {
  let dir = process.env.CLAUDE_PROJECT_DIR || (input && input.cwd) || process.cwd();
  dir = path.resolve(dir);
  const parts = dir.split(/[\\/]+/);
  const i = parts.indexOf('.claude');
  if (i > 0) dir = parts.slice(0, i).join(path.sep) || path.sep;
  // On Windows "C:" alone is the drive's CURRENT folder, not its root.
  if (/^[A-Za-z]:$/.test(dir)) dir += path.sep;
  return dir;
}

function clerkDirFor(input) {
  return path.join(projectDir(input), '.claude', 'clerk');
}

function isOff(clerkDir) {
  return process.env.CLERK_OFF === '1' || fs.existsSync(path.join(clerkDir, 'DISABLED'));
}

/** Append one record. The file is created 0600 (POSIX); on Windows see secure.js. */
function appendRecord(clerkDir, record) {
  fs.mkdirSync(clerkDir, { recursive: true });
  const logFile = path.join(clerkDir, 'observations.jsonl');
  if (!fs.existsSync(logFile)) fs.writeFileSync(logFile, '', { mode: 0o600 });
  fs.appendFileSync(logFile, JSON.stringify(record) + '\n');
  return logFile;
}

const OK = JSON.stringify({ continue: true, suppressOutput: true });

module.exports = { projectDir, clerkDirFor, isOff, appendRecord, OK };
