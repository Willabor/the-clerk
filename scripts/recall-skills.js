/**
 * CLERK — recall: the SKILLS section (v1.3).
 *
 * Two sources, merged per skill:
 *   1. the skill files ON DISK now — the project's `.claude/skills/<name>/SKILL.md` and the agent's own
 *      `~/.claude/skills/<name>/SKILL.md`. Skills written before the Clerk was installed were never logged, so the
 *      log alone would miss them (Willabor, 2026-12-13). Their full text goes into the search index.
 *   2. the LOG history — when each skill was created and changed.
 * A skill the log shows but whose file is gone is listed as deleted.
 *
 * CLERK_SKILL_DIRS (path-delimiter separated) replaces the two default folders; the tests use it.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { redact } = require('./redact');

const ARCHIVE_RE = /^observations_archive_.*\.jsonl(\.gz)?$/;
const SKILL_TEXT_MAX = 20000;

/** The skill folders of the project that owns clerkDir, plus the user's own. */
function skillRoots(clerkDir) {
  if (process.env.CLERK_SKILL_DIRS) {
    return process.env.CLERK_SKILL_DIRS.split(path.delimiter).filter(Boolean).map((d, i) => ({ dir: d, scope: i ? 'user' : 'project' }));
  }
  const project = path.dirname(path.dirname(clerkDir));   // <project>/.claude/clerk -> <project>
  const roots = [{ dir: path.join(project, '.claude', 'skills'), scope: 'project' }];
  const user = path.join(os.homedir(), '.claude', 'skills');
  if (path.resolve(user) !== path.resolve(roots[0].dir)) roots.push({ dir: user, scope: 'user' });
  return roots;
}

/** name + description from the YAML front matter (enough of it: single-line or folded values). */
function frontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out = { name: '', description: '' };
  if (!m) return out;
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^(name|description):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^[>|]-?$/.test(v)) {           // folded / literal block: take the indented lines that follow
      const parts = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) parts.push(lines[++i].trim());
      v = parts.join(' ');
    }
    out[kv[1]] = v.replace(/^["']|["']$/g, '');
  }
  return out;
}

function diskSkills(clerkDir) {
  const out = [];
  for (const { dir, scope } of skillRoots(clerkDir)) {
    let names;
    try { names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { continue; }
    for (const name of names) {
      const file = path.join(dir, name, 'SKILL.md');
      let st; try { st = fs.statSync(file); } catch { continue; }
      out.push({ name, scope, path: file, mtimeMs: Math.floor(st.mtimeMs) });
    }
  }
  return out;
}

/**
 * Put the current skill files into the index (tool 'SKILL', src 'skill:<path>'). A file is re-read only when its
 * mtime changed; a file that is gone leaves the index. Runs inside the caller's lock.
 */
function indexSkills(db, clerkDir) {
  db.exec('CREATE TABLE IF NOT EXISTS skill_files (path TEXT PRIMARY KEY, name TEXT, scope TEXT, description TEXT, mtime INTEGER)');
  const get = db.prepare('SELECT mtime FROM skill_files WHERE path = ?');
  const put = db.prepare('INSERT OR REPLACE INTO skill_files (path, name, scope, description, mtime) VALUES (?, ?, ?, ?, ?)');
  const delRows = db.prepare('DELETE FROM hits WHERE src = ?');
  const ins = db.prepare('INSERT INTO hits (text, ts, session, tool, src) VALUES (?, ?, ?, ?, ?)');
  const found = diskSkills(clerkDir);
  let changed = 0;
  db.exec('BEGIN');
  try {
    for (const s of found) {
      const seen = get.get(s.path);
      if (seen && seen.mtime === s.mtimeMs) continue;
      let body = '';
      try { body = fs.readFileSync(s.path, 'utf8'); } catch { continue; }
      const fm = frontMatter(body);
      const desc = redact(fm.description || '').text;
      const text = redact(`SKILL ${s.name}: ${desc}\n${body}`.slice(0, SKILL_TEXT_MAX)).text;
      delRows.run('skill:' + s.path);
      ins.run(text, new Date(s.mtimeMs).toISOString(), '', 'SKILL', 'skill:' + s.path);
      put.run(s.path, s.name, s.scope, desc, s.mtimeMs);
      changed++;
    }
    const live = new Set(found.map((s) => s.path));
    for (const row of db.prepare('SELECT path FROM skill_files').all()) {
      if (live.has(row.path)) continue;
      delRows.run('skill:' + row.path);
      db.prepare('DELETE FROM skill_files WHERE path = ?').run(row.path);
      changed++;
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return changed;
}

/**
 * Created/changed events of every SKILL.md in the raw log (not the index: it needs the full record). A create is a
 * Write answering "type":"create" or a shell `cat > …/SKILL.md`; any other Write/Edit is a change.
 * `response_preview` is the pre-1.1 field name and must still count.
 */
function logSkills(clerkDir) {
  const by = new Map();
  const files = fs.existsSync(clerkDir) ? fs.readdirSync(clerkDir).filter((f) => ARCHIVE_RE.test(f) || f === 'observations.jsonl') : [];
  for (const f of files) {
    let buf = fs.readFileSync(path.join(clerkDir, f));
    if (f.endsWith('.gz')) { try { buf = zlib.gunzipSync(buf); } catch { continue; } }
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.includes('SKILL.md')) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      if (r.type !== 'observation') continue;
      const s = String(r.summary || '');
      let name = null; let create = false;
      if (r.tool === 'Write' || r.tool === 'Edit' || r.tool === 'MultiEdit') {
        const m = /skills[\\/]([A-Za-z0-9_-]+)[\\/]SKILL\.md/.exec(s);
        if (m) { name = m[1]; create = r.tool === 'Write' && /"type":"create"/.test(String(r.response || '') + String(r.response_preview || '')); }
      } else if (r.tool === 'Bash') {
        const m = /(?:cat|tee)\s*>+\s*"?[^\s"]*skills[\\/]([A-Za-z0-9_-]+)[\\/]SKILL\.md/.exec(s);
        if (m) { name = m[1]; create = true; }
      }
      if (!name) continue;
      const e = by.get(name) || { name, created: '', first: r.ts, last: r.ts, changes: 0 };
      if (create && (!e.created || r.ts < e.created)) e.created = r.ts;
      if (r.ts < e.first) e.first = r.ts;
      if (r.ts > e.last) e.last = r.ts;
      e.changes++;
      by.set(name, e);
    }
  }
  return by;
}

/**
 * One row per skill: on disk and/or in the log. Order: by created date (or first seen); skills the log never saw
 * (made before the Clerk) come first, ordered by name, because their real date is unknown.
 */
function skillsTimeline(clerkDir) {
  const fromLog = logSkills(clerkDir);
  const rows = new Map();
  for (const s of diskSkills(clerkDir)) {
    let desc = '';
    try { desc = frontMatter(fs.readFileSync(s.path, 'utf8')).description; } catch { /* unreadable */ }
    const key = s.name;
    if (rows.has(key)) continue;   // the project copy wins over a same-name user copy
    rows.set(key, { name: s.name, scope: s.scope, path: s.path, description: redact(desc).text, onDisk: true,
      inLog: false, created: '', first: '', last: new Date(s.mtimeMs).toISOString(), changes: 0 });
  }
  for (const [name, e] of fromLog) {
    const row = rows.get(name) || { name, scope: '', path: '', description: '', onDisk: false, last: '' };
    Object.assign(row, { inLog: true, created: e.created, first: e.first, changes: e.changes,
      last: row.last && row.last > e.last ? row.last : e.last });
    rows.set(name, row);
  }
  const key = (r) => (r.inLog ? '1' + (r.created || r.first) : '0' + r.name);
  return [...rows.values()].sort((a, b) => (key(a) < key(b) ? -1 : 1));
}

module.exports = { skillRoots, frontMatter, diskSkills, indexSkills, logSkills, skillsTimeline };
