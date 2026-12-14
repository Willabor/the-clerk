'use strict';
// recall-catchup.js - the archive catch-up of buildIndex (v1.3.1), split out of recall-index.js (400-line ceiling).
//
// Index every archive that is new or changed, each in its own transaction, BEFORE the all-or-nothing publication. An
// archive is closed and never changes, so a busy session that keeps writing to the live log can no longer roll back
// hours of archive work (rollout finding on 8fbdfb6: the index never built on a busy log).
//
// An archive is committed alone only when that cannot show a record twice. After a rotation, the newest archive holds
// records the index still lists under the live log until the live log is read again; committing that archive alone
// would show them twice (Uran's control C1 "only consistent snapshots visible", review of 34fc595c). So right before
// COMMIT the live log's indexed part must still be in the live log (same size or more, same fingerprint at the
// indexed offset), the archive must still be listed with the same file and size, and no rotation may be in flight.
// Otherwise that archive is rolled back and the publication step does it together with the live log.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const LIVE = 'observations.jsonl';

/** True when nothing the index holds for the live log can have moved into an archive. */
function liveStillIndexed(clerkDir, getSrc, idOfFd) {
  const seen = getSrc.get(LIVE);
  if (!seen || !seen.offset) return true;                // nothing of the live log is indexed
  let fd;
  try { fd = fs.openSync(path.join(clerkDir, LIVE), 'r'); } catch { return false; }   // gone: a rotation moved it
  try { return fs.fstatSync(fd).size >= seen.offset && !!seen.head && idOfFd(fd, seen.offset) === seen.head; }
  finally { fs.closeSync(fd); }
}

function catchUpArchives(db, clerkDir, st, pairing, d) {
  const { getSrc, setSrc, delSrc, listing, rotating, Rotated, addLines, idOfFd, pairingDeps } = d;
  for (const a of listing(clerkDir).list) {
    const seen = getSrc.get(a.key);
    if (seen && seen.size === a.size && seen.head === a.file) continue;
    if (rotating(clerkDir) || !liveStillIndexed(clerkDir, getSrc, idOfFd)) return;
    db.exec('BEGIN');
    try {
      pairing.attach(st, db, clerkDir, pairingDeps);
      if (!st.waitInfo.ok) throw new Rotated('the saved queue changed while it was read');
      let buf = fs.readFileSync(path.join(clerkDir, a.file));
      if (a.file.endsWith('.gz')) { try { buf = zlib.gunzipSync(buf); } catch { throw new Rotated('unreadable archive'); } }
      delSrc(a.key); st.ep = 0; st.cur = new Map();
      addLines(st, a.key, buf.toString('utf8').split('\n'));
      setSrc.run(a.key, a.size, a.size, st.ep, a.file);
      const now = listing(clerkDir).list.find((x) => x.key === a.key);
      if (rotating(clerkDir) || !now || now.file !== a.file || now.size !== a.size) throw new Rotated('the archive changed while it was read');
      if (!liveStillIndexed(clerkDir, getSrc, idOfFd)) throw new Rotated('the live log rotated while the archive was read');
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* none */ }
      if (!(e instanceof Rotated)) throw e;
      return;                                              // a rotation: the publication step takes over
    }
  }
}

module.exports = { catchUpArchives, liveStillIndexed };
