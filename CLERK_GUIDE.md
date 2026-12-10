# The Clerk — Automated Session Documentation System

**Version:** 1.0
**Built:** 2026-03-06
**Location:** `C:\Users\wail_\.claude\clerk\`

---

## What Is The Clerk?

The Clerk is an invisible, automated documentation system that records everything Claude does during a session. Like a court clerk, it silently observes and writes down every action — you never interact with it, never tell it what to do, and never see it working.

It uses Claude Code's **hooks** feature to passively capture tool calls and store them in per-project log files.

---

## How It Works

```
You start a Claude Code session
    ↓
SessionStart hook fires automatically
    ↓
Clerk checks: does this project have a clerk database?
  YES → reads recent history, injects status into Claude's context
  NO  → creates .claude/clerk/ directory, starts fresh
    ↓
Claude works normally — you notice nothing
    ↓
PostToolUse hook fires on EVERY tool call
    ↓
Clerk captures: tool name, summary, files touched, timestamp
    ↓
Appends to {project}/.claude/clerk/observations.jsonl
    ↓
Session ends → Stop hook records session_end marker
    ↓
Next session → Clerk injects recent history as context
```

### What Gets Captured

**Your messages:**
- Every prompt you type (truncated to 500 chars)

**Every tool call Claude makes:**
- **Bash** commands and output previews
- **Read/Write/Edit** file operations (which files, what changed)
- **Grep/Glob** searches (what patterns, where)
- **Agent** spawns (what type, what task)
- **MCP tool calls** (Vikunja, Playwright, email, etc.)
- **Web searches and fetches**
- **Messages** between team agents

### What Does NOT Get Captured

- Claude's reasoning/thinking
- Full file contents (only file paths + previews)
- Meta tools: TodoRead, AskUserQuestion, ToolSearch, TaskList, etc.

---

## Where Data Lives

### Scripts (global — shared across all projects)
```
C:\Users\wail_\.claude\clerk\
├── scripts\
│   ├── capture.js        # PostToolUse hook — records observations
│   ├── session-start.js  # SessionStart hook — injects status + context
│   └── session-end.js    # Stop hook — marks session end
├── CLERK_GUIDE.md        # This file
```

### Data (per-project — local to each project folder)
```
{project_folder}\.claude\clerk\
├── observations.jsonl    # All observations (append-only log)
└── DISABLED              # Touch this file to disable clerk here
```

Each project gets its own `observations.jsonl`. The file grows over time — one JSON record per line.

---

## How To Know It's Working

### Session Start Indicator

When you start a new session, Claude will see a status line injected by the clerk:

```
[CLERK] Online | Project: NEXUS-BUSINESS-ASSISTANT | 247 records across 12 sessions
```

Claude will naturally mention this in its greeting. If you don't see any mention of the Clerk — it's either disabled or not working.

### Check the Log File

Open the observations file for your project:

```bash
# From your project folder:
tail -5 .claude/clerk/observations.jsonl

# Count total observations:
wc -l .claude/clerk/observations.jsonl

# See unique sessions:
node -e "
  const lines = require('fs').readFileSync('.claude/clerk/observations.jsonl','utf8').trim().split('\n');
  const sessions = new Set(lines.map(l => { try { return JSON.parse(l).session } catch { return null } }).filter(Boolean));
  console.log(sessions.size + ' sessions');
"
```

### Check File Size

The `observations.jsonl` file should grow after every session:

```bash
ls -la .claude/clerk/observations.jsonl
```

---

## How To Control The Clerk

### Disable for a Specific Project

Create a `DISABLED` file in that project's clerk directory:

```bash
# From the project folder:
mkdir -p .claude/clerk
touch .claude/clerk/DISABLED
```

### Re-enable for a Specific Project

```bash
rm .claude/clerk/DISABLED
```

### Disable Temporarily (All Projects)

Set the environment variable before launching Claude:

```bash
CLERK_OFF=1 claude
```

Or in your shell profile for a longer period:
```bash
export CLERK_OFF=1
```

Remove it to re-enable:
```bash
unset CLERK_OFF
```

### Disable Globally (Remove Hooks)

Edit `C:\Users\wail_\.claude\settings.json` and remove the entire `"hooks"` section. The Clerk stops completely.

### Re-enable Globally

Add the hooks section back to `settings.json` (see Installation section below).

---

## Installation (Already Done)

The Clerk is configured via four hooks in `~/.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node C:/Users/wail_/.claude/clerk/scripts/session-start.js",
            "timeout": 15000
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node C:/Users/wail_/.claude/clerk/scripts/user-prompt.js",
            "timeout": 5000
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node C:/Users/wail_/.claude/clerk/scripts/capture.js",
            "timeout": 5000
          }
        ]
      }
    ],
    "Stop": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node C:/Users/wail_/.claude/clerk/scripts/session-end.js",
            "timeout": 10000
          }
        ]
      }
    ]
  }
}
```

---

## Data Format

### observations.jsonl

Each line is a JSON object. Three types of records:

**Session Start:**
```json
{"type":"session_start","ts":"2026-03-06T14:30:00.000Z","session":"abc123","cwd":"C:\\project"}
```

**User Prompt:**
```json
{"type":"user_prompt","ts":"2026-03-06T14:30:05.000Z","session":"abc123","message":"fix the login bug on the dashboard"}
```

**Observation (tool call):**
```json
{
  "type": "observation",
  "ts": "2026-03-06T14:31:15.000Z",
  "session": "abc123",
  "tool": "Bash",
  "summary": "cmd: npm test",
  "files": [],
  "response_preview": "All 15 tests passed..."
}
```

**Session End:**
```json
{"type":"session_end","ts":"2026-03-06T15:45:00.000Z","session":"abc123"}
```

### Querying the Data

**Last 20 observations:**
```bash
node -e "
  const lines = require('fs').readFileSync('.claude/clerk/observations.jsonl','utf8').trim().split('\n');
  const obs = lines.map(l => { try { return JSON.parse(l) } catch { return null } })
    .filter(o => o && o.type === 'observation').slice(-20);
  obs.forEach(o => console.log(new Date(o.ts).toLocaleString(), o.tool, '-', o.summary));
"
```

**All files modified in last session:**
```bash
node -e "
  const lines = require('fs').readFileSync('.claude/clerk/observations.jsonl','utf8').trim().split('\n');
  const records = lines.map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean);
  const lastSession = records.filter(r => r.type === 'observation').slice(-1)[0]?.session;
  const files = new Set();
  records.filter(r => r.session === lastSession && r.files)
    .forEach(r => r.files.forEach(f => files.add(f)));
  files.forEach(f => console.log(f));
"
```

**Sessions summary:**
```bash
node -e "
  const lines = require('fs').readFileSync('.claude/clerk/observations.jsonl','utf8').trim().split('\n');
  const records = lines.map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean);
  const sessions = {};
  records.forEach(r => {
    if (!sessions[r.session]) sessions[r.session] = { start: r.ts, count: 0 };
    if (r.type === 'observation') sessions[r.session].count++;
    if (r.type === 'session_end') sessions[r.session].end = r.ts;
  });
  Object.entries(sessions).forEach(([id, s]) => {
    console.log(new Date(s.start).toLocaleString(), '|', s.count, 'observations', s.end ? '| completed' : '| in progress');
  });
"
```

---

## Troubleshooting

### Clerk not showing status at session start

1. Check hooks are in `~/.claude/settings.json`
2. Check Node.js is available: `node --version`
3. Check scripts exist: `ls ~/.claude/clerk/scripts/`
4. Check DISABLED file doesn't exist: `ls .claude/clerk/DISABLED`
5. Check env: `echo $CLERK_OFF` (should be empty)

### observations.jsonl not growing

1. Same checks as above
2. Try running the capture script manually:
   ```bash
   echo '{"session_id":"test","cwd":"C:/Users/wail_/test","tool_name":"Bash","tool_input":{"command":"echo hi"},"tool_response":"hi"}' | node ~/.claude/clerk/scripts/capture.js
   ```
3. Check for write permissions in `.claude/clerk/`

### Clerk is slowing down sessions

The capture script has a 5-second timeout. If it's timing out:
1. Check disk space
2. Check if `observations.jsonl` is extremely large (>100MB)
3. Consider archiving old data (see Maintenance section)

### Want to reset a project's data

```bash
rm .claude/clerk/observations.jsonl
```

Next session will start fresh.

---

## Maintenance

### Archive Old Data

If `observations.jsonl` gets large (>50MB), archive it:

```bash
cd .claude/clerk
mv observations.jsonl observations_archive_$(date +%Y%m%d).jsonl
```

Next session creates a fresh file. Old data is preserved in the archive file.

### Backup

The clerk data lives inside your project folder, so it's automatically backed up by whatever backup system you use for the project (Dropbox, git, etc.).

If you don't want clerk data in git, add to `.gitignore`:
```
.claude/clerk/
```

---

## Architecture Notes

- **Zero dependencies** — Uses only Node.js built-in modules (fs, path)
- **Append-only** — observations.jsonl is never modified, only appended to
- **Crash-safe** — If a hook fails, it always exits 0 so Claude is never blocked
- **Fire-and-forget** — PostToolUse hook writes and exits, no waiting
- **Invisible** — All hooks return `suppressOutput: true`
- **Per-project isolation** — Each project folder has its own independent log

---

## Future Enhancements (Not Yet Built)

- [ ] AI summarization on session end (compress raw observations into session narrative)
- [ ] SQLite upgrade (for complex querying across sessions)
- [ ] Web viewer (browse session history in browser)
- [ ] Cross-project search (find observations across all projects)
- [ ] Agent detection (tag observations with which agent was active)
- [ ] PreCompact hook (inject recent observations before context compaction)

---

*Built for NEXUS Retail Empire. Inspired by claude-mem architecture, simplified for reliability.*
