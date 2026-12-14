#!/usr/bin/env node
/**
 * Build the auto-update bundle of this version: dist/clerk-<version>.json = { name, version, files: { <script>:
 * { sha256, b64 } } } with every script of scripts/hooks.js SCRIPTS plus VERSION. The release owner then signs the
 * EXACT bytes (Ed25519, hex, into clerk-<version>.json.sig) on the machine that holds the key, and the server
 * operator publishes the two files plus a channel pointer:
 *   clerk-test.json / clerk-stable.json = { "version": "<version>", "bundle": "clerk-<version>.json" }
 * Usage: node tools/build-release.js            (prints the path and sha256 of the bundle)
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = path.join(__dirname, '..');
const version = require(path.join(root, 'package.json')).version;
const { SCRIPTS } = require(path.join(root, 'scripts', 'hooks.js'));
const files = {};
const add = (name, buf) => { files[name] = { sha256: crypto.createHash('sha256').update(buf).digest('hex'), b64: buf.toString('base64') }; };
for (const f of SCRIPTS) {
  const full = path.join(root, 'scripts', f);
  if (!fs.existsSync(full)) { console.error('missing scripts/' + f); process.exit(2); }
  add(f, fs.readFileSync(full));
}
add('VERSION', Buffer.from(version + '\n'));
const out = path.join(root, 'dist', `clerk-${version}.json`);
fs.mkdirSync(path.dirname(out), { recursive: true });
const bytes = Buffer.from(JSON.stringify({ name: 'the-clerk', version, files }));
fs.writeFileSync(out, bytes);
console.log(`${out}\n${Object.keys(files).length} files, ${bytes.length} bytes, sha256 ${crypto.createHash('sha256').update(bytes).digest('hex')}`);
