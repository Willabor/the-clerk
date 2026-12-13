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
const LOCK_FILE = 'recall.lock';
const LOCK_STALE_MS = 10 * 60 * 1000;
const READER_BUSY_MS = 100;
const TEXT_MAX = 1500;          // chars of one record kept in the index
const SCHEMA = 3;               // 3: per-session episodes, live-file identity, WAL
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
  let db = new sq.DatabaseSync(file);
  const ver = db.prepare('PRAGMA user_version').get().user_version;
  const empty = !db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'hits'").get();
  if (!empty && ver !== SCHEMA) {
    db.close();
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
    text = [r.summary, r.response || r.response_preview].filter(Boolean).join(' | ');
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
    if (!d) continue;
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
class Rotated extends Error {}

/**
 * Bring the index up to date. Archives are immutable: indexed once by name+size. The live file is read from its
 * last offset; when it is a different file (shrank, or its first bytes changed: rotation) its rows are dropped and
 * it starts over, so a record is never counted twice. Only COMPLETE lines are indexed.
 */
function buildIndex(clerkDir, { rebuild = false } = {}) {
  if (!fs.existsSync(clerkDir)) return { ok: false, why: 'no clerk dir' };
  if (!sqlite()) return { ok: false, why: 'node:sqlite unavailable' };
  if (!lock(clerkDir)) return { ok: false, why: 'locked' };
  const stats = { ok: true, added: 0, sources: 0 };
  let db;
  try {
    if (rebuild) for (const f of [INDEX_FILE, INDEX_FILE + '-wal', INDEX_FILE + '-shm']) { try { fs.unlinkSync(path.join(clerkDir, f)); } catch { /* none */ } }
    db = openWriter(clerkDir);
    const getSrc = db.prepare('SELECT size, offset, ep, head FROM sources WHERE name = ?');
    const setSrc = db.prepare('INSERT OR REPLACE INTO sources (name, size, offset, ep, head) VALUES (?, ?, ?, ?, ?)');
    const del = ['DELETE FROM hits WHERE src = ?', 'DELETE FROM ep_state WHERE src = ?'].map((q) => db.prepare(q));
    const delEps = db.prepare('DELETE FROM episodes WHERE ep >= ? AND ep < ?');
    // An episode id is <src>#...; '$' sorts right after '#', so [src#, src$) is exactly that source's episodes.
    const delSrc = (s) => { for (const q of del) q.run(s); delEps.run(s + '#', s + '$'); };
    const st = { ep: 0, cur: new Map(),
      ins: db.prepare('INSERT INTO hits (text, ts, session, tool, src, ep) VALUES (?, ?, ?, ?, ?, ?)'),
      getState: db.prepare('SELECT ep FROM ep_state WHERE src = ? AND session = ?'),
      setState: db.prepare('INSERT OR REPLACE INTO ep_state (src, session, ep) VALUES (?, ?, ?)'),
      setAsk: db.prepare('INSERT INTO episodes (ep, ask, ask_ts) VALUES (?, ?, ?) ON CONFLICT(ep) DO UPDATE SET ask = excluded.ask, ask_ts = excluded.ask_ts'),
      setTold: db.prepare('INSERT INTO episodes (ep, told, told_ts) VALUES (?, ?, ?) ON CONFLICT(ep) DO UPDATE SET told = excluded.told, told_ts = excluded.told_ts') };
    const tx = (fn) => { db.exec('BEGIN'); try { fn(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } };
    for (let attempt = 1; ; attempt++) {
      try {
        const names = fs.readdirSync(clerkDir).filter((f) => ARCHIVE_RE.test(f)).sort();
        for (const name of names) {
          const full = path.join(clerkDir, name);
          const size = fs.statSync(full).size;
          const seen = getSrc.get(name);
          if (seen && seen.size === size) continue;
          let buf = fs.readFileSync(full);
          if (name.endsWith('.gz')) { try { buf = zlib.gunzipSync(buf); } catch { continue; } }
          tx(() => {
            delSrc(name); st.ep = 0; st.cur = new Map();
            stats.added += addLines(st, name, buf.toString('utf8').split('\n'));
            setSrc.run(name, size, size, st.ep, null);
          });
          stats.sources++;
        }
        // A source whose archive file is gone (pruned) leaves the index too.
        for (const row of db.prepare("SELECT name FROM sources WHERE name <> 'observations.jsonl'").all()) {
          if (!names.includes(row.name)) tx(() => { delSrc(row.name); db.prepare('DELETE FROM sources WHERE name = ?').run(row.name); });
        }
        const live = path.join(clerkDir, 'observations.jsonl');
        if (fs.existsSync(live)) {
          // ONE open file for size, identity, data and the stored fingerprint; before the commit the path must still be
          // that file, else the transaction is rolled back and the whole build retried from a fresh listing.
          const fd = fs.openSync(live, 'r');
          try {
            const size = fs.fstatSync(fd).size;
            const seen = getSrc.get('observations.jsonl');
            let from = seen ? seen.offset : 0;
            st.ep = seen && seen.ep ? seen.ep : 0; st.cur = new Map();
            tx(() => {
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
              const id = from ? idOfFd(fd, from) : null;
                  if (!stillSame(live, fd, from, id)) throw new Rotated('the live log changed during the build');
              setSrc.run('observations.jsonl', size, from, st.ep, id);
            });
          } finally { fs.closeSync(fd); }
          stats.sources++;
        }
        break;
      } catch (e) {
        if (!(e instanceof Rotated) || attempt >= 5) throw e;
        stats.added = 0; stats.sources = 0;                  // the rolled-back rows are counted again
      }
    }
    stats.skills = require('./recall-skills').indexSkills(db, clerkDir);
    fs.writeFileSync(path.join(clerkDir, STAMP_FILE), new Date().toISOString());
    return stats;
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
    if (fs.existsSync(stamp) && Date.now() - fs.statSync(stamp).mtimeMs < maxAgeMs) return false;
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
