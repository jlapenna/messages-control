import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readDebugPort } from '../src/browser.js';

test('the debug port opens only for a file holding one unprivileged port number', () => {
  const read = (text) => readDebugPort('f', () => text);
  assert.equal(read('9222\n'), 9222);
  assert.equal(read('65535'), 65535);
  for (const bad of ['', '80', '0', '99999', '9222 --no-sandbox', '0.0.0.0:9222', 'true']) assert.equal(read(bad), null, JSON.stringify(bad));
  assert.equal(readDebugPort('f', () => { throw new Error('ENOENT'); }), null, 'no file, no port');
});
