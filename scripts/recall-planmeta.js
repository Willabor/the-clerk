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

const FIELD_MAX = 120;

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
  const f = (x) => (typeof x === 'string' ? x.replace(/\s+/g, ' ').trim().slice(0, FIELD_MAX) : '');
  const m = { p: f(a.project), c: f(a.channel), t: f(a.to), s: f(a.plan) };
  // A save is a POSITIVE answer naming this plan; an error flag, an error text or no answer at all is not.
  const ans = answerOf(r.response);
  const said = /^(?:created|updated) "([^"]+)" as version \d+/.exec(ans.text.trim());
  m.ok = !ans.isError && !!said && said[1] === a.plan;
  return m;
}

/** The header line docOf() puts before the generic text ('' for other records). */
function headerOf(r) {
  const m = planMeta(r);
  if (!m) return '';
  return (m.ok ? 'PLANWRITEOK ' : 'PLANWRITEFAILED ') + JSON.stringify({ p: m.p, c: m.c, t: m.t, s: m.s }) + '\n';
}

/** Read the header back from indexed text: { ok, p, c, t, s } or null. */
function parseHeader(text) {
  const m = /^PLANWRITE(OK|FAILED) (\{[^\n]*\})\n/.exec(String(text || ''));
  if (!m) return null;
  try { const o = JSON.parse(m[2]); return { ok: m[1] === 'OK', p: o.p || '', c: o.c || '', t: o.t || '', s: o.s || '' }; } catch { return null; }
}

/** The full identity of a plan: project, channel, DM recipient and slug, each on its own. */
function planKey(m) { return [m.p, m.c, m.t, m.s].map((x) => String(x).toLowerCase()).join('\u0001'); }

module.exports = { isPlanWrite, answerOf, planMeta, headerOf, parseHeader, planKey };
