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

// Recall is optional: it runs in a child process that is killed after RECALL_BUDGET_MS, so a busy index or a
// slow search can never hold the turn (Uran A1). The hook's own timeout (seconds, hooks.js) is the outer limit.
const RECALL_BUDGET_MS = 1500;
const HOOK_START = Date.now();const HOOK_BUDGET_MS = 4000;   // under the registered 5 s, with room for start-up and the answerfunction recallContext(clerkDir, userMessage) {  // The hint gets only the time this hook has left (Uran, review of a0e6b94f): the append may have waited.  const left = HOOK_BUDGET_MS - (Date.now() - HOOK_START);  const budget = Math.min(Number(process.env.CLERK_RECALL_BUDGET_MS) || RECALL_BUDGET_MS, left);  if (budget < 100) return '';
  const { spawnSync } = require('child_process');
  const r = spawnSync(process.execPath, [path.join(__dirname, 'recall-hint.js')], { input: JSON.stringify({ clerkDir, message: userMessage }),
    encoding: 'utf8', timeout: budget, windowsHide: true, env: { ...process.env, CLERK_OFF: '1' } });
  return r.status === 0 ? String(r.stdout || '') : '';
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
