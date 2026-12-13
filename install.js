#!/usr/bin/env node
/**
 * The Clerk — Installer
 * Copies hook scripts to ~/.claude/clerk/scripts/ and registers hooks in settings.json
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const CLERK_DIR = path.join(os.homedir(), '.claude', 'clerk', 'scripts');
const SETTINGS_FILE = path.join(os.homedir(), '.claude', 'settings.json');
// Every script the hooks need, including the helpers they require (v1.1 installs were hand-copied: the list
// here had only the four hooks, so a reinstall from this repo would have dropped redaction).
const SCRIPTS = ['session-start.js', 'capture.js', 'user-prompt.js', 'session-end.js', 'session-close.js',
  'common.js', 'rotate.js', 'redact.js', 'search.js', 'secure.js', 'harden.js', 'recall.js', 'recall-skills.js'];
const SRC_DIR = path.join(__dirname, 'scripts');

function getHooksConfig() {
  // Use forward slashes for cross-platform compatibility
  const scriptsPath = CLERK_DIR.replace(/\\/g, '/');
  return {
    SessionStart: [{
      matcher: '',
      hooks: [{
        type: 'command',
        command: `node ${scriptsPath}/session-start.js`,
        timeout: 15000
      }]
    }],
    UserPromptSubmit: [{
      matcher: '',
      hooks: [{
        type: 'command',
        command: `node ${scriptsPath}/user-prompt.js`,
        timeout: 5000
      }]
    }],
    PostToolUse: [{
      matcher: '',
      hooks: [{
        type: 'command',
        command: `node ${scriptsPath}/capture.js`,
        timeout: 5000
      }]
    }],
    Stop: [{
      matcher: '',
      hooks: [{
        type: 'command',
        command: `node ${scriptsPath}/session-end.js`,
        timeout: 10000
      }]
    }],
    SessionEnd: [{
      matcher: '',
      hooks: [{
        type: 'command',
        command: `node ${scriptsPath}/session-close.js`,
        timeout: 10000
      }]
    }]
  };
}

function install() {
  console.log('');
  console.log('  The Clerk — Installing...');
  console.log('  ========================');
  console.log('');

  // 1. Create scripts directory
  fs.mkdirSync(CLERK_DIR, { recursive: true });
  console.log(`  [1/4] Created ${CLERK_DIR}`);

  // 2. Copy scripts
  let copied = 0;
  for (const script of SCRIPTS) {
    const src = path.join(SRC_DIR, script);
    const dest = path.join(CLERK_DIR, script);
    if (!fs.existsSync(src)) {
      console.log(`  WARNING: ${script} not found in ${SRC_DIR}`);
      continue;
    }
    fs.copyFileSync(src, dest);
    copied++;
  }
  console.log(`  [2/4] Copied ${copied} scripts`);

  // 3. Update settings.json
  let settings = {};
  if (fs.existsSync(SETTINGS_FILE)) {
    try {
      settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
    } catch {
      console.log('  WARNING: Could not parse existing settings.json — creating new one');
      settings = {};
    }
  }

  // Per EVENT: add the Clerk handler where that event has none. (v1.0 checked once for the whole file, so an
  // upgrade never added a new event such as SessionEnd.)
  settings.hooks = settings.hooks || {};
  const added = [];
  for (const [event, handlers] of Object.entries(getHooksConfig())) {
    const list = settings.hooks[event] || (settings.hooks[event] = []);
    if (!JSON.stringify(list).includes('clerk/scripts/')) { list.push(...handlers); added.push(event); }
  }
  if (added.length) {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
    console.log(`  [3/4] Registered hooks in settings.json: ${added.join(', ')}`);
  } else {
    console.log('  [3/4] Hooks already registered in settings.json — updating scripts only');
  }

  // 4. Keep logs out of git on this machine: the logs are a transcript of everything the agent did, and before
  //    v1.2 stray log folders were committed to a project repo. Uses git's default global ignore file
  //    (~/.config/git/ignore) unless core.excludesFile names another; git config itself is not changed.
  try {
    const { spawnSync } = require('child_process');
    const r = spawnSync('git', ['config', '--global', '--path', '--get', 'core.excludesFile'], { encoding: 'utf8' });
    const ignoreFile = (r.stdout || '').trim() || path.join(os.homedir(), '.config', 'git', 'ignore');
    const cur = fs.existsSync(ignoreFile) ? fs.readFileSync(ignoreFile, 'utf8') : '';
    if (!/^\.claude\/clerk\/?\s*$/m.test(cur)) {
      fs.mkdirSync(path.dirname(ignoreFile), { recursive: true });
      const NL = '\n';
      fs.appendFileSync(ignoreFile, (cur && !cur.endsWith(NL) ? NL : '') + '# The Clerk session logs (never commit)' + NL + '.claude/clerk/' + NL);
      console.log(`  [4/4] Added .claude/clerk/ to ${ignoreFile}`);
    } else console.log(`  [4/4] .claude/clerk/ already ignored in ${ignoreFile}`);
  } catch (e) { console.log(`  [4/4] WARNING: could not update the global git ignore: ${e.message}`); }

  console.log('');
  console.log('  Installation complete!');
  console.log('');
  console.log('  The Clerk will activate on your next Claude Code session.');
  console.log('  You will see "[CLERK] Online" at the start of each session.');
  console.log('');
  console.log('  Session data is stored per-project at:');
  console.log('    {project}/.claude/clerk/observations.jsonl');
  console.log('');
  console.log('  To disable per-project:  touch .claude/clerk/DISABLED');
  console.log('  To disable temporarily:  CLERK_OFF=1 claude');
  console.log('  To uninstall:            node uninstall.js');
  console.log('');
}

try {
  install();
} catch (err) {
  console.error('  Installation failed:', err.message);
  process.exit(1);
}
