#!/usr/bin/env node
/**
 * CLERK — the words of a message (v1.3.4): key words, NAMES, and the one whole-identifier comparison every match uses.
 * Uran's review of ce91a67b: a substring test credited "gm1" inside GM10..GM14, "nex-mm2" inside nex-mm20 and a slug
 * inside its longer sibling, so similar identifiers took every slot. Every place that asks "does this record carry
 * that word" calls has() below.
 */
'use strict';

const STOP = new Set(('the and for are but not you all any can had her was one our out has him his how its may new now ' +
  'old see two way who did get let put say she too use with that this from have they will your what when been were ' +
  'than then them into just like more some such only also very over make made about there their which would could ' +
  'should after before because while where here want need know think yes okay please thanks thank going doing done ' +
  'really actually right now still each other these those does dont cant wont lets give tell take come them able ' +
  'task notification output file tool use summary status completed exit code wake ' +
  // v1.3.4: generic request words that matched almost every old record (seen 2026-12-15: "check ... if needed" pulled
  // a rental-bridge review and a herdr fix into a Mattermost question).
  'check needed ones couple').split(' '));

const TOPIC_MAX = 12;    // the normal topic budget
const NAME_MAX = 6;      // names get their own room: they are never pushed out by long topic words
const WORD_MAX = 200;    // a word or slug up to this length is kept WHOLE (a longer token is not searched at all)

/** A token that is an ID, a hash or a version, not a word of the request. */
function isNoise(w) {
  return /^\d+$/.test(w) || /^[0-9a-f]{12,}$/.test(w) || /^toolu_|^task-id/.test(w)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(w);   // a real UUID shape only: "inventory-sync-pricing" is a slug, not an ID
}

/**
 * A NAME names one thing — a machine, a host or a plan (gm1, hm2, nex-mm2, store-computers-cleanup), not a topic:
 * letters followed by digits, or words joined by hyphens. A version (v13) is not a name.
 */
function isName(w) {
  return !/^v\d/.test(w) && (/^[a-z]{1,8}\d{1,4}$/.test(w) || /^[a-z][a-z0-9]*(-[a-z0-9]+)+$/.test(w));
}

function candidates(text) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text || '').toLowerCase().match(/[a-z0-9][a-z0-9_.\-]*/g) || []) {
    const w = raw.replace(/[._-]+$/, '');
    if (w.length < 3 || w.length > WORD_MAX || STOP.has(w) || seen.has(w) || isNoise(w)) continue;
    seen.add(w); out.push(w);
  }
  return out;
}

/** The names of a message, in the order written (before any length cut). */
function names(text) { return candidates(text).filter(isName).slice(0, NAME_MAX); }

/** Key words: the names first (at most 6), then the topic words, longest first (at most 12). */
function keywords(text) {
  const all = candidates(text);
  const nm = all.filter(isName).slice(0, NAME_MAX);
  const topics = all.filter((w) => !isName(w)).sort((a, b) => b.length - a.length).slice(0, TOPIC_MAX);
  return nm.concat(topics);
}

const RE = new Map();
/**
 * Does the (lower-case) text carry the word as a WHOLE identifier? Case-insensitive; punctuation around it is fine
 * ("GM1," "(gm1)" "gm1."), but not a longer identifier: gm1 is not in gm10, gm1_x, gm1-old or nex-gm1, and
 * store-computers-cleanup is not in store-computers-cleanup-old.
 */
function has(low, w) {
  let re = RE.get(w);
  if (!re) {
    const e = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp('(?<![a-z0-9_])(?<![a-z0-9][.-])' + e + '(?![a-z0-9_])(?![.-][a-z0-9])');
    if (RE.size > 500) RE.clear();
    RE.set(w, re);
  }
  return re.test(low);
}

/** The words of `words` that the text carries whole. */
function matchedIn(text, words) { const low = String(text || '').toLowerCase(); return words.filter((w) => has(low, w)); }

/** An FTS5 query: any of the words, each as a quoted phrase. */
function ftsQuery(words) { return words.map((x) => '"' + x.replace(/"/g, '') + '"').join(' OR '); }

module.exports = { ftsQuery, STOP, keywords, names, isName, has, matchedIn };
