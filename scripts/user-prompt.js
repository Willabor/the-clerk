#!/usr/bin/env node
/**
 * CLERK — UserPromptSubmit Hook
 * Fires when the user submits a message. Records it to the log.
 * Never blocks, never interferes.
 */

const fs = require('fs');
const path = require('path');
const { redact } = require('./redact');
const { clerkDirFor, appendRecord } = require('./common');

/**
 * What the message is ABOUT. A plain prompt is itself. A background-task notification (how a doorbell agent is
 * woken) carries no words of its own: the message is in the task's output file, so read the end of that file.
 */
function messageText(msg) {
  const m = String(msg || '');
  if (!/<task-notification>/.test(m)) return m;
  const file = (/<output-file>([^<]+)<\/output-file>/.exec(m) || [])[1];
  let tail = '';
  if (file) {
    try {
      const st = fs.statSync(file.trim());
      const n = Math.min(st.size, 4096);
      const fd = fs.openSync(file.trim(), 'r');
      const buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, st.size - n);
      fs.closeSync(fd);
      tail = buf.toString('utf8');
    } catch { tail = ''; }
  }
  // Only a doorbell WAKE is a message from someone. Any other finished background task (a build, a test run) is
  // the agent's own work in progress: searching its output gave pure noise (seen on the first real use, 2026-12-13).
  const wakes = tail.match(/"wake":"[^\n]*/g) || [];
  return wakes.map((w) => w.replace(/^"wake":"/, '').replace(/"\s*$/, '')).join('\n');
}

// Skip the last 3 hours: that work is still in the agent's context. (Not "skip this session": one Claude Code
// session can run for months through compactions; ChatDev's did.)
const RECENT_MS = 3 * 3600 * 1000;

function recallContext(clerkDir, userMessage) {
  const recall = require('./recall');
  recall.refreshInBackground(clerkDir);           // keeps the index fresh; never waited for
  const all = recall.query(clerkDir, messageText(userMessage), { limit: 12, before: new Date(Date.now() - RECENT_MS).toISOString() });
  // A message that names a day ("what did we do on July 18?") gets that day's requests, not a word search.
  const dates = require('./recall-dates');
  const day = dates.parseDay(messageText(userMessage));
  const dayRows = day ? dates.dayRecall(clerkDir, day, { limit: 8 }) : [];
  if (dayRows.length) {
    return `[CLERK RECALL] Your work on ${day} (UTC), ${dayRows.length} of ${dayRows[0].total} request(s) from your Clerk log `
      + `(pointers to CHECK; all of them: node ~/.claude/clerk/scripts/recall-dates.js ${day}):\n`
      + dayRows.map((h) => dates.fmtDay(h)).join('\n');
  }
  const skillHits = all.filter((h) => h.tool === 'SKILL').slice(0, 2);
  const past = all.filter((h) => h.tool !== 'SKILL').slice(0, 5);
  if (!skillHits.length && !past.length) return '';
  let out = '[CLERK RECALL] From your own Clerk log and skills (dated pointers to CHECK, not facts; more: '
    + 'node ~/.claude/clerk/scripts/recall.js <words>, --skills):';
  if (skillHits.length) out += '\nSkills you have for this:\n' + skillHits.map((h) => recall.fmtHit(h)).join('\n');
  if (past.length) out += '\nYour past work on this:\n' + past.map((h) => recall.fmtHit(h)).join('\n');
  return out;
}

async function main() {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());

    const { session_id, cwd } = input;
    const clerkDir = clerkDirFor(input);   // the project's log, not the shell's folder (common.js)

    // Check for DISABLED flag or CLERK_OFF env
    if (fs.existsSync(path.join(clerkDir, 'DISABLED')) || process.env.CLERK_OFF === '1') {
      process.stdout.write(JSON.stringify({ continue: true, suppressOutput: true }));
      process.exit(0);
    }

    // Ensure clerk directory exists
    fs.mkdirSync(clerkDir, { recursive: true });

    // Extract user message — it comes in input.prompt or input.user_prompt
    const userMessage = input.prompt || input.user_prompt || input.content || '';

    // Full message, redacted. People paste credentials into chat — that is precisely how a
    // Cloudflare tunnel token reached this project's log on 2026-08-17 — so the prompt stream is
    // no safer than the command stream and gets the same treatment.
    const { text, redactions } = redact(userMessage);

    const record = {
      type: 'user_prompt',
      ts: new Date().toISOString(),
      session: session_id,
      message: text
    };
    if (redactions.length) record.redacted = [...new Set(redactions)];

    appendRecord(clerkDir, record);

    // v1.3 recall: put the agent's best past hits in front of it BEFORE it starts. Never blocks: any failure,
    // a missing index or an old Node gives no context at all.
    let context = '';
    if (process.env.CLERK_RECALL !== '0') {
      try { context = recallContext(clerkDir, userMessage); } catch { context = ''; }
    }
    if (context) {
      process.stdout.write(JSON.stringify({ continue: true,
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context } }));
    } else {
      process.stdout.write(JSON.stringify({ continue: true, suppressOutput: true }));
    }
  } catch {
    process.stdout.write(JSON.stringify({ continue: true, suppressOutput: true }));
  }
  process.exit(0);
}

main();
