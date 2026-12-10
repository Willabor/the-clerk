#!/usr/bin/env node
/**
 * CLERK — Stop Hook (file name kept so existing settings.json entries keep working).
 * Claude Code fires Stop at the end of EVERY REPLY, not at the end of a session. v1.0/1.1 wrote
 * `session_end` here, so one session showed hundreds of "ends". v1.2 writes `turn_end`; the real
 * `session_end` comes from the SessionEnd hook (session-close.js).
 */
const fs = require('fs');
const { clerkDirFor, isOff, appendRecord, OK } = require('./common');

async function main() {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    const clerkDir = clerkDirFor(input);
    // Only write if the clerk dir exists (a Stop never creates it).
    if (!isOff(clerkDir) && fs.existsSync(clerkDir)) {
      appendRecord(clerkDir, { type: 'turn_end', ts: new Date().toISOString(), session: input.session_id });
    }
  } catch { /* never fail */ }
  process.stdout.write(OK);
  process.exit(0);
}

main();
