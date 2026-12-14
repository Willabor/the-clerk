/**
 * CLERK — recall by DATE (v1.3). Word search cannot answer "what did we do on July 18?": a date is not a word in
 * the records, it is their timestamp. This finds a day named in a message and lists that day's requests, each with
 * what the agent reported back (its episode), straight from the index. Days are UTC, like the log.
 * Found on the first real use (2026-12-13): Willabor asked for July 18 and the word search returned noise.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad = (n) => String(n).padStart(2, '0');

function valid(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/**
 * The day a message names, as 'YYYY-MM-DD', or ''. Accepts 2026-07-18, "July 18 2026", "July 18, 2026",
 * "18 July", "Jul 18th", "on July 18 of 2026". Without a year: the latest such day that is not in the future.
 */
function parseDay(text, now = new Date()) {
  const s = String(text || '').toLowerCase();
  // A date inside a file name or path (jenny-clean-2026-12-13.bundle) is not a question about that day.
  let m = /(?<![\w./-])(20\d\d)-(\d\d)-(\d\d)(?![\w./-])/.exec(s);
  if (m && valid(+m[1], +m[2], +m[3])) return `${m[1]}-${m[2]}-${m[3]}`;
  // Real month names and abbreviations only: "market 18 items" is not March 18, "maybe 12" is not May 12.
  const mon = '(january|february|march|april|may|june|july|august|september|october|november|december|'
    + 'jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)\\.?(?![a-z])';
  const yr = '(?:,?\\s*(?:of\\s+)?(20\\d\\d))?';
  let month, day, year;
  if ((m = new RegExp(`\\b${mon}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b${yr}`).exec(s))) [, month, day, year] = m;
  else if ((m = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${mon}${yr}`).exec(s))) [, day, month, year] = m;
  else return '';
  const mo = MONTHS.indexOf(month.slice(0, 3)) + 1;
  const d = Number(day);
  if (year) return valid(Number(year), mo, d) ? `${year}-${pad(mo)}-${pad(d)}` : '';
  // No year: the latest such day that is not in the future (February 29 looks back to the last leap year).
  for (let y = now.getUTCFullYear(), i = 0; i < 9; y--, i++) {
    if (valid(y, mo, d) && Date.UTC(y, mo - 1, d) <= now.getTime()) return `${y}-${pad(mo)}-${pad(d)}`;
  }
  return '';
}

/** That day's requests (oldest first) with each request's reported outcome. [] without node:sqlite or an index. */
function dayRecall(clerkDir, day, { limit = 8 } = {}) {
  if (!/^\d{4}-\d\d-\d\d$/.test(day)) return [];
  let db;
  try {
    db = require('./recall-index').openReader(clerkDir);
    if (!db) return [];
    const rows = db.prepare(`SELECT h.text, h.ts, h.tool, h.ep, e.told FROM hits h LEFT JOIN episodes e ON e.ep = h.ep
      WHERE h.tool = 'USER' AND h.ts >= ? AND h.ts < ? ORDER BY h.ts`).all(day, day + 'T99');
    // Spread over the day rather than the first N: a day's story has a morning and an evening.
    const pick = rows.length <= limit ? rows : Array.from({ length: limit }, (_, i) => rows[Math.floor(i * rows.length / limit)]);
    const { redact } = require('./redact');
    return pick.map((r) => ({ text: redact(r.text).text, ts: r.ts, tool: 'USER', told: r.told ? redact(r.told).text : '', total: rows.length }));
  } catch { return []; } finally { try { db && db.close(); } catch { /* closed */ } }
}

/** One line per request: "- HH:MM asked: ... -> told: ...". */
function fmtDay(h, max = 160) {
  const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').replace(/^USER:\s*/, '').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
  return `- ${h.ts.slice(11, 16)} asked: "${cut(h.text, max)}"` + (h.told ? ` -> told: "${cut(h.told, max)}"` : '');
}

if (require.main === module) {
  // node recall-dates.js <text naming a day> [--dir <clerk dir>] [-n <count>]
  const a = process.argv.slice(2); let dir = ''; let n = 20; const words = [];
  for (let i = 0; i < a.length; i++) { if (a[i] === '--dir') dir = a[++i]; else if (a[i] === '-n') n = Number(a[++i]) || 20; else words.push(a[i]); }
  const day = parseDay(words.join(' '));
  if (!day) { console.error('no day found in: ' + words.join(' ')); process.exit(2); }
  const rows = dayRecall(dir || require('./common').clerkDirFor({ cwd: process.cwd() }), day, { limit: n });
  rows.forEach((h) => console.log(fmtDay(h, 300)));
  console.log(`\n${day} (UTC): ${rows.length ? rows[0].total : 0} request(s), ${rows.length} shown`);
  process.exit(rows.length ? 0 : 1);
}

module.exports = { parseDay, dayRecall, fmtDay };
