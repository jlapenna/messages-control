import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Backend } from '../src/backend.js';
import { DEFAULTS } from '../settings.js';

// Exercise the extension's message boundary and standalone backend with a fake
// provider. No Google Messages account or classifier endpoint is contacted.
const settings = { ...DEFAULTS, apiKey: 'synthetic-key', threshold: 0.8 };
const realFetch = globalThis.fetch;
const realChrome = globalThis.chrome;
let onMessage;
before(async () => {
  globalThis.chrome = {
    storage: { local: { get: async () => ({ ...settings }) } },
    permissions: { contains: async () => true },
    runtime: { onMessage: { addListener: (fn) => { onMessage = fn; } } },
    sidePanel: { setPanelBehavior: async () => {} },
  };
  await import('../background.js');
});
afterEach(() => { globalThis.fetch = realFetch; });
after(() => { globalThis.chrome = realChrome; });

const classifyInExtension = (thread) => new Promise((resolve) => {
  onMessage({ type: 'classify', thread }, null, resolve);
});

for (const [name, reply, thread] of [
  ['spam overrides a fake login code', { spam_probability: 0.97, otp: true }, { name: '123', text: 'verify your account, code 123456' }],
  ['safe code uses the labeling backstop', { spam_probability: 0.05 }, { name: '123', texts: ['Your verification code is 482913', 'Do not share it'] }],
  ['marketing and transactional fields stay aligned', { spam_probability: 0.05, marketing: true, transactional: true, extract: { summary: 'Order 42', amount: '$10', ignored: 'x' }, reason: 'promo' }, { name: '22822', text: '40% off. Reply STOP' }],
  ['legacy custom prompts retain their score', { spam: true, confidence: 0.6 }, { name: '123', text: 'hello' }],
  ['pictures stay in the request', { spam_probability: 0.1 }, { name: '123', text: '', media: true, images: ['data:image/jpeg;base64,AA=='] }],
]) {
  test(`extension and standalone agree: ${name}`, async () => {
    const requests = [];
    globalThis.fetch = async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] });
    };
    const extension = await classifyInExtension(thread);
    const standalone = await new Backend({ settings }).classify(thread);
    assert.deepEqual(extension, { ok: true, verdict: standalone });
    assert.deepEqual(requests[0], requests[1]);
  });
}

test('provider errors and truncated replies fail through both message boundaries', async () => {
  const thread = { name: '123', text: 'hello' };
  for (const response of [
    () => new Response('unavailable', { status: 503 }),
    () => Response.json({ choices: [{ finish_reason: 'length', message: { content: '' } }] }),
    () => Response.json({ choices: [{ message: { content: 'not JSON' } }] }),
  ]) {
    globalThis.fetch = async () => response();
    const extension = await classifyInExtension(thread);
    const standalone = await new Backend({ settings }).handle({ type: 'classify', thread });
    assert.equal(extension.ok, false);
    assert.deepEqual(extension, standalone);
  }
});

test('the extension badge counts completed deletions with reply details and excludes failed deletes', async (t) => {
  const log = ['deleted, replied STOP', 'blocked & reported', 'delete failed: dialog missing', 'not deleted: dry run'].map((outcome) => ({ outcome }));
  // The oldest deletion falls outside the 300 entries kept by the extension.
  while (log.length < 299) log.push({ outcome: 'kept' });
  log.push({ outcome: 'deleted' });
  let badge;
  const local = chrome.storage.local;
  t.after(() => { chrome.storage.local = local; delete chrome.action; });
  chrome.storage.local = { get: async () => ({ log }), set: async () => {} };
  chrome.action = { setBadgeText: async ({ text }) => { badge = text; } };
  const entry = { outcome: 'deleted (reply failed: send failure)' };
  const result = await new Promise((resolve) => onMessage({ type: 'log', entry }, null, resolve));
  assert.deepEqual(result, { ok: true });
  assert.equal(badge, '3');
});
