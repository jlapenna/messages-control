import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { Db } from '../src/db.js';
import { ID_PATTERN, KINDS, createPublisher, pairingEvents, signature } from '../src/lcars-events.js';

const ENDPOINT = 'https://lcars.example.test/api/hooks/messages';
const env = { LCARS_HOOK_URL: ENDPOINT, LCARS_HOOK_SECRET: 'test-key' };
const quiet = { log: () => {}, backoffMs: 1, coalesceMs: 5 };
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (done) => {
  for (let i = 0; i < 400 && !done(); i++) await tick(5);
  assert.ok(done(), 'timed out waiting');
};
const answer = (status, body = {}, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const total = (p, outcome) => p.stats().counts.filter((c) => c.outcome === outcome).reduce((n, c) => n + c.value, 0);
// A fake LCARS: records each request and answers from the list, then 200.
function lcars(...answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: Buffer.from(init.body).toString('utf8') });
    const next = answers.shift() ?? answer(200, { ok: true, outcome: 'routed', delivered: 1 });
    if (next instanceof Error) throw next;
    return next;
  };
  return { calls, fetchImpl };
}

// Synthetic values of every sort a text carries; none may reach an event.
const SENSITIVE = ['+15550100199', '5550100199', 'Alex Example', 'thread-abc123', 'see you at 6'];

test('the signature is an HMAC-SHA256 over "<t>.<body>" with the source secret', () => {
  const body = '{"id":"text-received.7","kind":"text-received"}';
  // A fixed vector, so a change of scheme fails here and not only at LCARS.
  assert.equal(signature('known-key', 1765281600000, Buffer.from(body)), 't=1765281600000,s=dccbcacecb3995b9266e24770ee0ef40697cb94c9b75e6572e189977cc5a4ce9');
});

test('a request carries the signature of the exact bytes it sends, and only the contract fields', async () => {
  const { calls, fetchImpl } = lcars();
  const p = createPublisher({ env, fetchImpl, now: () => 1765281600000, ...quiet });
  assert.equal(p.publish('pairing-lost', 'pairing-lost.1'), true);
  await until(() => total(p, 'delivered') === 1);
  const [{ url, init, body }] = calls;
  assert.equal(url, ENDPOINT);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers['LCARS-Signature'], `t=1765281600000,s=${createHmac('sha256', 'test-key').update(`1765281600000.${body}`).digest('hex')}`);
  assert.deepEqual(JSON.parse(body), { id: 'pairing-lost.1', kind: 'pairing-lost', occurredAt: '2025-12-09T12:00:00.000Z' });
  assert.equal(p.stats().queueDepth, 0);
  p.stop();
});

test('without both variables the publisher is off and calls nothing', async () => {
  for (const off of [{}, { LCARS_HOOK_URL: ENDPOINT }, { LCARS_HOOK_SECRET: 'k' }, { LCARS_HOOK_URL: '', LCARS_HOOK_SECRET: '' }, { LCARS_HOOK_URL: ' ', LCARS_HOOK_SECRET: 'k' }]) {
    const { calls, fetchImpl } = lcars();
    const p = createPublisher({ env: off, fetchImpl, ...quiet });
    assert.equal(p.enabled, false);
    assert.equal(p.publish('scan-failed', 'scan-failed.1'), false);
    p.note('text-received', 4);
    await tick(20);
    assert.equal(calls.length, 0);
    assert.equal(p.dependency(), null);
    assert.deepEqual(p.stats(), { queueDepth: 0, counts: [] });
  }
});

test('an endpoint that is not plain https is refused without naming the secret', () => {
  for (const bad of ['http://lcars.example.test/api/hooks/messages', 'https://user:pw@lcars.example.test/api/hooks/messages', 'not a url']) {
    const logged = [];
    const p = createPublisher({ env: { LCARS_HOOK_URL: bad, LCARS_HOOK_SECRET: 'very-secret-key' }, log: (line) => logged.push(line) });
    assert.equal(p.enabled, false);
    assert.equal(logged.length, 1);
    assert.doesNotMatch(logged.join(), /very-secret-key|pw@/);
  }
});

test('the default configuration opens no socket when the variables are unset', async () => {
  const real = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => (fetched++, answer(200));
  try {
    const p = createPublisher({ env: {} });
    p.publish('scan-failed', 'scan-failed.1');
    p.note('review-queued', 2);
    await tick(20);
    assert.equal(fetched, 0);
  } finally {
    globalThis.fetch = real;
  }
});

test('several items noted in one pass are one event, named for the highest row', async () => {
  const { calls, fetchImpl } = lcars();
  const p = createPublisher({ env, fetchImpl, ...quiet });
  for (const row of [41, 43, 42]) p.note('text-received', row);
  p.note('review-queued', 9);
  await until(() => total(p, 'delivered') === 2);
  assert.deepEqual(calls.map((c) => JSON.parse(c.body).id).sort(), ['review-queued.9', 'text-received.43']);
  p.stop();
});

test('ids are the same for the same event and carry nothing from a text', async () => {
  const ids = async () => {
    const { calls, fetchImpl } = lcars();
    const p = createPublisher({ env, fetchImpl, ...quiet });
    p.note('text-received', 43);
    p.note('review-queued', 9);
    p.publish('scan-failed', 'scan-failed.1765281600000');
    await until(() => total(p, 'delivered') === 3);
    p.stop();
    return calls.map((c) => JSON.parse(c.body));
  };
  const first = await ids();
  assert.deepEqual((await ids()).map((e) => e.id).sort(), first.map((e) => e.id).sort());
  for (const event of first) {
    assert.deepEqual(Object.keys(event).sort(), ['id', 'kind', 'occurredAt']);
    assert.match(event.id, ID_PATTERN);
    assert.ok(KINDS.includes(event.kind));
    // Not a bare number (a phone number would be one), and the number in it
    // is the install's own row id or clock, after the kind.
    assert.doesNotMatch(event.id, /^\+?\d+$/);
    assert.ok(event.id.startsWith(`${event.kind}.`));
    for (const value of SENSITIVE) assert.ok(!JSON.stringify(event).includes(value), `${value} in an event`);
  }
});

test('an id that is not a token, or an unknown kind, is never sent', async () => {
  const { calls, fetchImpl } = lcars();
  const p = createPublisher({ env, fetchImpl, ...quiet });
  for (const id of [...SENSITIVE.filter((v) => !ID_PATTERN.test(v)), '', 'a/b', 'x'.repeat(97)]) assert.equal(p.publish('text-received', id), false);
  assert.equal(p.publish('attention', 'attention.1'), false);
  p.note('text-received', Number.NaN);
  p.note('text-received', '5550100199');
  await tick(20);
  assert.equal(calls.length, 0);
  p.stop();
});

test('a 503 is tried again with the same id and body; a network error too', async () => {
  const { calls, fetchImpl } = lcars(answer(503, {}, { 'Retry-After': '0' }), new Error('connect ECONNREFUSED'), answer(200, { ok: true, outcome: 'duplicate' }));
  const p = createPublisher({ env, fetchImpl, ...quiet });
  p.publish('scan-failed', 'scan-failed.5');
  await until(() => total(p, 'duplicate') === 1);
  assert.equal(calls.length, 3);
  assert.deepEqual(new Set(calls.map((c) => c.body)).size, 1);
  assert.equal(total(p, 'retrying'), 2);
  assert.equal(total(p, 'delivered'), 0);
  assert.deepEqual(p.dependency(), { name: 'lcars-events', ok: true, reason: null });
  p.stop();
});

test('a 401 is not tried again, counts as rejected and fails the dependency until LCARS accepts one', async () => {
  const { calls, fetchImpl } = lcars(answer(401, { error: 'Unauthorized' }));
  const p = createPublisher({ env, fetchImpl, ...quiet });
  p.publish('scan-failed', 'scan-failed.5');
  await until(() => total(p, 'rejected') === 1);
  await tick(20);
  assert.equal(calls.length, 1);
  assert.equal(p.stats().queueDepth, 0);
  const dep = p.dependency();
  assert.equal(dep.ok, false);
  assert.match(dep.reason, /HTTP 401/);
  assert.doesNotMatch(dep.reason, /test-key/);
  p.publish('scan-failed', 'scan-failed.6');
  await until(() => total(p, 'delivered') === 1);
  assert.equal(p.dependency().ok, true);
  p.stop();
});

test('the dependency fails only once deliveries have failed for over 15 minutes', async () => {
  let clock = 1765281600000;
  const { fetchImpl } = lcars(answer(503), answer(503), answer(503));
  const p = createPublisher({ env, fetchImpl, now: () => clock, ...quiet, backoffMs: 20 });
  p.publish('pairing-lost', 'pairing-lost.2');
  await until(() => total(p, 'retrying') === 1);
  assert.equal(p.dependency().ok, true);
  clock += 16 * 60000;
  const dep = p.dependency();
  assert.equal(dep.ok, false);
  assert.match(dep.reason, /since 2025-12-09T12:00:00Z/);
  p.stop();
});

test('an event that has waited over an hour is dropped, not sent', async () => {
  let clock = 1765281600000;
  const { calls, fetchImpl } = lcars(answer(503));
  const p = createPublisher({ env, fetchImpl, now: () => clock, ...quiet, backoffMs: 20 });
  p.publish('pairing-lost', 'pairing-lost.2');
  await until(() => total(p, 'retrying') === 1);
  clock += 3600001;
  await until(() => total(p, 'dropped') === 1);
  assert.equal(calls.length, 1);
  assert.equal(p.stats().queueDepth, 0);
  p.stop();
});

test('the queue is bounded: the oldest events are dropped and counted', async () => {
  // LCARS never answers, so everything queues behind the first request.
  const fetchImpl = () => new Promise(() => {});
  const p = createPublisher({ env, fetchImpl, maxQueue: 200, ...quiet });
  for (let i = 0; i < 250; i++) p.publish('scan-failed', `scan-failed.${i}`);
  assert.equal(p.stats().queueDepth, 200);
  assert.equal(total(p, 'dropped'), 50);
  // The same event noticed again while it waits is not queued twice.
  p.publish('scan-failed', 'scan-failed.249');
  assert.equal(p.stats().queueDepth, 200);
  p.stop();
});

test('an overflow while a request is under way drops a waiting event, never the next one unsent', async () => {
  for (const status of [200, 503]) {
    const calls = [];
    let release;
    const fetchImpl = async (url, init) => {
      calls.push(JSON.parse(Buffer.from(init.body).toString('utf8')).id);
      if (calls.length === 1) await new Promise((resolve) => (release = resolve));
      return answer(calls.length === 1 ? status : 200, { ok: true, outcome: 'routed' }, { 'Retry-After': '0' });
    };
    const p = createPublisher({ env, fetchImpl, maxQueue: 3, ...quiet });
    p.publish('scan-failed', 'scan-failed.0');
    await until(() => calls.length === 1);
    // Five more while scan-failed.0 is on the wire: three wait, two are dropped.
    for (let i = 1; i <= 5; i++) p.publish('scan-failed', `scan-failed.${i}`);
    assert.equal(total(p, 'dropped'), 2);
    assert.equal(p.stats().queueDepth, 4);
    release();
    await until(() => p.stats().queueDepth === 0);
    // Every event is counted once: sent or dropped. A retry that comes back
    // to a full queue is the oldest, so it is the one dropped.
    assert.deepEqual(calls, ['scan-failed.0', 'scan-failed.3', 'scan-failed.4', 'scan-failed.5']);
    assert.equal(total(p, 'retrying'), status === 200 ? 0 : 1);
    assert.equal(total(p, 'delivered'), status === 200 ? 4 : 3);
    assert.equal(total(p, 'dropped'), status === 200 ? 2 : 3);
    p.stop();
  }
});

test('publishing returns at once while LCARS hangs', () => {
  const p = createPublisher({ env, fetchImpl: () => new Promise(() => {}), ...quiet });
  const t0 = performance.now();
  p.publish('scan-failed', 'scan-failed.1');
  assert.ok(performance.now() - t0 < 50);
  p.stop();
});

test('a lost pairing is one event until it is restored, across restarts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-lcars-'));
  const sent = [];
  const publisher = { enabled: true, publish: (kind, id) => sent.push([kind, id]) };
  let db = new Db(path.join(dir, 'state.db'));
  let pairing = pairingEvents(db, publisher);
  pairing(false); // paired from the start: nothing happened
  pairing(true);
  pairing(true);
  db.close();
  // The watcher restarts still unpaired, then pairs, then loses it again.
  db = new Db(path.join(dir, 'state.db'));
  pairing = pairingEvents(db, publisher);
  pairing(true);
  pairing(false);
  pairing(false);
  pairing(true);
  assert.deepEqual(sent, [['pairing-lost', 'pairing-lost.1'], ['pairing-restored', 'pairing-restored.1'], ['pairing-lost', 'pairing-lost.2']]);
  // Off: the state is not even read.
  pairingEvents(null, { enabled: false })(true);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
