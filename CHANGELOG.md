# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/).

## [Unreleased]

## [1.3.5] - 2026-12-30

### Fixed
- `recall.js` run from a subfolder of the agent's folder (a repo the shell moved into) searched an empty folder and
  printed "0 hit(s)". It now walks up to the nearest folder with a log (stopping below the home folder and the drive
  root) and names the log it searched. No log found: exit 2 with the folder named, never "0 hits". Found 2026-12-30:
  an agent read "0 hits" and reported its history lost while 14 archives held it. Test: `tests/test-recall-dir.js`.
- A log is used only when it is the agent's own: never the Clerk install's or a drive root's, also not through a
  link or junction. Logs that change while recall reads them (rotation, a re-pointed link) give exit 2 "changed while
  it was read", never a partial or foreign answer. A linked `recall.db` of another store is not used. Words that are
  all too common give exit 2. 7 GPT review rounds (PR #6).

## [1.3.4] - 2026-12-15

The recall hint, from real use (a store-computer question got 5 hints about other machines while the agent's own
plan already listed the named ones as done), and Uran's review of ce91a67b. Tests: `tests/test-v134.js` and his
replay `tests/review-ce91a67b` (29 checks, build and rebuild; run by `tests/test-review-ce91.js` on Linux).

### Changed
- **Named things first**: a message that names a machine, host or plan (`gm1`, `nex-mm2`, `store-computers-cleanup`)
  puts the past work on that name first (then more key words, then newest). The hint searches a pool of 40, not 12.
  Names are found before the length cut and have their own room (6) next to the 12 topic words.
- **Whole identifiers**: every word match (key-word counts, names, plans, skills) is a whole, case-insensitive
  identifier (`scripts/recall-words.js`): `gm1` is not in `gm10`, `store-computers-cleanup` is not in
  `store-computers-cleanup-old`. Only a real UUID shape is dropped as an ID (`inventory-sync-pricing` is a slug).
- **Your plans on this**: up to 2 plans the agent SAVED (`write_plan` on any MCP server, the exact method) on the
  subject, before skills and past work. The plan, project, channel and DM recipient are read from the whole record at
  index time (`scripts/recall-planmeta.js`), so the text limit and the field order do not matter. A save counts only
  with a positive answer ("created/updated ... as version N"); an error answer or none is never history. The date is
  the newest successful save of that plan identity, also when only an older save matched the words. Plans that carry
  a name of the message come first. A one-word message admits a plan by that one word (as for past work).
- Plan identity is Spike Chat's own (`mcp-plans.mjs`, `store-plans.mjs`): canonical project/channel/slug
  (Desktop-Setup is saved and matched as desktop-setup), `to` ignored when a channel is given, the DM recipient kept
  as written when not. Grouping uses the full identity (a hash in the header), never a display cut. Names up to 200
  characters are kept whole; a longer plan name is never shown (a shortened name cannot be called).
- Stored text: inside a value that is JSON (MCP arguments, object responses) a space after each escape that ends in a
  letter (a real line break before "GM1" was "nGM1"); plain text (Read/Edit/Bash paths and commands, string
  responses) is never changed, so C:\nex-mm2 stays nex-mm2. A channel plan write's ignored `to` is not indexed. And
  the 1500-character cut never leaves part of an identifier (GM10 cut to GM1). Words up to 200 characters are whole.
- Index schema 5 (4 existed only in prerelease builds): an older index is not read and is rebuilt in the background at the next session start. If the old
  file cannot be removed (EBUSY), it is emptied in one transaction first; if that fails too, it stays the old schema.
- Stop words: `check needed ones couple` (generic request words that matched unrelated records).
- `tests/test-review-f086.js` fails when any of Uran's controls exits non-zero, is killed or does not start.

## [1.2.0] - 2026-12-10

Five fixes from a review of the installed copy (Willabor: "Go 1-5"). Each has a test that fails on v1.1.

### Fixed
- **Redaction gaps** (measured): JSON-quoted secrets (`"password":"…"`, also inside JSON-encoded responses),
  Spike Chat GPT tokens `gpto_/gptr_`, Tailscale `tskey-`, `-p<password>` after 7z/mysql. `tests/test-redact.js`.
- **Wrong folder**: logs went to the shell's CURRENT folder, so `cd` made stray `.claude/clerk` folders (one nested
  inside the log folder itself; some were committed to a repo). Now the project folder (`CLAUDE_PROJECT_DIR`), never
  below a `.claude` folder. The installer adds `.claude/clerk/` to git's global ignore file.
- **Size**: the log also rotates during a long session (capture hook, one process at a time via a lock file);
  archives are gzipped (read back and compared before the plain copy is removed); plain archives from older versions
  are compressed a few per session start. `archives.json` keeps real record counts. Nothing is pruned.
- **session_end at every reply**: the Stop hook now writes `turn_end`; a new SessionEnd hook (`session-close.js`)
  writes `session_end` with its reason.
- **Installer**: copies every script (helpers included) and adds missing hook EVENTS on upgrade.

### Added
- `search.js` reads `.jsonl.gz` archives.

## [1.1.0] - 2026-08-18 (pushed 2026-12-10)

Recorded from the copy installed on Willabor's laptop: it ran for months but was never pushed here.

### Added
- `redact.js`: credential shapes are replaced by a visible `[REDACTED:<kind>]` before anything is written.
- `search.js`: search the logs.
- `secure.js` + `harden.js`: check, and on request restrict, who can read the logs (Windows ACLs measured, not assumed).

### Changed
- Commands, responses and prompts are kept WHOLE (no truncation); redaction protects secrets instead.
- New log files are created 0600.

## [1.0.0] - 2026-03-06

### Added
- Initial release
- **SessionStart hook** — Context injection with recent session history, auto-rotation at 10 MB, archive fallback for context continuity
- **PostToolUse hook** — Tool-specific summarization for Bash, Read, Write, Edit, Grep, Glob, Agent, MCP, and more
- **UserPromptSubmit hook** — User message recording with 500-char truncation
- **Stop hook** — Session end markers
- **Per-project isolation** — Each project gets its own `observations.jsonl`
- **Auto-rotation** — Rotates at 10 MB with statistical summaries preserving context
- **Three kill switches** — `DISABLED` file (per-project), `CLERK_OFF=1` env (per-session), uninstall (global)
- **Installer/Uninstaller** — `install.js` and `uninstall.js` for easy setup and removal
- Cross-platform support (Windows, macOS, Linux)
