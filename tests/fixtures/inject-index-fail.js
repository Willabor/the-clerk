// Test seam for tests/test-v134.js (preloaded with --require): CLERK_INJECT=busy makes every removal of recall.db*
// fail with EBUSY (Windows, a reader holding the file); CLERK_INJECT=busy+drop also fails every DROP TABLE.
'use strict';
const fs = require('fs');
const mode = process.env.CLERK_INJECT || '';
const unlink = fs.unlinkSync;
fs.unlinkSync = function (p, ...rest) {
  if (/busy/.test(mode) && /recall\.db/.test(String(p))) { const e = new Error('EBUSY: resource busy or locked, unlink'); e.code = 'EBUSY'; throw e; }
  return unlink.call(this, p, ...rest);
};
if (/drop/.test(mode)) {
  const { DatabaseSync } = require('node:sqlite');
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (/^\s*DROP TABLE/i.test(String(sql))) throw new Error('injected: DROP failed');
    return exec.call(this, sql);
  };
}
