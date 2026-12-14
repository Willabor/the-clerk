// Local stand-in for Uran's install.cjs (same output lines), for runs without his Docker /base checkout.
// "base" = a copy of this tree with package.json 1.3.0 and MARKED recall-index.js / recall-catchup.js (a comment
// appended, so the bytes differ from the head). An install over it must replace both (Uran finding 4 on 822e2c17).
// Every write goes to a fresh temp folder. Run from the repo root.
const fs = require('node:fs'), p = require('node:path'), os = require('node:os'), { execFileSync } = require('node:child_process');
const head = process.cwd(), tmp = fs.mkdtempSync(p.join(os.tmpdir(), 'clerk-inst-'));
function call(cwd, file, env = {}) { return execFileSync(process.execPath, [file], { cwd, encoding: 'utf8', env: { ...process.env, ...env } }).trim(); }
const base = p.join(tmp, 'base');
fs.cpSync(head, base, { recursive: true, filter: (s) => !/[\\/](\.git|node_modules|tests)$/.test(s) });
const pkg = JSON.parse(fs.readFileSync(p.join(base, 'package.json'), 'utf8')); pkg.version = '1.3.0';
fs.writeFileSync(p.join(base, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
for (const f of ['recall-index.js', 'recall-catchup.js']) fs.appendFileSync(p.join(base, 'scripts', f), '\n// base marker\n');
const built = p.join(tmp, 'built');   // build-release writes dist/ next to itself: build in a copy, never in the tree
fs.cpSync(head, built, { recursive: true, filter: (s) => !/[\\/](\.git|node_modules|tests|dist)$/.test(s) });
const output = call(built, 'tools/build-release.js');
const bundle = JSON.parse(fs.readFileSync(output.split('\n')[0]));
console.log(JSON.stringify({ kind: 'bundle', version: bundle.version, inside: Buffer.from(bundle.files.VERSION.b64, 'base64').toString().trim(), includesCatchup: !!bundle.files['recall-catchup.js'] }));
function install(name, slot, src) {
  // Every child gets a disposable HOME and an isolated Git config (Uran P2 on 31f5b1eb): install.js edits the user's Git
  // ignore file, and a test must never touch the caller's home.
  const userHome = p.join(tmp, slot, 'home'); fs.mkdirSync(userHome, { recursive: true });
  const gitcfg = p.join(userHome, '.gitconfig'); if (!fs.existsSync(gitcfg)) fs.writeFileSync(gitcfg, '');
  const home = p.join(tmp, slot, 'clerk'), env = { CLERK_HOME: home, CLERK_SETTINGS: p.join(tmp, slot, 'settings.json'),
    HOME: userHome, USERPROFILE: userHome, XDG_CONFIG_HOME: p.join(userHome, '.config'), GIT_CONFIG_GLOBAL: gitcfg, GIT_CONFIG_NOSYSTEM: '1' };
  const message = call(src, 'install.js', env).split('\n').find((s) => s.includes('[1/4]')).trim();
  const active = JSON.parse(fs.readFileSync(p.join(home, 'active.json'))).active;
  const dir = p.join(home, 'versions', active);
  const same = (f) => fs.existsSync(p.join(dir, f)) && fs.readFileSync(p.join(head, 'scripts', f)).equals(fs.readFileSync(p.join(dir, f)));
  console.log(JSON.stringify({ kind: name, message, active, headIndex: same('recall-index.js'), headHelper: same('recall-catchup.js') }));
}
try { install('base', 'old', base); install('upgrade', 'old', head); install('clean', 'new', head); }
finally { fs.rmSync(tmp, { recursive: true, force: true }); }
