import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Backend } from '../src/backend.js';
import { DEFAULTS } from '../settings.js';

const settings = { ...DEFAULTS, apiKey: 'test-key', threshold: 0.8 };
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// The LLM answers with whatever the test says; the request is kept for
// inspection.
function answerWith(reply, { status = 200 } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }), { status });
  };
  return calls;
}

test('marketing is not spam: marketing flag set, spam false', async () => {
  answerWith({ spam_probability: 0.1, marketing: true, otp: false, notification: false, reason: 'store promo' });
  const v = await new Backend({ settings }).classify({ name: '22822', text: 'Old Navy: 40% off. Reply STOP to opt out' });
  assert.equal(v.spam, false);
  assert.equal(v.rawSpam, false);
  assert.equal(v.marketing, true);
  assert.equal(v.otp, false);
});

test('transactional messages carry a trimmed extract', async () => {
  answerWith({ spam_probability: 0.02, transactional: true, extract: { summary: 'Order 4821 shipped', date: '2026-10-12', amount: '$42.10', code: '1Z999', junk: 'ignored', nothing: '' }, reason: 'shipping' });
  const v = await new Backend({ settings }).classify({ name: '12345', text: 'Your order shipped' });
  assert.equal(v.transactional, true);
  assert.deepEqual(v.extract, { summary: 'Order 4821 shipped', date: '2026-10-12', amount: '$42.10', code: '1Z999' });
  answerWith({ spam_probability: 0.02, transactional: false, extract: {}, reason: 'chat' });
  const w = await new Backend({ settings }).classify({ name: 'x', text: 'y' });
  assert.equal(w.transactional, false);
  assert.equal(w.extract, null);
});

test('spam wins over marketing and otp', async () => {
  answerWith({ spam_probability: 0.97, marketing: true, otp: true, reason: 'phishing' });
  const v = await new Backend({ settings }).classify({ name: '+15550100199', text: 'verify your account, code 123456: http://x' });
  assert.equal(v.spam, true);
  assert.equal(v.marketing, false);
  assert.equal(v.otp, false);
  assert.equal(v.score, 0.97);
});

test('spam below the threshold is rawSpam but not spam', async () => {
  answerWith({ spam_probability: 0.6, reason: 'maybe' });
  const v = await new Backend({ settings }).classify({ name: '+15550100199', text: 'hi is this Mark?' });
  assert.equal(v.rawSpam, true);
  assert.equal(v.spam, false);
});

test('otp regex backstop labels a code the model missed, but not byModel', async () => {
  answerWith({ spam_probability: 0.05, otp: false, reason: 'login' });
  const v = await new Backend({ settings }).classify({ name: '262966', text: 'Your verification code is 482913' });
  assert.equal(v.otp, true);
  assert.equal(v.otpByModel, false);
});

test('old-style {spam, confidence} answers still score', async () => {
  answerWith({ spam: true, confidence: 0.9, reason: 'old prompt' });
  const v = await new Backend({ settings }).classify({ name: 'x', text: 'y' });
  assert.equal(v.score, 0.9);
  assert.equal(v.spam, true);
});

test('request carries the prompt, the sender and the model', async () => {
  const calls = answerWith({ spam_probability: 0 });
  await new Backend({ settings: { ...settings, model: 'm1' } }).classify({ name: 'Alice', text: 'see you at 6' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, settings.endpoint);
  assert.equal(calls[0].body.model, 'm1');
  assert.equal(calls[0].body.messages[0].content, settings.prompt);
  assert.match(calls[0].body.messages[1].content, /^From: Alice\nsee you at 6/);
});

test('handle() counts consecutive failures, then pauses calls instead of stopping', async () => {
  let calls = 0;
  globalThis.fetch = async () => (calls++, new Response('down', { status: 503 }));
  const failing = [];
  const backend = new Backend({ settings, onFailing: (m) => failing.push(m) });
  for (let i = 0; i < 4; i++) {
    const res = await backend.handle({ type: 'classify', thread: { name: 'x', text: 'y' } });
    assert.equal(res.ok, false);
    assert.ok(!res.unavailable);
  }
  assert.deepEqual(failing, []);
  const fifth = await backend.handle({ type: 'classify', thread: { name: 'x', text: 'y' } });
  assert.ok(!fifth.unavailable);
  assert.equal(failing.length, 1);
  assert.match(failing[0], /LLM endpoint failing/);
  // Paused: fails fast without calling the endpoint or notifying again.
  const before = calls;
  const paused = await backend.handle({ type: 'classify', thread: { name: 'x', text: 'y' } });
  assert.equal(paused.unavailable, true);
  assert.match(paused.error, /next try at/);
  assert.equal(calls, before);
  assert.ok(backend.pausedUntil - Date.now() > 55000);
  // After the pause one call goes through; another failure doubles it.
  // It counts against its thread like any call that reached the endpoint.
  backend.pausedUntil = 0;
  const probe = await backend.handle({ type: 'classify', thread: { name: 'x', text: 'y' } });
  assert.ok(!probe.unavailable);
  assert.equal(calls, before + 1);
  assert.ok(backend.pausedUntil - Date.now() > 115000);
  assert.equal(failing.length, 1);
});

test('after a pause one probe goes through and parallel failures double the pause once', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  globalThis.fetch = async () => (calls++, await gate, new Response('down', { status: 503 }));
  const backend = new Backend({ settings });
  const call = () => backend.handle({ type: 'classify', thread: { name: 'x', text: 'y' } });
  // Eight calls in flight together trip the limit: the pause is set once.
  const batch = Array.from({ length: 8 }, call);
  release();
  await Promise.all(batch);
  assert.equal(backend.pauseMs, 60000);
  // After the pause, four parallel callers: one probe, three skipped.
  backend.pausedUntil = 0;
  calls = 0;
  const results = await Promise.all([call(), call(), call(), call()]);
  assert.equal(calls, 1);
  assert.equal(results.filter((r) => r.unavailable).length, 3);
  assert.equal(backend.pauseMs, 120000);
});

test('a success resets the failure count and the pause', async () => {
  const failing = [];
  let recovered = 0;
  const backend = new Backend({ settings, onFailing: (m) => failing.push(m), onRecovered: () => recovered++ });
  globalThis.fetch = async () => new Response('down', { status: 503 });
  for (let i = 0; i < 4; i++) await backend.handle({ type: 'classify', thread: { name: 'x', text: 'y' } });
  answerWith({ spam_probability: 0 });
  await backend.handle({ type: 'classify', thread: { name: 'x', text: 'y' } });
  assert.equal(recovered, 0);
  globalThis.fetch = async () => new Response('down', { status: 503 });
  await backend.handle({ type: 'classify', thread: { name: 'x', text: 'y' } });
  assert.deepEqual(failing, []);
  for (let i = 0; i < 4; i++) await backend.handle({ type: 'classify', thread: { name: 'x', text: 'y' } });
  assert.equal(failing.length, 1);
  backend.pausedUntil = 0;
  answerWith({ spam_probability: 0 });
  assert.equal((await backend.handle({ type: 'classify', thread: { name: 'x', text: 'y' } })).ok, true);
  assert.equal(recovered, 1);
  assert.equal(backend.pausedUntil, 0);
  assert.equal(backend.pauseMs, 0);
});

test('pictures are fetched only from Google picture hosts', async () => {
  const backend = new Backend({ settings, context: { request: { get: async () => ({ ok: () => true, body: async () => Buffer.from('x'), headers: () => ({}) }) } }, page: { evaluate: async () => 'data:image/jpeg;base64,AA==' } });
  assert.equal(await backend.toDataUrl('https://evil.example/x.png'), null);
  assert.equal(await backend.toDataUrl('http://lh3.googleusercontent.com/x'), null);
  assert.equal(await backend.toDataUrl('https://lh3.googleusercontent.com/x'), 'data:image/jpeg;base64,AA==');
  assert.equal(await backend.toDataUrl('data:image/png;base64,BB=='), 'data:image/png;base64,BB==');
});

test('a message whose write fails is not acknowledged to the page', async () => {
  const recorded = [];
  let fail = true;
  const backend = new Backend({ settings: { ...DEFAULTS }, store: null, onMessage: (event) => {
    if (fail) throw new Error('database is locked');
    recorded.push(event);
  } });
  assert.deepEqual(await backend.handle({ type: 'message', event: { threadId: 't1' } }), { ok: false, error: 'database is locked' });
  fail = false;
  assert.deepEqual(await backend.handle({ type: 'message', event: { threadId: 't1' } }), { ok: true });
  assert.deepEqual(recorded, [{ threadId: 't1' }]);
});
