#!/usr/bin/env node
/**
 * CLERK — the recall hint for one prompt (v1.3), run by user-prompt.js as a child process under a time budget.
 * stdin: {"clerkDir": "...", "message": "..."}; stdout: the hint text (empty = no hint). Exit 0 always on a normal
 * answer; the parent treats anything else, or a timeout, as "no hint".
 */
'use strict';
const fs = require('fs');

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
  const text = messageText(userMessage);
  // A message that names a day ("what did we do on July 18?") gets that day's requests, not a word search.
  // The date is checked FIRST: a day list makes the (slower) word search unnecessary.
  const dates = require('./recall-dates');
  const day = dates.parseDay(text);
  const dayRows = day ? dates.dayRecall(clerkDir, day, { limit: 8 }) : [];
  if (dayRows.length) {
    return `[CLERK RECALL] Your work on ${day} (UTC), ${dayRows.length} of ${dayRows[0].total} request(s) from your Clerk log `
      + `(pointers to CHECK; all of them: node ~/.claude/clerk/scripts/recall-dates.js ${day}):\n`
      + dayRows.map((h) => dates.fmtDay(h)).join('\n');
  }
  const all = recall.query(clerkDir, text, { limit: 12, before: new Date(Date.now() - RECENT_MS).toISOString() });
  const skillHits = all.filter((h) => h.tool === 'SKILL').slice(0, 2);
  const past = all.filter((h) => h.tool !== 'SKILL').slice(0, 5);
  if (!skillHits.length && !past.length) return '';
  let out = '[CLERK RECALL] From your own Clerk log and skills (dated pointers to CHECK, not facts; more: '
    + 'node ~/.claude/clerk/scripts/recall.js <words>, --skills):';
  if (skillHits.length) out += '\nSkills you have for this:\n' + skillHits.map((h) => recall.fmtHit(h)).join('\n');
  if (past.length) out += '\nYour past work on this:\n' + past.map((h) => recall.fmtHit(h)).join('\n');
  return out;
}

if (require.main === module) {
  let s = '';
  process.stdin.on('data', (c) => { s += c; }).on('end', () => {
    let out = '';
    try { const j = JSON.parse(s); out = recallContext(j.clerkDir, j.message); } catch { out = ''; }
    process.stdout.write(out);
    process.exit(0);
  });
}

module.exports = { messageText, recallContext };
