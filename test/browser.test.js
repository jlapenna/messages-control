import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromeUserAgent, readDebugPort } from '../src/browser.js';

test('chromeUserAgent builds the reduced Chrome UA from Chromium --version output', () => {
  assert.equal(
    chromeUserAgent('Google Chrome for Testing 161.0.8219.4\n', { platform: 'linux' }),
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36',
  );
  assert.equal(
    chromeUserAgent('Chromium 140.0.7339.16', { platform: 'darwin' }),
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  );
  assert.equal(chromeUserAgent('', { platform: 'linux' }), null);
  assert.equal(chromeUserAgent('Google Chrome 161.0.8219.4', { platform: 'win32' }), null);
  assert.equal(chromeUserAgent('Google Chrome 161.0.8219.4', { platform: 'freebsd' }), null);
});

test('the debug port opens only for a file holding one unprivileged port number', () => {
  const read = (text) => readDebugPort('f', () => text);
  assert.equal(read('9222\n'), 9222);
  assert.equal(read('65535'), 65535);
  for (const bad of ['', '80', '0', '99999', '9222 --no-sandbox', '0.0.0.0:9222', 'true']) assert.equal(read(bad), null, JSON.stringify(bad));
  assert.equal(readDebugPort('f', () => { throw new Error('ENOENT'); }), null, 'no file, no port');
});

test('a debug port the API needs or something else holds stays closed', async () => {
  const { usableDebugPort } = await import('../src/browser.js');
  const logs = [];
  const log = (l) => logs.push(l);
  assert.equal(await usableDebugPort(null, { log }), null);
  assert.equal(await usableDebugPort(7373, { apiPort: 7373, log, isFree: async () => true }), null);
  assert.equal(await usableDebugPort(9222, { apiPort: 7373, log, isFree: async () => false }), null);
  assert.equal(await usableDebugPort(9222, { apiPort: 7373, log, isFree: async () => true }), 9222);
  assert.deepEqual(logs, ["DEBUG: port 7373 is the watcher's API port; DevTools stays closed.", 'DEBUG: port 9222 is in use; DevTools stays closed.']);
  // The real check, against a listener.
  const net = await import('node:net');
  const server = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  assert.equal(await usableDebugPort(server.address().port, { log }), null);
  await new Promise((r) => server.close(r));
});
