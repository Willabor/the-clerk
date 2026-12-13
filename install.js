#!/usr/bin/env node
/**
 * The Clerk — Installer
 * Installs the scripts as ~/.claude/clerk/versions/<v>/ behind the launcher ~/.claude/clerk/run.js, and registers hooks
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const CLERK_HOME = process.env.CLERK_HOME || path.join(os.homedir(), '.claude', 'clerk');
const SETTINGS_FILE = process.env.CLERK_SETTINGS || path.join(os.homedir(), '.claude', 'settings.json');
const SRC_DIR = path.join(__dirname, 'scripts');
// The script list and the hook registration live in scripts/hooks.js, shared with the auto-updater.
const { SCRIPTS } = require('./scripts/hooks');
const VERSION = require('./package.json').version;

/** --update-url <url> --update-pubkey <64 hex> [--channel stable|test]: turn on auto-update (v1.3). */
function updateArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--update-url') o.url = argv[++i];
    else if (argv[i] === '--update-pubkey') o.pubkey = argv[++i];
    else if (argv[i] === '--channel') o.channel = argv[++i];
  }
  return o;
}

function install() {
  console.log('');
  console.log('  The Clerk — Installing...');
  console.log('  ========================');
  console.log('');

  // 1-3. Install as versions/<v> behind the stable launcher run.js (scripts/versions.js): self-tested, probed in a
  //      new process, made active, hooks pointed at run.js. An existing scripts/ folder (v1.2) is never touched, so
  //      a stop at any point leaves the hooks with a working copy.
  const files = {};
  for (const script of SCRIPTS) {
    const src = path.join(SRC_DIR, script);
    if (!fs.existsSync(src)) throw new Error(`${script} not found in ${SRC_DIR}`);
    files[script] = fs.readFileSync(src);
  }
  files.VERSION = VERSION + '\n';
  fs.mkdirSync(CLERK_HOME, { recursive: true });
  const h = require('./scripts/versions').installVersion(CLERK_HOME, VERSION, files, SETTINGS_FILE);
  console.log(`  [1/4] Installed v${VERSION}: ${SCRIPTS.length} scripts in ${path.join(CLERK_HOME, 'versions', VERSION)}`);
  console.log(`  [2/4] Active version v${VERSION} (launcher ${path.join(CLERK_HOME, 'run.js')})`);
  if (h.hooks !== 'ok') { console.log(`  [3/4] WARNING: hooks NOT registered (${h.error}) — fix settings.json and re-run`); process.exitCode = 2; }
  else if (h.changed.length) console.log(`  [3/4] Hooks registered/updated in settings.json: ${h.changed.join(', ')}`);
  else console.log('  [3/4] Hooks already registered in settings.json');

  // Auto-update (v1.3): only when asked for. Without update.json the Clerk never contacts any server.
  const up = updateArgs(process.argv.slice(2));
  if (up.url || up.pubkey) {
    if (!up.url || !/^https?:\/\//.test(up.url) || !/^[0-9a-f]{64}$/i.test(up.pubkey || '')) {
      throw new Error('auto-update needs --update-url http(s)://... AND --update-pubkey <64 hex>');
    }
    const cfg = { url: up.url.replace(/\/+$/, ''), channel: up.channel || 'stable', pubkey: up.pubkey.toLowerCase() };
    fs.writeFileSync(path.join(CLERK_HOME, 'update.json'), JSON.stringify(cfg, null, 2) + '\n');
    console.log(`  [+]   Auto-update ON: channel "${cfg.channel}" from ${cfg.url}`);
  } else if (fs.existsSync(path.join(CLERK_HOME, 'update.json'))) {
    console.log('  [+]   Auto-update stays as configured (update.json kept)');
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
