#!/usr/bin/env node
/**
 * CLERK — the searchable text of one record (moved here from recall-index.js in 1.3.4).
 *
 * Uran's review of cc9b3ddb, two ways the stored text changed the name being searched:
 * - MCP arguments and object responses are stored as JSON, so a real line break before "GM1" is the two characters
 *   \n and the index saw "nGM1" (the full-text tokenizer and the whole-word test both glued the escape letter to the
 *   name). Inside a value that IS JSON, every escape that ends in a letter (\n \r \t \b \f \uXXXX) gets a space
 *   after it; the JSON stays valid and "\\n" (an escaped backslash, then a real n) is left alone.
 *   Plain text is NEVER changed (Uran, review of dd5e08fa): capture.js stores Read/Edit/Bash/SendMessage summaries and
 *   string responses verbatim, and in C:\nex-mm2\tools a backslash is a backslash. Summary and response are handled
 *   separately: the summary's JSON is the part after "mcp <server>.<method>: " (or the whole summary of an unknown
 *   tool), the response is JSON only if it parses as an object or array.
 * - The 1500-character cut could stop inside a word: "GM10" cut to "GM1" became a different, complete name. A cut
 *   inside an identifier now drops that partial identifier.
 */
'use strict';
const { redact } = require('./redact');
const { headerOf, isPlanWrite } = require('./recall-planmeta');

const TEXT_MAX = 1500;          // chars of one record kept in the index

const PARSE_MAX = 512 * 1024;   // a larger value is judged by its shape ({...} / [...]) instead of a full parse
/** True when s is a JSON object or array (the forms capture.js writes with JSON.stringify). */
function isJsonValue(s) {
  const t = String(s).trim();
  if (!/^[[{]/.test(t) || !/[\]}]$/.test(t)) return false;
  if (t.length > PARSE_MAX) return true;
  try { const v = JSON.parse(t); return v !== null && typeof v === 'object'; } catch { return false; }
}
/** The summary as indexed: its JSON part with spaced escapes, everything else literal. A channel plan write drops its
 *  ignored `to` (Spike Chat ignores it, so it is not a search term either). */
function summaryText(r) {
  const s = String(r.summary || '');
  const m = /^(mcp [^:\s]+: )([[{][\s\S]*)$/.exec(s);
  const [pre, body] = m ? [m[1], m[2]] : ['', s];
  if (!isJsonValue(body)) return s;
  let json = body;
  if (isPlanWrite(r.tool)) {
    try { const a = JSON.parse(body); if (a && typeof a.channel === 'string' && a.channel.trim() && 'to' in a) { delete a.to; json = JSON.stringify(a); } } catch { /* keep */ }
  }
  return pre + spaceEscapes(json);
}
function responseText(r) {
  const s = String(r.response || r.response_preview || '');
  return isJsonValue(s) ? spaceEscapes(s) : s;
}

/** A space after every JSON escape that ends in a letter (left to right, so an escaped backslash is skipped). */
function spaceEscapes(s) {
  return String(s).replace(/\\(\\|"|\/|[nrtbf]|u[0-9a-fA-F]{4})/g, (m, e) => (e === '\\' || e === '"' || e === '/' ? m : m + ' '));
}

const IDCHAR = /[A-Za-z0-9_]/;
/** At most `max` characters, never ending in part of an identifier that the cut split. */
function cutWhole(s, max) {
  if (s.length <= max) return s;
  const next = s[max], prev = s[max - 1];
  const split = IDCHAR.test(next) ? IDCHAR.test(prev) || /[.-]/.test(prev)
    : /[.-]/.test(next) && IDCHAR.test(s[max + 1] || '') && IDCHAR.test(prev);
  const t = s.slice(0, max);
  return split ? t.replace(/[A-Za-z0-9_.-]+$/, '') : t;
}

/** The searchable text of one record, or null for records worth nothing (notifications, markers). */
function docOf(r) {
  if (!r || typeof r !== 'object') return null;
  let text;
  if (r.type === 'user_prompt') {
    const m = String(r.message || '');
    if (/^\s*<task-notification>/.test(m) || !m.trim()) return null;
    text = 'USER: ' + m;
  } else if (r.type === 'observation') {
    // A write_plan record starts with its plan header, read from the WHOLE record (recall-planmeta.js).
    text = headerOf(r) + [summaryText(r), responseText(r)].filter(Boolean).join(' | ').slice(0, TEXT_MAX * 2);
  } else return null;
  text = cutWhole(redact(text.slice(0, TEXT_MAX * 3)).text, TEXT_MAX);
  return { text, ts: r.ts || '', session: r.session || '', tool: r.type === 'user_prompt' ? 'USER' : (r.tool || '?') };
}

module.exports = { docOf, spaceEscapes, cutWhole, isJsonValue, TEXT_MAX };
