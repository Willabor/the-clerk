#!/usr/bin/env node
/**
 * CLERK — SessionStart Hook
 * Fires when a new session begins. Injects clerk status + recent context.
 * Creates the clerk database (JSONL files) if it doesn't exist.
 * Auto-rotates when file exceeds MAX_SIZE_MB.
 */

const fs = require('fs');
const path = require('path');

const { clerkDirFor, projectDir } = require('./common');
const { maybeRotate, compressOld, archiveRecords, readLog, parseLines } = require('./rotate');

function getFileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

// buildRotationSummary / autoRotate moved to rotate.js (v1.2: also called from capture, gzip archives).

function readTail(filePath, bytes) {
  // Read only the last N bytes of the file — efficient for large files
  try {
    if (!fs.existsSync(filePath)) return '';
    const stat = fs.statSync(filePath);
    const readSize = Math.min(bytes, stat.size);
    const fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(readSize);
    fs.readSync(fd, buffer, 0, readSize, stat.size - readSize);
    fs.closeSync(fd);
    return buffer.toString('utf-8');
  } catch {
    return '';
  }
}

function readLastRecords(filePath, maxRecords) {
  try {
    // Read last 64KB — enough for ~150 records
    const tail = readTail(filePath, 64 * 1024);
    if (!tail) return [];
    const lines = tail.split('\n').filter(l => l.trim());
    // First line might be partial — skip it
    const safeLines = lines.length > 1 ? lines.slice(1) : lines;
    return safeLines.slice(-maxRecords).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

function getQuickStats(filePath) {
  // Approximate stats without reading entire file
  try {
    if (!fs.existsSync(filePath)) return { records: 0, sessions: 0 };
    const size = getFileSize(filePath);

    // For small files (<1MB), count exactly
    if (size < 1024 * 1024) {
      const content = fs.readFileSync(filePath, 'utf-8').trim();
      if (!content) return { records: 0, sessions: 0 };
      const lines = content.split('\n');
      const sessionIds = new Set();
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          if (obj.session) sessionIds.add(obj.session);
        } catch {}
      }
      return { records: lines.length, sessions: sessionIds.size };
    }

    // For large files, estimate records from file size and count sessions from tail
    const avgRecordSize = 460; // bytes, measured from real data
    const estimatedRecords = Math.round(size / avgRecordSize);

    // Count sessions from last 200KB (covers many sessions)
    const tail = readTail(filePath, 200 * 1024);
    const tailLines = tail.split('\n').filter(l => l.trim());
    const sessionIds = new Set();
    for (const line of tailLines) {
      try {
        const obj = JSON.parse(line);
        if (obj.session) sessionIds.add(obj.session);
      } catch {}
    }

    return { records: estimatedRecords, sessions: sessionIds.size, estimated: true };
  } catch {
    return { records: 0, sessions: 0 };
  }
}

function getLatestArchive(clerkDir) {
  try {
    const files = fs.readdirSync(clerkDir)
      .filter(f => /^observations_archive_.*\.jsonl(\.gz)?$/.test(f))
      .sort()
      .reverse();
    if (files.length === 0) return null;
    return path.join(clerkDir, files[0]);
  } catch {
    return null;
  }
}

function formatObservation(obs) {
  const time = obs.ts ? new Date(obs.ts).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }) : '??:??';
  if (obs.type === 'user_prompt') {
    return `- [${time}] **You** — ${(obs.message || '').slice(0, 100)}`;
  }
  return `- [${time}] **${obs.tool}** — ${obs.summary || ''}`;
}

async function main() {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());

    const { session_id, cwd } = input;
    const clerkDir = clerkDirFor(input);   // the project's log, not the shell's folder (common.js)
    const logFile = path.join(clerkDir, 'observations.jsonl');

    // Check for DISABLED flag
    if (fs.existsSync(path.join(clerkDir, 'DISABLED'))) {
      process.stdout.write(JSON.stringify({ continue: true, suppressOutput: true }));
      process.exit(0);
    }

    // Check for CLERK_OFF env variable
    if (process.env.CLERK_OFF === '1') {
      process.stdout.write(JSON.stringify({ continue: true, suppressOutput: true }));
      process.exit(0);
    }

    // Ensure clerk directory exists
    fs.mkdirSync(clerkDir, { recursive: true });

    // Auto-rotate if file is too large
    maybeRotate(clerkDir);
    compressOld(clerkDir);   // gzip plain archives left by v1.0/1.1, a few per start
    try { require('./common').recoverInBackground(clerkDir); } catch { /* saved records wait for the next writer */ }   // the log itself, not recall
    // v1.3 recall: bring the search index up to date in the background (never waited for; no-op on old Node).
    if (process.env.CLERK_RECALL !== '0') {   // the opt-out stops indexing too, not only the hint (Uran A5)
      try { require('./recall').refreshInBackground(clerkDir, 0); } catch { /* recall is optional */ }
    }
    // v1.3 auto-update: once a day, in the background, only when update.json exists. Never waited for.
    try { require('./update').checkInBackground(); } catch { /* updates are optional */ }

    // Record session start
    const sessionRecord = {
      type: 'session_start',
      ts: new Date().toISOString(),
      session: session_id,
      cwd: cwd
    };
    require('./common').appendRecord(clerkDir, sessionRecord);   // the shared append guard (Uran, review of c3eb57f3)

    // Gather stats (efficiently — no full file read for large files)
    const stats = getQuickStats(logFile);

    // Add archived records to total count (real counts from archives.json, v1.2)
    const arch = archiveRecords(clerkDir);
    if (arch) { stats.records += arch; stats.estimated = true; }

    // Get recent observations (reads only last 64KB)
    let recentObs = readLastRecords(logFile, 30)
      .filter(o => o.type === 'observation' || o.type === 'user_prompt')
      .slice(-15);

    // If current file has few records (just rotated), also check most recent archive
    if (recentObs.length < 5) {
      const latestArchive = getLatestArchive(clerkDir);
      if (latestArchive) {
        const archiveObs = (latestArchive.endsWith('.gz') ? parseLines(readLog(latestArchive)).slice(-30) : readLastRecords(latestArchive, 30))
          .filter(o => o.type === 'observation' || o.type === 'user_prompt')
          .slice(-15);
        // Prepend archive observations, then append current
        recentObs = [...archiveObs.slice(-(15 - recentObs.length)), ...recentObs];
      }
    }

    // Get project folder name
    const projectName = path.basename(projectDir(input));

    // Build context injection
    const approx = stats.estimated ? '~' : '';
    let context = `[CLERK] Online | Project: ${projectName} | ${approx}${stats.records} records across ${approx}${stats.sessions} sessions\n`;

    if (recentObs.length > 0) {
      // Find the last session's observations
      const lastSessionId = recentObs[recentObs.length - 1].session;
      const lastSessionObs = recentObs.filter(o => o.session === lastSessionId);

      if (lastSessionObs.length > 0 && lastSessionId !== session_id) {
        const lastDate = lastSessionObs[0].ts
          ? new Date(lastSessionObs[0].ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
          : 'unknown';
        context += `Last session (${lastDate}):\n`;
        for (const obs of lastSessionObs.slice(-10)) {
          context += formatObservation(obs) + '\n';
        }
      }
    }

    // Check for rotation summary (first record after rotation)
    const allRecent = readLastRecords(logFile, 5);
    const rotationSummary = allRecent.find(r => r.type === 'rotation_summary');
    if (rotationSummary) {
      context += `\nPrevious archive (${rotationSummary.period}):\n`;
      context += `- ${rotationSummary.total_sessions} sessions, ${rotationSummary.total_observations} observations, ${rotationSummary.total_prompts} user messages\n`;
      if (rotationSummary.top_files && rotationSummary.top_files.length > 0) {
        context += `- Most-touched files: ${rotationSummary.top_files.slice(0, 5).join(', ')}\n`;
      }
      if (rotationSummary.recent_work && rotationSummary.recent_work.length > 0) {
        context += `- Recent work: ${rotationSummary.recent_work.join(' | ')}\n`;
      }
    }

    // v1.3: tell the agent its past work is searchable (the per-message hook only shows the top 5).
    context += `Past work: node ${__dirname.replace(/\\/g, '/')}/recall.js <words> (also --skills). Run it before scoping or online research.\n`;

    if (stats.records <= 1 && !rotationSummary) {
      context = `[CLERK] Online | Project: ${projectName} | First session — recording started\n`;
    }

    const response = {
      continue: true,
      suppressOutput: true,
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: context
      }
    };

    process.stdout.write(JSON.stringify(response));
  } catch (err) {
    // On any error, don't block — just skip injection
    process.stdout.write(JSON.stringify({ continue: true, suppressOutput: true }));
  }
  process.exit(0);
}

main();
