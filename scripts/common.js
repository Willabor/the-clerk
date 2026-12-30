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
  // Cut at the first ".claude" part by position, so a UNC root (\\server\share) keeps its leading separators.
  // The root (C:\, /, \\server\share\) is never searched: a UNC share may itself be named .claude.
  const root = path.parse(dir).root, m = /[\\/]\.claude(?=[\\/]|$)/.exec(dir.slice(Math.max(0, root.length - 1)));
  if (m) dir = dir.slice(0, Math.max(0, root.length - 1) + m.index) || root || path.sep;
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
 * The event ids already in the log: ONE pass over the live file and the archives written since `since` (ms), shared
 * by every saved record of this drain (Uran, review of 6c254964). Returns a Set, or null when it cannot tell (a listed
 * file is gone - compressed into a .gz this listing never saw - or unreadable, or time ran out): then nothing is
 * claimed and the saved records wait for a later writer.
 */
function loggedIds(clerkDir, since, until) {
  let names; try { names = fs.readdirSync(clerkDir); } catch { return null; }
  const ids = new Set();
  for (const f of names) {
    if (!/^observations(_archive_.*)?\.jsonl(\.gz)?$/.test(f)) continue;
    if (Date.now() >= until) return null;
    const p = path.join(clerkDir, f);
    try {
      if (f !== 'observations.jsonl' && fs.statSync(p).mtimeMs < since - 1000) continue;
      let buf = fs.readFileSync(p); if (f.endsWith('.gz')) buf = require('zlib').gunzipSync(buf);
      for (const m of buf.toString('utf8').matchAll(/"clerk_eid":"([^"]+)"/g)) ids.add(m[1]);
    } catch { return null; }
  }
  return ids;
}

/**
 * Write saved records into the log, each exactly once, within `budgetMs`. Call only with a writer marker published
 * (no rotation can rename meanwhile) and AFTER the hook's own record is written, so recovery never costs the current
 * event. Two kinds (Uran, reviews of 6c254964):
 *  - FRESH: a saved record nobody ever claimed cannot be in the log, so it is claimed (rename: one claimer) and
 *    appended without any lookup. This always makes progress inside the hook.
 *  - UNCERTAIN: a claim whose claimer died may already have been appended. Its event id is looked up ONCE for all of
 *    them (live log + archives newer than the earliest submission - 1 s); if that lookup cannot finish in the budget
 *    or a listed file is gone or unreadable, nothing uncertain is touched. `uncertain: false` skips them (the hook
 *    passes it when its budget is short; the background recovery started at session start passes a long budget).
 * Two identical events have two ids and are both written.
 */
function drainPending(clerkDir, logFile, budgetMs = 300, max = 20, opts = {}) {
  return drainPendingOnce(clerkDir, logFile, budgetMs, max, opts);
}
// A record written late makes every index generation started before now stale (recall-index refreshInBackground
// compares this time with the stamp's START time). Touched right after each append and when an id is found already
// logged, BEFORE the claim is dropped, so a process cut at any point leaves the mark (Uran, review of 50d2a1b9).
const markDirty = (clerkDir) => { try { fs.writeFileSync(path.join(clerkDir, 'recall.dirty'), String(Date.now()), { mode: 0o600 }); } catch { /* catches up later */ } };
function drainPendingOnce(clerkDir, logFile, budgetMs, max, { uncertain = true } = {}) {
  const until = Date.now() + budgetMs;
  const dir = path.join(clerkDir, PENDING);
  let names; try { names = fs.readdirSync(dir).sort(); } catch { return 0; }
  const fresh = [], unsure = [];
  for (const f of names) {
    const m = /^(\d+)-[0-9a-f-]+?\.json(?:\.(\d+)-[0-9a-f]+\.claim)?$/.exec(f);
    if (!m || (m[2] && alive(Number(m[2])))) continue;               // not ours, or a live claimer is on it
    (m[2] ? unsure : fresh).push({ f, at: Number(m[1]) });
  }
  let n = 0, done = 0;
  const take = (f) => {                                               // claim by rename; returns [claimedPath, line] or null
    const base = f.replace(/\.json\..*\.claim$/, '.json');
    const claimed = path.join(dir, `${base}.${markerName()}.claim`);
    try { fs.renameSync(path.join(dir, f), claimed); } catch { return null; }   // someone else got it
    try { return [claimed, fs.readFileSync(claimed, 'utf8')]; } catch { return null; }   // kept: reclaimed after we exit
  };
  for (const { f } of fresh) {
    if (done >= max || Date.now() >= until) return n;
    const t = take(f); if (!t) continue; done++;
    fs.appendFileSync(logFile, t[1], { mode: 0o600 }); n++; markDirty(clerkDir);
    drop(t[0]);                                                       // if this fails it becomes uncertain: the id check decides
  }
  if (!uncertain || !unsure.length) return n;
  const seen = loggedIds(clerkDir, Math.min(...unsure.map((u) => u.at)), until);
  if (!seen) return n;                                                // cannot tell: leave them for a later, longer try
  for (const { f } of unsure) {
    if (done >= max || Date.now() >= until) break;
    const t = take(f); if (!t) continue; done++;
    const eid = (/"clerk_eid":"([^"]+)"/.exec(t[1]) || [])[1];
    if (!eid) continue;
    if (!seen.has(eid)) { fs.appendFileSync(logFile, t[1], { mode: 0o600 }); seen.add(eid); n++; }
    markDirty(clerkDir);                                              // appended now, or by a claimer that died after it
    drop(t[0]);
  }
  return n;
}

/**
 * Background recovery of uncertain saved records (started at session start, never waited for): a long budget, under
 * this process's own writer marker, so no rotation renames while it looks the ids up.
 */
function recoverPending(clerkDir, budgetMs = 20000) {
  let mine; try { mine = publish(clerkDir, WRITERS); } catch { return 0; }
  try {
    const until = Date.now() + budgetMs;
    while (liveMarkers(clerkDir, ROTATING, null)) { if (Date.now() >= until) return 0; drop(mine); mine = null; nap(5); mine = publish(clerkDir, WRITERS); }
    return drainPending(clerkDir, path.join(clerkDir, 'observations.jsonl'), until - Date.now(), 200);
  } catch { return 0; } finally { if (mine) drop(mine); }
}
function recoverInBackground(clerkDir) {
  try {
    if (!fs.readdirSync(path.join(clerkDir, PENDING)).some((f) => f.endsWith('.claim'))) return false;
    const k = require('child_process').spawn(process.execPath, [__filename, '--recover', clerkDir],
      { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, CLERK_OFF: '1' } });
    k.unref(); return true;
  } catch { return false; }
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
      // Step back while a rotation is announced: a waiting writer must not hold its marker, or the rotation (which
      // waits for writer markers to clear) and the writers starve each other. Publish again and look again.
      drop(mine); mine = null;
      if (Date.now() >= until) return save();
      nap(3);
      try { mine = publish(clerkDir, WRITERS); } catch { return save(); }
    }
    fs.appendFileSync(logFile, JSON.stringify(record) + '\n', { mode: 0o600 });   // this event first, always
    try { drainPending(clerkDir, logFile, 300, 20, { uncertain: true }); } catch { /* optional here; the records stay saved */ }
  } finally { if (mine) drop(mine); }
  return logFile;
}

const OK = JSON.stringify({ continue: true, suppressOutput: true });

module.exports = { projectDir, clerkDirFor, isOff, appendRecord, whenNoWriters, asOnlyRotator, rotationInFlight, drainPending,
  recoverPending, recoverInBackground, liveMarkers, OK };

if (require.main === module && process.argv[2] === '--recover' && process.argv[3]) recoverPending(process.argv[3]);
