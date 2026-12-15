# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/).

## [1.3.4] - 2026-12-15

The recall hint, from real use (a store-computer question got 5 hints about other machines while the agent's own
plan already listed the named ones as done). Each has a test in `tests/test-v134.js` that fails on 1.3.3.

### Changed
- **Named things first**: a message that names a machine, host or plan (`gm1`, `nex-mm2`, `store-computers-cleanup`)
  puts the past work on that name first (then more key words, then newest). The hint searches a pool of 40, not 12.
- **Your plans on this**: the hint lists up to 2 plans the agent wrote (`write_plan` calls) on the subject, newest
  write date, before skills and past work.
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
