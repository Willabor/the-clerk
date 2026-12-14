'use strict';
// recall-catchup.js - the archive catch-up of buildIndex (v1.3.1), split out of recall-index.js (400-line ceiling).
//
// Each new or changed archive is indexed and committed in its OWN transaction, before the small publication of the
// live log. An archive is closed and never changes, so a session that keeps writing can no longer roll back hours of
// archive work (rollout finding on 8fbdfb6: the index never built on a busy log). buildIndex calls this at the start of
// EVERY publication attempt, from a fresh listing, so a passing rotation never blocks the catch-up for good (Uran 2).
//
// A commit must never show something the base would not (Uran's review of 822e2c17):
//  1. No answer under the wrong question. A prompt written late (clerk_eid) withdraws the pairings of its session
//     from its time on. When it sits in a source not indexed yet (a later archive, the live log), committing this
//     archive alone would pair replies the late prompt claims. So every late prompt on disk that the index does not
//     hold yet is read first and treated like a prompt still waiting in the saved queue: those replies stay
//     searchable but alone, exactly what the base publishes once it has read everything. Before COMMIT the queue must
//     be unchanged and the live log must have gained no late prompt; else the attempt starts again.
//  2. No record twice, none lost. After a rotation the newest archive begins with the live log the index already
//     holds. That archive is proven to own the indexed prefix (same fingerprint at the indexed offset) and replaces
//     the live rows in the SAME transaction. An archive that does not own it holds none of those rows.
//  3. A file compressed or removed between the listing and the read makes the catch-up list again (bounded); other
//     I/O errors still throw.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const LIVE = 'observations.jsonl';
const PASSES = 4;                                        // fresh listings per call
class Relist extends Error {}
class Unreadable extends Error {}

/** Late prompts (session, ts) in complete lines of a buffer. Hidden ones (wakes) count: they are boundaries too. */
function latePrompts(buf) {
  const out = [];
  if (buf.indexOf('"clerk_eid"') < 0) return out;
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line.includes('"clerk_eid"')) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (r && r.clerk_eid && r.type === 'user_prompt' && r.session && r.ts) out.push({ session: String(r.session), ts: String(r.ts) });
  }
  return out;
}

function readArchive(clerkDir, a) {
  let buf;
  try { buf = fs.readFileSync(path.join(clerkDir, a.file)); } catch (e) { if (e && e.code === 'ENOENT') throw new Relist('gone'); throw e; }
  if (a.file.endsWith('.gz')) { try { buf = zlib.gunzipSync(buf); } catch { throw new Unreadable(a.file); } }
  return buf;
}

/** The live log from `from` to its last complete line. null when there is no live log. */
function readLive(clerkDir, from) {
  let fd; try { fd = fs.openSync(path.join(clerkDir, LIVE), 'r'); } catch (e) { if (e && e.code === 'ENOENT') return null; throw e; }
  try {
    const size = fs.fstatSync(fd).size;
    if (size < from) return { shrunk: true };
    const buf = Buffer.alloc(size - from); fs.readSync(fd, buf, 0, buf.length, from);
    const nl = buf.lastIndexOf(0x0a);
    return { buf: nl < 0 ? Buffer.alloc(0) : buf.subarray(0, nl + 1), end: from + nl + 1 };
  } finally { fs.closeSync(fd); }
}

function catchUpArchives(db, clerkDir, st, pairing, d) {
  const { getSrc, setSrc, delSrc, listing, rotating, Rotated, addLines, idOfFd, idOfBuf, pairingDeps } = d;
  const cache = d.cache || new Map();                    // late prompts per archive file:size (archives never change)
  const out = { added: 0, sources: 0 };
  const liveIndexed = (seen) => {                        // the indexed live prefix is still in the live log
    if (!seen || !seen.offset) return true;
    let fd; try { fd = fs.openSync(path.join(clerkDir, LIVE), 'r'); } catch { return false; }
    try { return fs.fstatSync(fd).size >= seen.offset && !!seen.head && idOfFd(fd, seen.offset) === seen.head; } finally { fs.closeSync(fd); }
  };
  const owns = (buf, seen) => !!(seen && seen.offset && seen.head && buf.length >= seen.offset && idOfBuf(buf, seen.offset) === seen.head);

  function one(a, lates, sig) {
    db.exec('BEGIN');
    try {
      pairing.attach(st, db, clerkDir, pairingDeps);
      if (!st.waitInfo.ok) throw new Relist('the saved queue changed while it was read');
      const seenLive = getSrc.get(LIVE);
      const liveFrom = seenLive && liveIndexed(seenLive) ? seenLive.offset : 0;
      const live = readLive(clerkDir, liveFrom);
      if (live && live.shrunk) throw new Relist('the live log changed');
      for (const x of [...lates, ...(live ? latePrompts(live.buf) : [])]) st.waiting.set(x.session, [...(st.waiting.get(x.session) || []), x.ts]);
      const buf = readArchive(clerkDir, a);
      const owner = owns(buf, seenLive);
      if (owner && liveIndexed(seenLive)) throw new Rotated('the indexed live prefix is in the live log AND in an archive');
      if (owner) delSrc(LIVE);                           // the prefix moves to its archive in this same commit
      delSrc(a.key); st.ep = 0; st.cur = new Map();
      const n = addLines(st, a.key, buf.toString('utf8').split('\n'));
      setSrc.run(a.key, a.size, a.size, st.ep, a.file);
      // The boundary: nothing this commit relies on may have moved.
      if (rotating(clerkDir) || listing(clerkDir).sig !== sig) throw new Relist('the archives changed');
      const q = pairing.waitingPrompts(clerkDir);
      if (!q.ok || q.sig !== st.waitInfo.sig) throw new Relist('the saved queue changed');
      const tail = live ? readLive(clerkDir, live.end) : readLive(clerkDir, 0);
      if (live ? (!tail || tail.shrunk) : (tail && tail.shrunk)) throw new Relist('the live log changed');
      if (tail && latePrompts(tail.buf).length) throw new Relist('a late prompt reached the live log');
      db.exec('COMMIT');
      return { n };
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* none */ }
      if (e instanceof Relist) return 'relist';
      if (e instanceof Unreadable) return 'skip';       // the publication skips it the same way
      if (e instanceof Rotated) return 'stop';
      throw e;
    }
  }

  for (let pass = 0; pass < PASSES; pass++) {
    if (rotating(clerkDir)) return out;
    const gen = listing(clerkDir);
    const todo = gen.list.filter((a) => { const s = getSrc.get(a.key); return !(s && s.size === a.size && s.head === a.file); });
    if (!todo.length) return out;
    // Every late prompt in the archives not indexed yet (read once per file; the live log is read per commit).
    const lates = []; let relist = false;
    for (const a of todo) {
      const k = a.file + ':' + a.size;
      if (!cache.has(k)) {
        try { cache.set(k, latePrompts(readArchive(clerkDir, a))); } catch (e) {
          if (e instanceof Relist) { relist = true; break; }
          if (e instanceof Unreadable) { cache.set(k, []); continue; }
          throw e;
        }
      }
      lates.push(...cache.get(k));
    }
    if (relist) continue;
    for (const a of todo) {
      const r = one(a, lates, gen.sig);
      if (r === 'relist') { relist = true; break; }
      if (r === 'stop') return out;
      if (r !== 'skip') { out.added += r.n; out.sources++; }
    }
    if (!relist) return out;
  }
  return out;
}

module.exports = { catchUpArchives, latePrompts };
