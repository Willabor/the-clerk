/**
 * CLERK — rotation + compression (v1.2).
 *
 * v1.0/1.1 rotated only in SessionStart, and agents run one session for days, so the live file grew far past
 * 10 MB. Archives were plain JSONL kept forever (528 MB in one project, 180 MB for one agent, 2026-12-10).
 * Now:
 *   - maybeRotate() runs from SessionStart AND from the capture hook (a stat per call; rotation is rare).
 *   - one process rotates at a time (exclusive lock file, stale after 10 min).
 *   - the archive is gzipped and the gzip is READ BACK and compared before the plain copy is removed.
 *     Nothing is pruned: old archives are kept, only smaller (JSONL compresses about 8x).
 *   - archives.json records each archive's record count, so the SessionStart total stays an estimate
 *     from real counts instead of from compressed sizes.
 *   - compressOld() gzips plain archives left by older versions, a few per session start.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const MAX_SIZE_BYTES = Number(process.env.CLERK_MAX_BYTES) || 10 * 1024 * 1024;
const LOCK_STALE_MS = 10 * 60 * 1000;

function size(f) { try { return fs.statSync(f).size; } catch { return 0; } }

function parseLines(text) {
  return text.split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

/** Read an archive or log, plain or .gz, as text. */
function readLog(file) {
  const buf = fs.readFileSync(file);
  return (file.endsWith('.gz') ? zlib.gunzipSync(buf) : buf).toString('utf-8');
}

function buildRotationSummary(records) {
  const sessionIds = new Set(); const filesTouched = {}; const toolCounts = {};
  let firstTs = null, lastTs = null, userPrompts = 0, observations = 0;
  for (const r of records) {
    if (r.session) sessionIds.add(r.session);
    if (r.ts) { if (!firstTs || r.ts < firstTs) firstTs = r.ts; if (!lastTs || r.ts > lastTs) lastTs = r.ts; }
    if (r.type === 'observation') {
      observations++;
      if (r.tool) toolCounts[r.tool] = (toolCounts[r.tool] || 0) + 1;
      for (const f of r.files || []) { const n = path.basename(f); filesTouched[n] = (filesTouched[n] || 0) + 1; }
    }
    if (r.type === 'user_prompt') userPrompts++;
  }
  const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, c]) => `${k} (${c}x)`);
  const day = (ts) => (ts ? new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'unknown');
  return {
    type: 'rotation_summary', ts: new Date().toISOString(), period: `${day(firstTs)} — ${day(lastTs)}`,
    total_sessions: sessionIds.size, total_observations: observations, total_prompts: userPrompts,
    top_files: top(filesTouched, 10), top_tools: top(toolCounts, 5),
    recent_work: records.filter((r) => r.type === 'user_prompt' && r.message).slice(-5).map((r) => r.message.slice(0, 100)),
  };
}

function readIndex(clerkDir) {
  try { return JSON.parse(fs.readFileSync(path.join(clerkDir, 'archives.json'), 'utf-8')); } catch { return {}; }
}
function writeIndex(clerkDir, idx) {
  const f = path.join(clerkDir, 'archives.json');
  fs.writeFileSync(f + '.tmp', JSON.stringify(idx, null, 1) + '\n', { mode: 0o600 });
  fs.renameSync(f + '.tmp', f);
}

function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

/**
 * Wait until no writer is still adding to `file`. A hook that opened observations.jsonl just BEFORE the rename
 * writes into the renamed archive just AFTER it (Windows CI, 2026-12-10: 47 of 48 records kept). The file must
 * hold the same size for SETTLE_MS before it is read.
 */
const SETTLE_MS = 150;
function settle(file, maxWaitMs = 3000) {
  let last = size(file);
  for (let waited = 0; waited < maxWaitMs; waited += SETTLE_MS) {
    sleepMs(SETTLE_MS);
    const now = size(file);
    if (now === last) return;
    last = now;
  }
}

/** gzip `plain` to `plain + '.gz'`, prove the copy, then remove the plain file. Returns the .gz path or null. */
function compressFile(plain) {
  const gz = plain + '.gz';
  const part = gz + '.partial';
  const raw = fs.readFileSync(plain);
  fs.writeFileSync(part, zlib.gzipSync(raw, { level: 6 }), { mode: 0o600 });
  const back = zlib.gunzipSync(fs.readFileSync(part));
  if (!back.equals(raw)) { fs.unlinkSync(part); return null; }   // never remove the plain copy on a bad read-back
  if (size(plain) !== raw.length) { fs.unlinkSync(part); return null; }   // a late write arrived: keep the plain file
  fs.renameSync(part, gz);
  fs.unlinkSync(plain);
  return gz;
}

function withLock(clerkDir, fn) {
  const lock = path.join(clerkDir, '.rotate.lock');
  let fd;
  try { fd = fs.openSync(lock, 'wx'); }
  catch {
    try { if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.unlinkSync(lock); } catch { /* gone */ }
    return false;   // someone else is rotating; the next call retries
  }
  try { return fn(); }
  finally { try { fs.closeSync(fd); fs.unlinkSync(lock); } catch { /* best effort */ } }
}

/** Rotate observations.jsonl when it passes the limit. Returns the new archive path, or false. */
function maybeRotate(clerkDir, maxBytes = MAX_SIZE_BYTES) {
  const logFile = path.join(clerkDir, 'observations.jsonl');
  if (size(logFile) < maxBytes) return false;
  return withLock(clerkDir, () => {
    if (size(logFile) < maxBytes) return false;   // rotated by another process meanwhile
    const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    let n = 0, archive;
    do {
      archive = path.join(clerkDir, `observations_archive_${date}${n ? '_' + n : ''}.jsonl`);
      n++;
    } while (fs.existsSync(archive) || fs.existsSync(archive + '.gz'));
    // The rename waits for any append in progress and blocks new ones for that instant only; if a writer holds the
    // guard longer, rotation defers to the next call (settle and compression stay outside the guard).
    let moved = false;
    const g = require('./common').withAppendGuard(clerkDir, () => { try { fs.renameSync(logFile, archive); moved = true; } catch { /* busy on Windows */ } }, 200);
    if (!g.held || !moved) return false;   // retry next call
    settle(archive);
    const records = parseLines(fs.readFileSync(archive, 'utf-8'));
    // The summary append creates the new live file itself: a capture may already have created it after the rename,
    // and a truncating "write empty" would erase that record (Uran, review of c3eb57f3).
    fs.appendFileSync(logFile, JSON.stringify(buildRotationSummary(records)) + '\n', { mode: 0o600 });
    const gz = compressFile(archive);
    const idx = readIndex(clerkDir);
    idx[path.basename(gz || archive)] = records.length;
    writeIndex(clerkDir, idx);
    return gz || archive;
  });
}

/** gzip up to `max` plain archives from older versions. Returns how many were compressed. */
function compressOld(clerkDir, max = 3) {
  let done = 0;
  try {
    const plain = fs.readdirSync(clerkDir).filter((f) => /^observations_archive_.*\.jsonl$/.test(f)).sort();
    if (!plain.length) return 0;
    withLock(clerkDir, () => {
      const idx = readIndex(clerkDir);
      for (const f of plain.slice(0, max)) {
        const full = path.join(clerkDir, f);
        const count = parseLines(fs.readFileSync(full, 'utf-8')).length;
        const gz = compressFile(full);
        if (gz) { idx[path.basename(gz)] = count; done++; }
      }
      writeIndex(clerkDir, idx);
    });
  } catch { /* never block a session start */ }
  return done;
}

/** Estimated record count of all archives: real counts from archives.json, size/460 for anything not listed. */
function archiveRecords(clerkDir) {
  const idx = readIndex(clerkDir);
  let total = 0;
  try {
    for (const f of fs.readdirSync(clerkDir)) {
      if (!/^observations_archive_.*\.jsonl(\.gz)?$/.test(f)) continue;
      total += idx[f] != null ? idx[f] : Math.round(size(path.join(clerkDir, f)) / (f.endsWith('.gz') ? 60 : 460));
    }
  } catch { /* empty */ }
  return total;
}

module.exports = { maybeRotate, compressOld, compressFile, archiveRecords, readLog, parseLines, buildRotationSummary, MAX_SIZE_BYTES };
