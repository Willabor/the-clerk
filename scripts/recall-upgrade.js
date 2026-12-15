#!/usr/bin/env node
/**
 * CLERK — replace an index of an older schema (v1.3.4).
 *
 * Uran's review of cc9b3ddb: the upgrade removed recall.db and IGNORED a failed removal (EBUSY on Windows, a reader
 * holding the file). The old file was then reopened, its old rows and source offsets kept, and the new schema number
 * written on top: the index claimed schema 4 but held schema-3 text, so the plan headers never appeared and the next
 * normal build added nothing (the offsets said "done").
 * Now: remove the files; if the index file is still there, empty it IN ONE TRANSACTION (every table dropped) before
 * anything else. If that fails too, the error goes up and the schema number is never written: the old index stays
 * old, readers keep refusing it, and the next build tries again.
 */
'use strict';
const fs = require('fs');

/** Returns an open handle on an EMPTY database at `file` (no tables), or throws with nothing marked. */
function resetIndex(sq, file) {
  for (const f of [file, file + '-wal', file + '-shm']) { try { fs.unlinkSync(f); } catch { /* checked below */ } }
  const db = new sq.DatabaseSync(file);
  try {
    if (fs.existsSync(file)) {
      const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
      // The FTS table first: dropping it drops its own shadow tables (hits_data, hits_idx, ...).
      const virt = tables.filter((t) => /^CREATE VIRTUAL TABLE/i.test(t.sql || '')).map((t) => t.name);
      const shadow = (n) => virt.some((v) => n.startsWith(v + '_'));
      const order = virt.concat(tables.map((t) => t.name).filter((n) => !virt.includes(n) && !shadow(n)));
      if (order.length) {
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const n of order) db.exec(`DROP TABLE IF EXISTS "${n.replace(/"/g, '""')}"`);
          db.exec('PRAGMA user_version = 0');
          db.exec('COMMIT');
        } catch (e) { try { db.exec('ROLLBACK'); } catch { /* none */ } throw e; }
      }
    }
    return db;
  } catch (e) { try { db.close(); } catch { /* closed */ } throw e; }
}

module.exports = { resetIndex };
