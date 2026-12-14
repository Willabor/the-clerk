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

// No record may vanish from the live log (Uran, reviews of c3eb57f3 and a0e6b94f). The only party that can lose a
// record is the rotation: it renames the live file away and later compresses and unlinks it, so a writer that opened
// the old file and paused would write into a file that is gone. Writers do not need to exclude EACH OTHER (appends are
// atomic), so there is no shared lock to break and nobody ever removes another live process's file:
//   - every writer publishes its OWN marker writers/<pid>-<rand> BEFORE it checks for a rotation, and removes it after
//     its close;
//   - the rotation publishes its OWN marker rotating/<pid>-<rand> BEFORE it checks for writers; if any writer marker
//     belongs to a live (or unreadable) owner it removes its own marker and defers to the next call;
//   - a writer that sees a live rotation marker waits; if it cannot write in time it saves a unique pending record that
//     the next writer claims (by rename, so exactly one) and appends.
// Both sides create first and look second, so either the writer sees the rotation or the rotation sees the writer.
// A marker whose owner process is gone is removed by name; a unique name can never belong to a successor.
const WRITERS = 'writers', ROTATING = 'rotating', ROTATORS = 'rotators', PENDING = 'pending';
const crypto = require('crypto');
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const markerName = () => `${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
const pidOf = (name) => Number(String(name).split('-')[0]);
function publish(clerkDir, kind) {
  const d = path.join(clerkDir, kind); fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, markerName()); fs.writeFileSync(f, String(process.pid), { flag: 'wx', mode: 0o600 });
  return f;
}
const drop = (f) => { try { fs.unlinkSync(f); } catch { /* gone, or not ours to fix now */ } };
/**
 * How many markers of `kind` (other than `mine`) belong to a live owner. A dead owner's marker is removed by its
 * unique name; one whose name has no pid counts as live; a folder that cannot be read counts as live (defer).
 */
function liveMarkers(clerkDir, kind, mine) {
  const d = path.join(clerkDir, kind); let names;
  try { names = fs.readdirSync(d); } catch (e) { return e.code === 'ENOENT' ? 0 : Infinity; }
  let n = 0;
  for (const name of names) {
    const f = path.join(d, name); if (f === mine) continue;
    const pid = pidOf(name);
    if (Number.isInteger(pid) && pid > 0 && !alive(pid)) { drop(f); continue; }
    n++;
  }
  return n;
}
/**
 * Run fn only if no OTHER live process holds a `others` marker (publish first, look second); look again for up to
 * waitMs while our own marker stands (new writers wait behind it, so a busy log still gets its rotation). Else
 * { ran: false }.
 */
function exclusive(clerkDir, kind, others, fn, waitMs = 0) {
  let mine; try { mine = publish(clerkDir, kind); } catch { return { ran: false }; }
  const until = Date.now() + waitMs;
  try {
    while (liveMarkers(clerkDir, others, others === kind ? mine : null)) {
      if (Date.now() >= until) return { ran: false };
      nap(2);
    }
    return { ran: true, value: fn() };
  } finally { drop(mine); }
}
/** The rotation side: run fn (the rename) only when no live writer is between its check and its close. */
const whenNoWriters = (clerkDir, fn) => exclusive(clerkDir, ROTATING, WRITERS, fn, 200);
/** One rotation (or archive compression) at a time; a second one defers. */
const asOnlyRotator = (clerkDir, fn) => exclusive(clerkDir, ROTATORS, ROTATORS, fn);
const rotationInFlight = (clerkDir) => liveMarkers(clerkDir, ROTATORS, null) > 0;

/**
 * Is the event id already in the log? Checks the live file and the archives written since `since` (ms). Returns
 * true, false, or null when it cannot tell (a read failed) - then the caller keeps the saved record for later.
 */
function logged(clerkDir, eid, since) {
  const needle = `"clerk_eid":"${eid}"`;
  let names; try { names = fs.readdirSync(clerkDir); } catch { return null; }
  for (const f of names) {
    if (!/^observations(_archive_.*)?\.jsonl(\.gz)?$/.test(f)) continue;
    const p = path.join(clerkDir, f);
    try {
      if (f !== 'observations.jsonl' && fs.statSync(p).mtimeMs < since - 1000) continue;
      let buf = fs.readFileSync(p); if (f.endsWith('.gz')) buf = require('zlib').gunzipSync(buf);
      if (buf.includes(needle)) return true;
    } catch (e) { if (e.code !== 'ENOENT') return null; }    // gone = compressed meanwhile (its .gz is listed too)
  }
  return false;
}

/**
 * Write saved records into the log, each exactly once. Call only with a writer marker published (no rotation can
 * rename meanwhile). A record is claimed by renaming it to a name with the claimer's pid (one claimer); a claim whose
 * owner died is claimed again. Before appending, the record's event id is looked for in the log, so a claimer that
 * died after its append (or could not remove the claim) never causes a second copy. Two identical events have two ids.
 */
function drainPending(clerkDir, logFile, max = 20) {
  const dir = path.join(clerkDir, PENDING);
  let names; try { names = fs.readdirSync(dir).sort(); } catch { return 0; }
  let n = 0, tried = 0;
  for (const f of names) {
    if (tried >= max) break;                                          // bounded work per hook; the rest stay saved
    const m = /^(\d+)-[0-9a-f-]+?\.json(?:\.(\d+)-[0-9a-f]+\.claim)?$/.exec(f);
    if (!m) continue;
    if (m[2] && alive(Number(m[2]))) continue;                       // a live claimer is on it
    const base = f.replace(/\.json\..*\.claim$/, '.json');
    const claimed = path.join(dir, `${base}.${markerName()}.claim`);
    try { fs.renameSync(path.join(dir, f), claimed); } catch { continue; }   // someone else got it
    tried++;
    let line; try { line = fs.readFileSync(claimed, 'utf8'); } catch { continue; }   // kept: reclaimed after we exit
    const eid = (/"clerk_eid":"([^"]+)"/.exec(line) || [])[1];
    const seen = eid ? logged(clerkDir, eid, Number(m[1])) : null;
    if (seen === null) continue;                                      // cannot tell: keep it, never risk a loss
    if (!seen) { fs.appendFileSync(logFile, line, { mode: 0o600 }); n++; }
    drop(claimed);                                                    // if this fails, the id check stops a 2nd copy
  }
  return n;
}

/** Append one record. The file is created 0600 (POSIX); on Windows see secure.js. */
function appendRecord(clerkDir, record) {
  fs.mkdirSync(clerkDir, { recursive: true });
  const logFile = path.join(clerkDir, 'observations.jsonl');
  // Append creates the file itself (mode 0600). Never "if absent, write empty": another writer's record can land
  // between that check and the truncating write and be lost (Uran, review of c3eb57f3).
  const until = Date.now() + (Number(process.env.CLERK_APPEND_WAIT_MS) || 1500);
  // Never an unguarded write: save the record with its own event id (written whole, then renamed in).
  const save = () => {
    const dir = path.join(clerkDir, PENDING); fs.mkdirSync(dir, { recursive: true });
    const name = path.join(dir, `${Date.now()}-${markerName()}`);
    fs.writeFileSync(name + '.tmp', JSON.stringify({ ...record, clerk_eid: markerName() }) + '\n', { mode: 0o600 });
    fs.renameSync(name + '.tmp', name + '.json');
    return logFile;
  };
  let mine;
  try { mine = publish(clerkDir, WRITERS); } catch { return save(); }   // cannot announce the write: save it instead
  try {
    while (liveMarkers(clerkDir, ROTATING, null)) {
      if (Date.now() >= until) return save();
      nap(3);
    }
    drainPending(clerkDir, logFile);
    fs.appendFileSync(logFile, JSON.stringify(record) + '\n', { mode: 0o600 });
  } finally { drop(mine); }
  return logFile;
}

const OK = JSON.stringify({ continue: true, suppressOutput: true });

module.exports = { projectDir, clerkDirFor, isOff, appendRecord, whenNoWriters, asOnlyRotator, rotationInFlight, drainPending, liveMarkers, OK };
