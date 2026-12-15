#!/usr/bin/env node
/**
 * CLERK — "Your plans on this" (v1.3.4): the plans this agent SAVED on the subject of a message.
 *
 * Candidates: successful write_plan saves (header PLANWRITEOK, see recall-planmeta.js) whose text carries two key
 * words of the message, or one of its names, as whole identifiers (one key word when the message has only one).
 * Each plan is its full identity (project, channel, DM recipient, slug). Its date is the NEWEST successful save of
 * that identity, found apart from the word search: a later save that no longer mentions the subject still dates it,
 * and a failed save never does. Plans that carry a name of the message come first, then more key words, then newest.
 */
'use strict';

const ix = require('./recall-index');
const W = require('./recall-words');
const PM = require('./recall-planmeta');

const CANDIDATES_MAX = 1000;

function plansFor(clerkDir, text, { limit = 2 } = {}) {
  const words = W.keywords(text);
  if (!words.length) return [];
  const nm = W.names(text);
  const db = ix.openReader(clerkDir);
  if (!db) return [];
  try {
    db.exec('BEGIN');   // one snapshot for the candidates and the dates
    const rows = db.prepare(`SELECT text, ts, tool FROM hits WHERE hits MATCH ? ORDER BY ts DESC LIMIT ${CANDIDATES_MAX}`)
      .all(`"planwriteok" AND (${W.ftsQuery(words)})`);
    const need = Math.min(2, words.length);
    const by = new Map();
    for (const r of rows) {
      const m = PM.parseHeader(r.text);
      if (!m || !m.ok || !m.k || !m.whole || !PM.isPlanWrite(r.tool)) continue;   // never a shortened name
      const matched = W.matchedIn(r.text, words).length;
      const named = W.matchedIn(r.text, nm).length;
      if (matched < need && !named) continue;
      const key = PM.planKey(m);
      const cur = by.get(key);
      if (!cur) by.set(key, { project: m.p, channel: m.c, to: m.t, plan: m.s, ts: '', matched, named });
      else { cur.matched = Math.max(cur.matched, matched); cur.named = Math.max(cur.named, named); }
    }
    if (!by.size) return [];
    // The date: the newest successful save of each identity, over ALL saves (not only the ones that matched).
    for (const r of db.prepare('SELECT text, ts, tool FROM hits WHERE hits MATCH \'"planwriteok"\'').all()) {
      const m = PM.parseHeader(r.text);
      if (!m || !m.ok || !m.k || !PM.isPlanWrite(r.tool)) continue;
      const cur = by.get(PM.planKey(m));
      if (cur && r.ts > cur.ts) cur.ts = r.ts;
    }
    return [...by.values()].sort((a, b) => b.named - a.named || b.matched - a.matched || (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0))
      .slice(0, limit);
  } catch { return []; } finally { try { db.exec('COMMIT'); } catch { /* none */ } try { db.close(); } catch { /* closed */ } }
}

function fmtPlan(p) {
  let where = [p.project, p.channel].filter(Boolean).join('/');
  if (p.to) where = (where ? where + ' ' : '') + 'with ' + p.to;
  return `- plan "${p.plan}"${where ? ' in ' + where : ''} (last written ${(p.ts || '').slice(0, 10)})`;
}

module.exports = { plansFor, fmtPlan };
