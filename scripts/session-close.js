#!/usr/bin/env node
/**
 * CLERK — SessionEnd Hook (v1.2). Fires once when a session really ends (exit, clear, logout...).
 * Records `session_end` with Claude Code's reason. A session killed hard (power cut, killed process)
 * gets no record: absence of a session_end means "end not seen", not "still running".
 */
const fs = require('fs');
const { clerkDirFor, isOff, appendRecord, OK } = require('./common');

async function main() {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    const clerkDir = clerkDirFor(input);
    if (!isOff(clerkDir) && fs.existsSync(clerkDir)) {
      const rec = { type: 'session_end', ts: new Date().toISOString(), session: input.session_id };
      if (input.reason) rec.reason = String(input.reason);
      appendRecord(clerkDir, rec);
    }
  } catch { /* never fail */ }
  process.stdout.write(OK);
  process.exit(0);
}

main();
