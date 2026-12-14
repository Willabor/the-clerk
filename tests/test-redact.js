#!/usr/bin/env node
/**
 * The Clerk — redaction tests. Every "caught" case is a shape seen on our machines; every "kept" case is
 * ordinary text that a too-broad rule would destroy. CLERK_REDACT=<path> runs the same cases against another
 * redact.js (used to prove the v1.2 cases FAIL on v1.1).
 * Fake values only: none of these strings is a real credential.
 */
'use strict';
const path = require('path');
const { redact } = require(process.env.CLERK_REDACT || path.join(__dirname, '..', 'scripts', 'redact.js'));

let passed = 0, failed = 0;
function check(name, input, { caught, secret, keep }) {
  const r = redact(input);
  const errs = [];
  if (caught && !r.redactions.includes(caught)) errs.push(`expected kind ${caught}, got [${r.redactions}]`);
  if (caught === null && r.redactions.length) errs.push(`expected nothing redacted, got [${r.redactions}]`);
  if (secret && r.text.includes(secret)) errs.push(`secret still in text: ${r.text}`);
  if (keep && !r.text.includes(keep)) errs.push(`lost text "${keep}": ${r.text}`);
  if (errs.length) { failed++; console.log(`  FAIL  ${name}\n        ${errs.join('\n        ')}`); }
  else { passed++; console.log(`  PASS  ${name}`); }
}

console.log('\n  The Clerk — redaction tests\n');
// --- v1.2 shapes (all MISSED by v1.1) ---
check('JSON password', '{"password":"hunter2secret"}', { caught: 'json-secret', secret: 'hunter2secret', keep: '"password":"' });
check('JSON camelCase secret with space', '{"reportSecret": "abcdefghijklmnop"}', { caught: 'json-secret', secret: 'abcdefghijklmnop', keep: 'reportSecret' });
check('JSON key inside a JSON-encoded response', JSON.stringify(JSON.stringify({ CHAT_TOKEN: 'plainvalue123456' })), { caught: 'json-secret', secret: 'plainvalue123456' });
check('JSON api_key', '{ "api_key" : "k-1234567890" }', { caught: 'json-secret', secret: 'k-1234567890' });
check('GPT access token in a header', 'x-chat-token: gpto_abcdefghijklmnopqrstu', { caught: 'spike-gpt-token', secret: 'gpto_abcdefghijklmnopqrstu', keep: 'x-chat-token' });
check('GPT refresh token', 'refresh gptr_ZYXWVUTSRQPONMLKJIHG', { caught: 'spike-gpt-token', secret: 'gptr_ZYXWVUTSRQPONMLKJIHG' });
check('Tailscale auth key', 'tailscale up --authkey=tskey-auth-kAbCdEf1234CNTRL-abcdefghijklmnop', { secret: 'kAbCdEf1234CNTRL' });
check('Tailscale key alone', 'tskey-api-k123456789ABCDEF-xyzxyzxyzxyz', { caught: 'tailscale-key', secret: 'k123456789ABCDEF' });
check('7-Zip password', '"C:\\Program Files\\7-Zip\\7z.exe" a -t7z -mhe=on -pMySevenZipKey123456 out.7z in', { caught: 'cli-password', secret: 'MySevenZipKey123456', keep: 'out.7z' });
check('7z x password', '7z x -psecretpass -oC:\\tmp file.7z', { caught: 'cli-password', secret: 'secretpass', keep: 'file.7z' });
check('mysql password', 'mysql -u root -pS3cretPw db', { caught: 'cli-password', secret: 'S3cretPw' });
// --- must stay untouched ---
check('author is not auth', '{"author":"Wail Abor"}', { caught: null, keep: 'Wail Abor' });
check('max_tokens number', '{"max_tokens": 4096}', { caught: null, keep: '4096' });
check('token count short string', '{"tokens":"12"}', { caught: null, keep: '"12"' });
check('mkdir -p', 'mkdir -p /home/will/some/folder', { caught: null, keep: '/home/will/some/folder' });
check('ssh -p port', 'ssh -p 2222 host', { caught: null, keep: '2222' });
check('7z -p alone (prompts)', '7z t -p -bso0 file.7z', { caught: null, keep: '-p -bso0' });
check('7z -p then another flag later', '7z a -t7z -p -bso0 x.7z dir', { caught: null, keep: '-bso0' });
check('ordinary JSON', '{"name":"Tax","monitors":[{"name":"1","w":1920}]}', { caught: null, keep: '"monitors"' });
// --- v1.1 shapes still caught ---
check('env assignment (v1.1)', 'CHAT_TOKEN=abcdefgh123', { caught: 'assigned-secret', secret: 'abcdefgh123' });
check('spike-chat key (v1.1)', 'sca_abcdefghijklmnopqrst', { caught: 'spike-chat-key' });
// --- v1.3: a password written in a chat message (seen in a recall hint, 2026-12-13) ---
check('prose password', 'login: username: gamal password: qZx81mWpLk Log in', { caught: 'prose-password', secret: 'qZx81mWpLk', keep: 'Log in' });
check('prose password, already redacted', 'password: [REDACTED:x]', { caught: null, keep: '[REDACTED:x]' });
check('the word password in a sentence', 'reset your password to continue', { caught: null, keep: 'reset your password' });

console.log(`\n  Results: ${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
