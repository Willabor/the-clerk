/**
 * CLERK - who answered what, when some records arrive late (v1.3). Split out of recall-index.js (file size).
 *
 * Pairing a reply with a question by ORDER is only safe when the latest prompt before the reply, in its session, is a
 * REAL prompt. Prompts can wait in the saved queue (pending/) or be written late from it (they carry clerk_eid), so the
 * index must abstain around them (Uran, reviews of 6c254964, 58004385 and 50d2a1b9): such rows stay searchable but are
 * paired with nothing. No pairing is better than a wrong one.
 */
'use strict';
const fs = require('fs');
const path = require('path');

/**
 * Per session, the times of every PROMPT still waiting in the saved queue (pending/, claimed or not), plus a signature
 * of the queue (names with any claim suffix removed, so a claim rename keeps it) and ok=false when a listed file
 * could not be read - it was claimed or written meanwhile. The builder compares the signature again before it
 * publishes and retries on any change (Uran, review of 50d2a1b9).
 */
function waitingPrompts(clerkDir) {
  const map = new Map(); let names;
  try { names = fs.readdirSync(path.join(clerkDir, 'pending')); } catch (e) { return { map, sig: '', ok: e.code === 'ENOENT' }; }
  const base = names.filter((f) => /\.json($|\.)/.test(f)).map((f) => f.replace(/\.json\..*\.claim$/, '.json')).sort();
  let ok = true;
  for (const f of names) {
    if (!/\.json($|\.)/.test(f)) continue;
    try {
      const r = JSON.parse(fs.readFileSync(path.join(clerkDir, 'pending', f), 'utf8'));
      if (r && r.type === 'user_prompt' && r.session && r.ts) map.set(r.session, [...(map.get(r.session) || []), String(r.ts)]);
    } catch { ok = false; }
  }
  return { map, sig: base.join('|'), ok };
}

/** Add the pairing helpers to the build state `st`: st.doubtful(session, ts), st.nextPrompt, st.unpair. */
function attach(st, db, clerkDir, { CHAT_TOOL, EP_TEXT, readable }) {
    // Pairing by order is only safe when the latest prompt before a row is a REAL prompt (Uran, reviews of 58004385 and
  // 50d2a1b9). A row is "doubtful" when a prompt still waiting in pending/, or one written late, lies between the
  // session's latest real prompt and the row: then it is searchable but alone. Real prompts of earlier passes count.
  const END = '\uffff';
  // Prompt times per session, read ONCE per session per attempt and kept up to date as rows are added (a query per
  // row cost 9 s at 8,000 rows; Uran, review of 03838003). 'USER-WAKE' rows are hidden prompts: boundaries too.
  const promptsQ = db.prepare("SELECT ts, ep FROM hits WHERE session = ? AND tool IN ('USER', 'USER-WAKE')");
  const times = new Map();
  const promptsOf = (session) => {
    let p = times.get(session);
    if (!p) { p = { real: [], late: [] }; for (const x of promptsQ.all(session)) (String(x.ep).includes('#late:') ? p.late : p.real).push(String(x.ts)); times.set(session, p); }
    return p;
  };
  st.seenPrompt = (session, ts, late) => { if (times.has(session)) promptsOf(session)[late ? 'late' : 'real'].push(ts); };
  const maxUpTo = (arr, ts) => { let m = ''; for (const t of arr) if (t <= ts && t > m) m = t; return m; };
  st.waitInfo = waitingPrompts(clerkDir); st.waiting = st.waitInfo.map;
  st.cur = new Map();                                    // nothing from a rolled-back attempt survives
  st.lateSessions = new Set(db.prepare("SELECT DISTINCT session FROM hits WHERE tool IN ('USER', 'USER-WAKE') AND ep LIKE '%#late:%'").all().map((x) => x.session));
  st.doubtful = (session, ts) => {
    if (!st.waiting.has(session) && !st.lateSessions.has(session)) return false;
    const p = promptsOf(session);
    const real = maxUpTo(p.real, ts), late = maxUpTo(p.late, ts);
    const wait = (st.waiting.get(session) || []).filter((w) => w <= ts).sort().pop() || '';
    return (late > real) || (wait > real);
  };
  // A late prompt at time T: rows of its session in [T, next real prompt) leave their episodes (each alone, still
  // searchable), and every episode that lost a row gets its answer back from its LAST still-eligible reply.
  const rowsQ = db.prepare("SELECT rowid, ep FROM hits WHERE session = ? AND ts >= ? AND ts < ? AND tool NOT IN ('USER', 'USER-WAKE') AND ep NOT LIKE '%#late:%' AND ep NOT LIKE '%#alone:%'");
  const moveQ = db.prepare('UPDATE hits SET ep = ? WHERE rowid = ?');
  const epRowsQ = db.prepare("SELECT text, ts, tool FROM hits WHERE ep = ? AND tool NOT IN ('USER', 'USER-WAKE') ORDER BY ts");
  const toldQ = db.prepare('UPDATE episodes SET told = ?, told_ts = ? WHERE ep = ?');
  const nextQ = db.prepare("SELECT min(ts) t FROM hits WHERE session = ? AND ts > ? AND tool IN ('USER', 'USER-WAKE') AND ep NOT LIKE '%#late:%'");
  st.nextPrompt = (session, ts) => (nextQ.get(session, ts) || {}).t || null;
  st.unpair = (src, session, ts, next) => {
    const touched = new Set();
    for (const { rowid, ep } of rowsQ.all(session, ts, next || END)) { touched.add(ep); moveQ.run(src + '#alone:' + (++st.alone), rowid); }
    for (const ep of touched) {
      const last = epRowsQ.all(ep).filter((x) => CHAT_TOOL.test(x.tool)).pop();
      toldQ.run(last ? readable(last.text).slice(0, EP_TEXT) : null, last ? last.ts : null, ep);
    }
  };
}

module.exports = { attach, waitingPrompts };
