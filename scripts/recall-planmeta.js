#!/usr/bin/env node
/**
 * CLERK — what a write_plan record IS, read from the complete record at index time (v1.3.4).
 *
 * Uran's review of ce91a67b: the plan, room and DM recipient were read back from the index text, which keeps only the
 * first 1500 characters, so a body written before the slug hid the plan, a body between them lost the room, two DM
 * recipients collapsed into one, and a failed (conflict) write counted as a save. Here the structured arguments and
 * the result are read from the whole (already redacted) record, and docOf() puts one short header line FIRST in the
 * indexed text, so the text limit can never cut it:
 *   PLANWRITEOK {"p":"ops","c":"dispatch","t":"","s":"store-computers-cleanup"}
 *   PLANWRITEFAILED {...}      (an explicit error, or no success answer: never history)
 */
'use strict';
const crypto = require('crypto');

// Identity fields up to this size are kept whole (supported size); a longer one is never shown, because a shortened
// slug is not a name read_plan can be called with (Uran, review of cc9b3ddb).
const FIELD_MAX = 200;

/** Spike Chat's own room/slug canonical form (store-plans.mjs planSlug): Desktop-Setup is saved as desktop-setup. */
const canon = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');

/** The exact MCP method write_plan, on any server: mcp__<server>__write_plan (not preview_write_plan, not writexplan). */
function isPlanWrite(tool) {
  const parts = String(tool || '').split('__');
  return parts.length >= 3 && parts[0] === 'mcp' && parts[1] !== '' && parts.slice(2).join('__') === 'write_plan';
}

/** The tool's answer as text, and whether it said it failed (MCP isError). */
function answerOf(response) {
  let v = response;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return { text: v, isError: false }; } }
  const content = Array.isArray(v) ? v : (v && Array.isArray(v.content) ? v.content : []);
  const text = content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('\n');
  return { text, isError: !!(v && !Array.isArray(v) && v.isError === true) };
}

/** { ok, p, c, t, s } for a write_plan record; null for any other record or arguments that cannot be read. */
function planMeta(r) {
  if (!r || r.type !== 'observation' || !isPlanWrite(r.tool)) return null;
  const s = String(r.summary || '');
  const at = s.indexOf('{');
  let a;
  try { a = JSON.parse(s.slice(at)); } catch { return null; }
  if (!a || typeof a !== 'object' || typeof a.plan !== 'string' || !a.plan) return null;
  // The identity Spike Chat stores (mcp-plans.mjs callPlanTool): with a channel, `to` is ignored; without one, the
  // DM recipient is the room. Rooms and slugs are canonical; a recipient is kept as written (trimmed): no alias guess.
  const channel = typeof a.channel === 'string' ? a.channel.trim() : '';
  const to = channel ? '' : (typeof a.to === 'string' ? a.to.trim() : '');
  const m = { p: canon(a.project), c: canon(channel), t: to, s: canon(a.plan) };
  if (!m.s) return null;
  m.whole = [m.p, m.c, m.t, m.s].every((v) => v.length <= FIELD_MAX);
  m.k = crypto.createHash('sha256').update([m.p, m.c, m.t.toLowerCase(), m.s].join('\u0001')).digest('hex').slice(0, 32);
  // A save is a POSITIVE answer naming this plan's canonical slug; an error flag, an error text or no answer is not.
  const ans = answerOf(r.response);
  const said = /^(?:created|updated) "([^"]+)" as version \d+/.exec(ans.text.trim());
  m.ok = !ans.isError && !!said && said[1] === m.s;
  return m;
}

/** The header line docOf() puts before the generic text ('' for other records). */
function headerOf(r) {
  const m = planMeta(r);
  if (!m) return '';
  // k = the full identity (hash), so grouping never depends on a display limit; the fields are whole or left out.
  const shown = m.whole ? { p: m.p, c: m.c, t: m.t, s: m.s } : { long: 1 };
  return (m.ok ? 'PLANWRITEOK ' : 'PLANWRITEFAILED ') + JSON.stringify({ k: m.k, ...shown }) + '\n';
}

/** Read the header back from indexed text: { ok, p, c, t, s } or null. */
function parseHeader(text) {
  const m = /^PLANWRITE(OK|FAILED) (\{[^\n]*\})\n/.exec(String(text || ''));
  if (!m) return null;
  try {
    const o = JSON.parse(m[2]);
    return { ok: m[1] === 'OK', k: String(o.k || ''), whole: !o.long, p: o.p || '', c: o.c || '', t: o.t || '', s: o.s || '' };
  } catch { return null; }
}

/** The full identity of a plan: project, channel, DM recipient and slug, each on its own. */
function planKey(m) { return m.k; }

module.exports = { canon, isPlanWrite, answerOf, planMeta, headerOf, parseHeader, planKey };
