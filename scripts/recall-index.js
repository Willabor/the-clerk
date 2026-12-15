/**
 * CLERK — recall index WRITER and shared pieces (v1.3). recall.js is the reader/CLI and re-exports what is here.
 *
 * Rules the review of 03263ccf established (Uran, 2026-12-13):
 *  - A search NEVER writes: readers open the index without touching the schema or user_version, so the file's age
 *    means "last indexed", and the age is read from recall.stamp, which only the writer touches.
 *  - A search never waits for the writer: the index runs in WAL mode (readers see the last commit while a writer
 *    works) and a reader waits at most READER_BUSY_MS, then answers nothing.
 *  - A stale lock never stops refreshes for good: refreshInBackground starts an indexer when the lock is older than
 *    LOCK_STALE_MS (lock() then replaces it).
 *  - Rotation is detected by the file's IDENTITY (a hash of its first bytes), not only by its size: a new live file
 *    that already grew past the old offset was read from the wrong place and its archive counted twice.
 *  - Episodes are PER SESSION: two sessions writing one project log interleave, and A's message must never become
 *    the outcome of B's request.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { redact } = require('./redact');

const INDEX_FILE = 'recall.db';

const STAMP_FILE = 'recall.stamp';
const DIRTY_FILE = 'recall.dirty';                   // touched by common.drainPending after it writes a saved record
const LOCK_FILE = 'recall.lock';
const LOCK_STALE_MS = 10 * 60 * 1000;
const READER_BUSY_MS = 100;
const TEXT_MAX = 1500;          // chars of one record kept in the index
const SCHEMA = 4;               // 3: per-session episodes, live-file identity, WAL; 4: plan-save header (1.3.4)
const EP_TEXT = 300;            // chars kept of an episode's request and conclusion
const HEAD_BYTES = 1024;        // bytes of the live file that identify it
const ARCHIVE_RE = /^observations_archive_.*\.jsonl(\.gz)?$/;
const CHAT_TOOL = /post_to_chat|send_message|SendMessage|reply/;

/** Load node:sqlite without printing the ExperimentalWarning into a hook's output. Null when unavailable. */
function sqlite() {
  if (process.env.CLERK_TEST_NO_SQLITE === '1') return null;   // test seam: behave like Node 18/20
  const orig = process.emitWarning;
  process.emitWarning = function (w, ...a) {
    const s = String(w && w.message || w);
    if (/SQLite/i.test(s) || a[0] === 'ExperimentalWarning' || (a[0] && a[0].type === 'ExperimentalWarning')) return;
    return orig.call(process, w, ...a);
  };
  try { return require('node:sqlite'); } catch { return null; } finally { process.emitWarning = orig; }
}

/** Reader: no schema change, no write, short wait. Null when there is no usable index of this schema. */
function openReader(clerkDir) {
  const sq = sqlite();
  const file = path.join(clerkDir, INDEX_FILE);
  if (!sq || !fs.existsSync(file)) return null;
  let db;
  try {
    db = new sq.DatabaseSync(file, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${READER_BUSY_MS}`);       // connection setting, not a write to the file
    if (db.prepare('PRAGMA user_version').get().user_version !== SCHEMA) { db.close(); return null; }
    return db;
  } catch { try { db && db.close(); } catch { /* closed */ } return null; }
}

/** Writer: creates or upgrades the index (an older schema is thrown away; it is only a cache of the log). */
function openWriter(clerkDir) {
  const sq = sqlite();
  const file = path.join(clerkDir, INDEX_FILE);
  let db = null;
  // Every setup step closes the current handle on failure, or Windows cannot remove the file afterwards (Uran).
  try {
    db = new sq.DatabaseSync(file);
    const ver = db.prepare('PRAGMA user_version').get().user_version;
    const empty = !db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'hits'").get();
    if (!empty && ver !== SCHEMA) {
      db.close(); db = null;
      for (const f of [file, file + '-wal', file + '-shm']) { try { fs.unlinkSync(f); } catch { /* none */ } }
      db = new sq.DatabaseSync(file);
    }
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
      CREATE VIRTUAL TABLE IF NOT EXISTS hits USING fts5(text, ts UNINDEXED, session UNINDEXED, tool UNINDEXED,
        src UNINDEXED, ep UNINDEXED, tokenize = 'unicode61');
      CREATE TABLE IF NOT EXISTS sources (name TEXT PRIMARY KEY, size INTEGER, offset INTEGER, ep INTEGER, head TEXT);
      CREATE TABLE IF NOT EXISTS episodes (ep TEXT PRIMARY KEY, ask TEXT, ask_ts TEXT, told TEXT, told_ts TEXT);
      CREATE TABLE IF NOT EXISTS ep_state (src TEXT, session TEXT, ep TEXT, PRIMARY KEY (src, session));
      PRAGMA user_version = ${SCHEMA};`);
  } catch (e) { if (db) { try { db.close(); } catch { /* closed */ } } throw e; }
  if (process.platform !== 'win32') { try { fs.chmodSync(file, 0o600); } catch { /* best effort */ } }
  return db;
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
    text = require('./recall-planmeta').headerOf(r) + [r.summary, r.response || r.response_preview].filter(Boolean).join(' | ');
  } else return null;
  text = redact(text.slice(0, TEXT_MAX * 2)).text.slice(0, TEXT_MAX);
  return { text, ts: r.ts || '', session: r.session || '', tool: r.type === 'user_prompt' ? 'USER' : (r.tool || '?') };
}

/** A record's text as a person reads it: the message of a chat tool call, short paths. */
function readable(text) {
  let t = String(text || '');
  const msg = /"text":"((?:[^"\\]|\\.)*)/.exec(t);
  // A cut-off record has no closing quote: keep the message, drop the start of the response glued after it.
  if (msg) { try { t = JSON.parse('"' + msg[1] + '"'); } catch { t = msg[1].split(' | ')[0].replace(/\\n/g, ' '); } }
  t = t.replace(/^mcp [\w.-]+: /, '').replace(/^cmd: /, '$ ');
  t = t.replace(/(?:[A-Za-z]:)?(?:[\\/][^\s"'|\\/]+){4,}/g, (m) => '…/' + m.split(/[\\/]/).filter(Boolean).slice(-2).join('/'));
  return t.replace(/\s+/g, ' ').trim();
}

/**
 * An EPISODE is one turn of ONE session: from a user prompt (or wake) to that session's next one. Its id is
 * <source>#<n>; n counts prompts in the source (kept in `sources.ep`), and each session's current episode is kept
 * in `ep_state`, so an incremental run continues every session where it stopped.
 */
function addLines(st, src, lines) {
  let n = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;   // a null/odd row must not stop the build
    const session = String(r.session || '');
    if (st.span && session) { const t = String(r.ts || ''); if (!(st.span.get(session) >= t)) st.span.set(session, t); }   // catch-up: sessions + latest time per archive
    if (r.clerk_eid) {
      // A record written late from the saved queue: searchable, but never paired (Uran, reviews of 6c254964). It goes
      // into an episode of its own. A late PROMPT also means replies of this session from its time on may answer it
      // rather than the earlier prompt: those pairings are withdrawn, and the session continues in an episode with no
      // question until its next real prompt. Abstaining is the point: no pairing is better than a wrong one.
      if (r.type === 'user_prompt' && session && r.ts) {
        // Only up to the session's next real prompt: rows after that belong to it (Uran, review of 58004385).
        st.unpair(src, session, String(r.ts), st.nextPrompt(session, String(r.ts)));
        st.lateSessions.add(session); st.seenPrompt(session, String(r.ts), true);
      }
      const dl = docOf(r);
      if (!dl) { if (r.type === 'user_prompt' && session) st.ins.run('', String(r.ts || ''), session, 'USER-WAKE', src, src + '#late:' + r.clerk_eid); continue; }
      st.ins.run(dl.text, dl.ts, dl.session, dl.tool, src, src + '#late:' + r.clerk_eid);
      n++; continue;
    }
    // Rows that may answer a prompt still waiting in the saved queue (or that follow a late prompt with no real prompt
    // after it) are searchable but paired with nothing: each gets an episode of its own (Uran, review of 58004385).
    if (r.type !== 'user_prompt' && session && st.doubtful(session, String(r.ts || ''))) {
      const di = docOf(r); if (!di) continue;
      st.ins.run(di.text, di.ts, di.session, di.tool, src, src + '#alone:' + (++st.alone));
      n++; continue;
    }
    if (r.type === 'user_prompt') {
      st.ep++;
      st.cur.set(session, src + '#' + st.ep);
      st.setState.run(src, session, src + '#' + st.ep);
      const m = String(r.message || '');
      if (!/^\s*<task-notification>/.test(m) && m.trim()) {
        st.setAsk.run(src + '#' + st.ep, redact(m.slice(0, EP_TEXT * 2)).text.slice(0, EP_TEXT), r.ts || '');
      }
    }
    const d = docOf(r);
    if (!d) {
      // A prompt search hides (a <task-notification> wake, an empty prompt) is still a TURN BOUNDARY: an empty,
      // unsearchable row of its own type marks it for the pairing rules (Uran, review of 03838003).
      if (r.type === 'user_prompt' && session) { st.ins.run('', String(r.ts || ''), session, 'USER-WAKE', src, st.cur.get(session) || ''); st.seenPrompt(session, String(r.ts || ''), false); }
      continue;
    }
    if (r.type === 'user_prompt' && session) st.seenPrompt(session, String(r.ts || ''), false);
    if (!st.cur.has(session)) st.cur.set(session, (st.getState.get(src, session) || {}).ep || src + '#0:' + session);
    const ep = st.cur.get(session);
    st.ins.run(d.text, d.ts, d.session, d.tool, src, ep);
    if (CHAT_TOOL.test(d.tool)) st.setTold.run(ep, readable(d.text).slice(0, EP_TEXT), d.ts);
    n++;
  }
  return n;
}

/** Take the lock; false when another indexer holds a fresh one. */
function lock(clerkDir) {
  const f = path.join(clerkDir, LOCK_FILE);
  try { fs.writeFileSync(f, String(process.pid), { flag: 'wx' }); return true; } catch { /* exists */ }
  try {
    if (Date.now() - fs.statSync(f).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(f); return lock(clerkDir); }
  } catch { /* raced */ }
  return false;
}
function unlock(clerkDir) { try { fs.unlinkSync(path.join(clerkDir, LOCK_FILE)); } catch { /* gone */ } }

/**
 * Identity of the live file up to `offset`: the sha256 of its first HEAD_BYTES AND of the HEAD_BYTES that end at
 * the offset (the last records indexed). A replacement file that starts the same (Uran's A3 case) differs at the
 * offset, because records carry timestamps. Limit, stated: a replacement equal in both windows but different
 * between them is not detected; a full-prefix hash would need re-reading the whole file on every build.
 */
function idOfFd(fd, offset) {
  const n = Math.min(offset, HEAD_BYTES);
  const a = Buffer.alloc(n); fs.readSync(fd, a, 0, n, 0);
  const b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, offset - n);
  const h = (x) => crypto.createHash('sha256').update(x).digest('hex');
  return offset + ':' + h(a) + ':' + h(b);
}

/**
 * Is the path still the file we hold open (same file, same bytes at our windows)? A rotation during the build
 * renames it away and starts a new file under the same name (Uran R1a).
 */
function stillSame(file, fd, offset, id) {
  let fd2;
  try {
    fd2 = fs.openSync(file, 'r');
    const a = fs.fstatSync(fd), b = fs.fstatSync(fd2);
    if (a.ino && b.ino && (a.ino !== b.ino || a.dev !== b.dev)) return false;
    if (b.size < offset) return false;
    return !offset || idOfFd(fd2, offset) === id;
  } catch { return false; } finally { try { fd2 !== undefined && fs.closeSync(fd2); } catch { /* closed */ } }
}
/** idOfFd for an archive already in memory: the same windows, so an archive that began as the live log matches. */
function idOfBuf(buf, offset) {
  const n = Math.min(offset, HEAD_BYTES), h = (x) => crypto.createHash('sha256').update(x).digest('hex');
  return offset + ':' + h(buf.subarray(0, n)) + ':' + h(buf.subarray(offset - n, offset));
}
class Rotated extends Error {}
const ROTATE_LOCK = '.rotate.lock';                 // rotate.js holds it from the rename until the archive is final
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** A rotation in flight (its lock, unless stale like rotate.js treats it). The builder only LOOKS; it never takes it. */
function rotating(clerkDir) {
  if (require('./common').rotationInFlight(clerkDir)) return true;      // v1.3: rotator markers (common.js)
  try { return Date.now() - fs.statSync(path.join(clerkDir, ROTATE_LOCK)).mtimeMs <= LOCK_STALE_MS; } catch { return false; }   // an older version's lock
}
/**
 * The archives on disk, one source per archive: `x.jsonl` and `x.jsonl.gz` are the SAME records (rotate.js writes the
 * .gz as a proven copy, then removes the plain file), so the key is the name without .gz and the plain file is read
 * while it exists. Returns [{key, file, size}] sorted, and a signature of the whole listing.
 */
function listing(clerkDir) {
  const by = new Map();
  for (const f of fs.readdirSync(clerkDir).filter((x) => ARCHIVE_RE.test(x)).sort()) {
    const key = f.replace(/\.gz$/, '');
    if (by.has(key) && f.endsWith('.gz')) continue;      // the plain file is still there: same records
    let size; try { size = fs.statSync(path.join(clerkDir, f)).size; } catch { continue; }
    by.set(key, { key, file: f, size });
  }
  const list = [...by.values()];
  return { list, sig: list.map((x) => `${x.file}:${x.size}`).join('|') };
}

/**
 * Bring the index up to date as ONE generation (Uran C1): the archive list, archive rows, removals and the live rows
 * are written in ONE transaction, and just before COMMIT the builder checks that nothing moved underneath: no
 * rotation in flight, the same archive listing, and the live path still the file it read (or still absent). On any
 * change it rolls back - readers keep the previous complete snapshot - waits and starts again from a fresh listing.
 * If it never settles it returns not-ok and writes no stamp, so the refresh stays due. Only COMPLETE lines are indexed.
 */
function buildIndex(clerkDir, { rebuild = false } = {}) {
  const started = Date.now();   // the stamp carries the START time: a record written during the build makes it stale
  if (!fs.existsSync(clerkDir)) return { ok: false, why: 'no clerk dir' };
  if (!sqlite()) return { ok: false, why: 'node:sqlite unavailable' };
  if (!lock(clerkDir)) return { ok: false, why: 'locked' };
  let db;
  try {
    // --rebuild never deletes the index first (Uran, review of c3332731): the tables are emptied INSIDE the publication
    // transaction below, so readers keep the old snapshot until the new one commits, and a rollback keeps it. Only an
    // index that cannot be opened at all is removed, because then there is no snapshot to keep.
    try { db = openWriter(clerkDir); } catch (e) {
      // Destructive recovery only for a cache that is really unusable, never for a busy or passing error (Uran).
      if (!rebuild || !/not a database|malformed|corrupt/i.test(String(e && e.message))) throw e;
      for (const f of [INDEX_FILE, INDEX_FILE + '-wal', INDEX_FILE + '-shm']) { try { fs.unlinkSync(path.join(clerkDir, f)); } catch { /* none */ } }
      db = openWriter(clerkDir);
    }
    const getSrc = db.prepare('SELECT size, offset, ep, head FROM sources WHERE name = ?');
    const setSrc = db.prepare('INSERT OR REPLACE INTO sources (name, size, offset, ep, head) VALUES (?, ?, ?, ?, ?)');
    const del = ['DELETE FROM hits WHERE src = ?', 'DELETE FROM ep_state WHERE src = ?'].map((q) => db.prepare(q));
    const delEps = db.prepare('DELETE FROM episodes WHERE ep >= ? AND ep < ?');
    // An episode id is <src>#...; '$' sorts right after '#', so [src#, src$) is exactly that source's episodes.
    const delSrc = (s) => { for (const q of del) q.run(s); delEps.run(s + '#', s + '$'); db.prepare('DELETE FROM sources WHERE name = ?').run(s); };
    const st = { ep: 0, cur: new Map(),
      ins: db.prepare('INSERT INTO hits (text, ts, session, tool, src, ep) VALUES (?, ?, ?, ?, ?, ?)'),
      getState: db.prepare('SELECT ep FROM ep_state WHERE src = ? AND session = ?'),
      setState: db.prepare('INSERT OR REPLACE INTO ep_state (src, session, ep) VALUES (?, ?, ?)'),
      setAsk: db.prepare('INSERT INTO episodes (ep, ask, ask_ts) VALUES (?, ?, ?) ON CONFLICT(ep) DO UPDATE SET ask = excluded.ask, ask_ts = excluded.ask_ts'),
      setTold: db.prepare('INSERT INTO episodes (ep, told, told_ts) VALUES (?, ?, ?) ON CONFLICT(ep) DO UPDATE SET told = excluded.told, told_ts = excluded.told_ts') };
    // A late prompt at time T: pairings of its session made in [T, next real prompt) are withdrawn, and those rows each
    // move to an episode of their own (still searchable, never sharing a later outcome).
    const pairing = require('./recall-pairing');
    st.alone = Date.now();                                 // unique per build, also across incremental builds
    const live = path.join(clerkDir, 'observations.jsonl');
    // Archives first, ONE PER TRANSACTION, at the start of every attempt from a fresh listing (scripts/recall-catchup.js);
    // the publication below is then left with the small live log. A forced rebuild keeps the one-generation rule.
    // Committed rows per canonical archive key, counted ONCE per build: a replacement (the plain file compressed after
    // its commit) keeps the latest count; rolled-back work never enters (Uran P3 on 31f5b1eb).
    const counted = new Map(), cuCache = new Map();
    const total = () => { let n = 0; for (const v of counted.values()) n += v; return { added: n, sources: counted.size }; };
    for (let attempt = 1; attempt <= 40; attempt++) {
      if (attempt > 1) sleep(Math.min(50 * attempt, 500));       // outside the prompt: a background process
      if (!rebuild) {
        require('./recall-catchup').catchUpArchives(db, clerkDir, st, pairing, { getSrc, setSrc, delSrc, listing, rotating, Rotated,
          addLines, idOfFd, idOfBuf, cache: cuCache, counts: counted, pairingDeps: { CHAT_TOOL, EP_TEXT, readable } });
      }
      if (rotating(clerkDir)) continue;
      const stats = { ok: true, added: 0, sources: 0 };
      const gen = listing(clerkDir);
      let fd = null;
      try { fd = fs.openSync(live, 'r'); } catch { /* no live log now */ }
      db.exec('BEGIN');
      try {
        // Skill rows stay: their hits and the skill_files mtimes must change together, and indexSkills (after COMMIT)
        // already re-reads every skill whose file changed (Uran's check on this fix).
        if (rebuild) for (const q of ["DELETE FROM hits WHERE src NOT LIKE 'skill:%'", 'DELETE FROM ep_state', 'DELETE FROM episodes', 'DELETE FROM sources']) db.exec(q);
        // Pairing state is built fresh INSIDE each attempt: the saved queue, the late prompts already indexed, an empty
        // session map. A rolled-back attempt leaves nothing behind (Uran, review of 50d2a1b9).
        pairing.attach(st, db, clerkDir, { CHAT_TOOL, EP_TEXT, readable });
        const dirtyAt = (() => { try { return fs.statSync(path.join(clerkDir, DIRTY_FILE)).mtimeMs; } catch { return 0; } })();
        if (!st.waitInfo.ok) throw new Rotated('the saved queue changed while it was read');
        const pub = new Map();
        for (const a of gen.list) {
          const seen = getSrc.get(a.key);
          if (seen && seen.size === a.size && seen.head === a.file) continue;
          let buf; try { buf = fs.readFileSync(path.join(clerkDir, a.file)); } catch (e) { if (e && e.code === 'ENOENT') throw new Rotated('an archive moved'); throw e; }
          if (a.file.endsWith('.gz')) { try { buf = zlib.gunzipSync(buf); } catch { continue; } }
          delSrc(a.key); st.ep = 0; st.cur = new Map();
          pub.set(a.key, addLines(st, a.key, buf.toString('utf8').split('\n')));
          setSrc.run(a.key, a.size, a.size, st.ep, a.file);   // head = which file of the pair was read
        }
        // A source whose archive is gone (pruned), and rows of older layouts (a '.gz' name as its own source).
        const keys = new Set(gen.list.map((x) => x.key));
        for (const row of db.prepare("SELECT name FROM sources WHERE name <> 'observations.jsonl'").all()) if (!keys.has(row.name)) delSrc(row.name);
        let id = null, from = 0;
        if (fd !== null) {
          // ONE open file for size, identity, data and the stored fingerprint.
          const size = fs.fstatSync(fd).size;
          const seen = getSrc.get('observations.jsonl');
          from = seen ? seen.offset : 0;
          st.ep = seen && seen.ep ? seen.ep : 0; st.cur = new Map();
          const same = seen && size >= seen.offset && (!seen.offset || (seen.head && idOfFd(fd, seen.offset) === seen.head));
          if (seen && !same) { delSrc('observations.jsonl'); from = 0; st.ep = 0; }
          if (size > from) {
            const buf = Buffer.alloc(size - from);
            fs.readSync(fd, buf, 0, buf.length, from);
            const end = buf.lastIndexOf(0x0a);
            if (end >= 0) {
              stats.added += addLines(st, 'observations.jsonl', buf.subarray(0, end).toString('utf8').split('\n'));
              from += end + 1;
            }
          }
          id = from ? idOfFd(fd, from) : null;
          setSrc.run('observations.jsonl', size, from, st.ep, id);
          stats.sources++;
        } else if (getSrc.get('observations.jsonl')) {
          delSrc('observations.jsonl');                     // the log is gone and no rotation is in flight
        }
        // The publication boundary: the same generation must still be on disk.
        const q = pairing.waitingPrompts(clerkDir);
        // A saved record handed over to the log during this attempt (claimed, appended, claim cleared) leaves the queue
        // looking unchanged; drainPending marks recall.dirty right after each such append (Uran, review of 03838003).
        let dirtyNow = 0; try { dirtyNow = fs.statSync(path.join(clerkDir, DIRTY_FILE)).mtimeMs; } catch { /* none */ }
        const moved = rotating(clerkDir) || listing(clerkDir).sig !== gen.sig || !q.ok || q.sig !== st.waitInfo.sig || dirtyNow !== dirtyAt ||
          (fd !== null ? !stillSame(live, fd, from, id) : fs.existsSync(live));
        if (moved) throw new Rotated('the logs changed during the build');
        db.exec('COMMIT');
        for (const [k, n] of pub) counted.set(k, n);
        const t = total(); stats.added += t.added; stats.sources += t.sources;   // each archive once
        stats.skills = require('./recall-skills').indexSkills(db, clerkDir);
        const sf = path.join(clerkDir, STAMP_FILE);
        fs.writeFileSync(sf, new Date(started).toISOString()); fs.utimesSync(sf, started / 1000, started / 1000);
        return stats;
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* committed or none */ }
        if (!(e instanceof Rotated)) throw e;
      } finally { if (fd !== null) fs.closeSync(fd); }
    }
    return { ok: false, why: 'rotating', ...total() };                    // no stamp: the refresh stays due
  } finally {
    try { db && db.close(); } catch { /* closed */ }
    unlock(clerkDir);
  }
}

/** Start a detached refresh when the last index run is older than maxAgeMs (or never ran). Never waits for it. */
function refreshInBackground(clerkDir, maxAgeMs = 10 * 60 * 1000) {
  try {
    if (!sqlite()) return false;
    const stamp = path.join(clerkDir, STAMP_FILE);
    // A recovered (late) record makes every generation started before it stale, whatever its age (Uran, 58004385).
    let dirty = 0; try { dirty = fs.statSync(path.join(clerkDir, DIRTY_FILE)).mtimeMs; } catch { /* none */ }
    if (fs.existsSync(stamp)) { const t = fs.statSync(stamp).mtimeMs; if (Date.now() - t < maxAgeMs && dirty <= t) return false; }
    const lockFile = path.join(clerkDir, LOCK_FILE);
    if (fs.existsSync(lockFile) && Date.now() - fs.statSync(lockFile).mtimeMs <= LOCK_STALE_MS) return false;
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, [path.join(__dirname, 'recall.js'), '--index', '--dir', clerkDir],
      { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, CLERK_OFF: '1' } });
    child.unref();
    return true;
  } catch { return false; }
}

module.exports = { sqlite, openReader, openWriter, docOf, readable, addLines, lock, unlock, buildIndex,
  refreshInBackground, INDEX_FILE, STAMP_FILE, LOCK_FILE, LOCK_STALE_MS, SCHEMA, ARCHIVE_RE };
