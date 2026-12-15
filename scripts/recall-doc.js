#!/usr/bin/env node
/**
 * CLERK — the searchable text of one record (moved here from recall-index.js in 1.3.4).
 *
 * Uran's review of cc9b3ddb, two ways the stored text changed the name being searched:
 * - A tool's arguments are stored as JSON, so a real line break before "GM1" is the two characters \n and the index
 *   saw "nGM1" (the full-text tokenizer and the whole-word test both glued the escape letter to the name). Every
 *   JSON escape that ends in a letter (\n \r \t \b \f \uXXXX) now gets a space after it; the JSON stays valid, the
 *   display (readable) is unchanged, and "\\n" (an escaped backslash, then a real n) is left alone.
 * - The 1500-character cut could stop inside a word: "GM10" cut to "GM1" became a different, complete name. A cut
 *   inside an identifier now drops that partial identifier.
 */
'use strict';
const { redact } = require('./redact');
const { headerOf } = require('./recall-planmeta');

const TEXT_MAX = 1500;          // chars of one record kept in the index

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
    text = headerOf(r) + spaceEscapes([r.summary, r.response || r.response_preview].filter(Boolean).join(' | ').slice(0, TEXT_MAX * 2));
  } else return null;
  text = cutWhole(redact(text.slice(0, TEXT_MAX * 3)).text, TEXT_MAX);
  return { text, ts: r.ts || '', session: r.session || '', tool: r.type === 'user_prompt' ? 'USER' : (r.tool || '?') };
}

module.exports = { docOf, spaceEscapes, cutWhole, TEXT_MAX };
