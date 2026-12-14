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

// ONE short guard shared by every append to the live log and by the rotator's rename (Uran, review of c3eb57f3): a
// writer that opened the old file and paused could otherwise write after the rotation renamed, compressed and
// unlinked it, and the record would be lost. Each holder keeps it for one append (plus the pending drain) or one
// rename; nobody takes it while holding it. The guard names its owner (pid + a random token). It is broken ONLY when
// that owner process is gone - never by age, because a stopped writer can still hold the file open - and a holder
// releases only its own guard. A writer that cannot get it in time never writes unguarded: it saves the record as a
// unique pending file, and the next guarded append writes it into the log.
const GUARD = '.append.lock';
const PENDING = 'pending';
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const readOwner = (lock) => { try { return fs.readFileSync(lock, 'utf8'); } catch { return null; } };
function withAppendGuard(clerkDir, fn, waitMs) {
  const lock = path.join(clerkDir, GUARD);
  const me = process.pid + ':' + require('crypto').randomBytes(8).toString('hex');
  const until = Date.now() + waitMs;
  for (;;) {
    let fd;
    try { fd = fs.openSync(lock, 'wx', 0o600); fs.writeSync(fd, me); fs.closeSync(fd); } catch (e) {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* closed */ } }
      if (e.code !== 'EEXIST') return { held: false, why: e.code };
      const owner = readOwner(lock);
      const pid = owner === null ? NaN : Number(owner.split(':')[0]);
      // An owner that is gone (or a guard with no readable owner, written by a crash between create and write) is
      // broken - but only if the file still names that same owner when we remove it.
      if (owner !== null && (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) && readOwner(lock) === owner) {
        try { fs.unlinkSync(lock); } catch { /* raced */ }
        continue;
      }
      if (Date.now() >= until) return { held: false, why: 'busy' };
      nap(3); continue;
    }
    try { return { held: true, value: fn() }; }
    finally { if (readOwner(lock) === me) { try { fs.unlinkSync(lock); } catch { /* gone */ } } }
  }
}

/** Write any records saved by writers that could not get the guard. Call only while holding the guard. */
function drainPending(clerkDir, logFile) {
  const dir = path.join(clerkDir, PENDING);
  let names; try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch { return 0; }
  let n = 0;
  for (const f of names) {
    const p = path.join(dir, f);
    let line; try { line = fs.readFileSync(p, 'utf8'); } catch { continue; }
    if (!line.endsWith('\n')) continue;                       // still being written by its owner
    fs.appendFileSync(logFile, line, { mode: 0o600 });
    try { fs.unlinkSync(p); } catch { /* another drain took it after the append: impossible under the guard */ }
    n++;
  }
  return n;
}

/** Append one record. The file is created 0600 (POSIX); on Windows see secure.js. */
function appendRecord(clerkDir, record) {
  fs.mkdirSync(clerkDir, { recursive: true });
  const logFile = path.join(clerkDir, 'observations.jsonl');
  // Append creates the file itself (mode 0600). Never "if absent, write empty": another writer's record can land
  // between that check and the truncating write and be lost (Uran, review of c3eb57f3).
  const line = JSON.stringify(record) + '\n';
  const waitMs = Number(process.env.CLERK_APPEND_WAIT_MS) || 4000;
  const g = withAppendGuard(clerkDir, () => { drainPending(clerkDir, logFile); fs.appendFileSync(logFile, line, { mode: 0o600 }); }, waitMs);
  if (g.held) return logFile;
  // No unguarded write: keep the record as a unique pending file (written whole, then renamed into place).
  const dir = path.join(clerkDir, PENDING); fs.mkdirSync(dir, { recursive: true });
  const name = `${Date.now()}-${process.pid}-${require('crypto').randomBytes(6).toString('hex')}`;
  fs.writeFileSync(path.join(dir, name + '.tmp'), line, { mode: 0o600 });
  fs.renameSync(path.join(dir, name + '.tmp'), path.join(dir, name + '.json'));
  return logFile;
}

const OK = JSON.stringify({ continue: true, suppressOutput: true });

module.exports = { projectDir, clerkDirFor, isOff, appendRecord, withAppendGuard, drainPending, OK };
