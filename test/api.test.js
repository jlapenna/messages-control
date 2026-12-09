import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Backend } from '../src/backend.js';
import { Db } from '../src/db.js';
import { Store } from '../src/store.js';
import { startApi } from '../src/api.js';
import { DEFAULTS } from '../settings.js';

vm.runInThisContext(fs.readFileSync(new URL('../policy.js', import.meta.url), 'utf8'), { filename: 'policy.js' });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-api-'));
const db = new Db(path.join(dir, 'state.db'));
const store = new Store(path.join(dir, 'state.json'));
store.set({ verdicts: { t1: { label: 'spam', score: 0.6, reason: 'maybe', time: 2 }, t2: { label: 'ok', score: 0.1, time: 1 } }, lastScan: { time: 1700000000000, summary: 'Checking new threads…' }, scanOutcome: { ok: true, time: 1699999000000 }, lastScanSuccess: 1699999000000 });
db.recordEvent({ time: Date.now() - 1000, label: 'spam', threadId: 't1', name: '+1 555', outcome: 'blocked & reported', reason: 'r', score: 0.9, rule: 'spam-block' });
const settings = { ...DEFAULTS, mode: 'full', dryRun: true, apiKey: 'k' };
const delivered = [];
let healthy = { ok: true, alive: true, paired: true };
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const backend = { stats: { calls: 3, failures: 1, ms: 1500 }, pausedUntil: 0 };
const server = await startApi({
  settings, port: 0, token: 'secret-token', hosts: ['messages.example.test'], db, store,
  backend,
  health: async () => healthy,
  deliver: async (msg) => (delivered.push(msg), { ok: true, row: { outcome: 'done' }, summary: 'scanned' }),
  policy: globalThis.MessagesPolicy,
  commit: COMMIT,
  log: () => {},
});
const base = `http://127.0.0.1:${server.address().port}`;
const auth = { Authorization: 'Bearer secret-token' };
after(() => { server.close(); db.close(); });

test('login only redirects to a configured HTTPS origin and drops incoming parameters', async () => {
  const redirect = { redirect: 'manual' };
  assert.equal((await fetch(base + '/login', redirect)).status, 404);
  for (const pairingOrigin of ['https://display.example', 'http://display.example', 'https://user@display.example', 'https://display.example/?key=value', 'javascript:alert(1)']) {
    const s = await startApi({ settings: { ...settings, api: { pairingOrigin } }, port: 0, log: () => {} });
    try {
      const response = await fetch(`http://127.0.0.1:${s.address().port}/login?next=https://other.example`, redirect);
      if (pairingOrigin === 'https://display.example') {
        assert.equal(response.status, 302);
        assert.equal(response.headers.get('location'), 'https://display.example/');
        assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      } else {
        assert.equal(response.status, 404);
      }
    } finally {
      s.close();
    }
  }
});

test('healthz follows the health check', async () => {
  let res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 200);
  let body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.commit, COMMIT, 'healthz names the running commit');
  healthy = { ok: false, alive: true, paired: false };
  res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 503);
  body = await res.json();
  assert.equal(body.commit, COMMIT, 'an unhealthy answer still names the commit');
  healthy = { ok: false, alive: false, paired: false, pairing: true };
  assert.equal((await fetch(`${base}/healthz`)).status, 503, 'a dead browser fails even during pairing');
  healthy = { ok: true, alive: true, paired: true };
});

test('metrics is Prometheus text and needs no token on a loopback Host', async () => {
  const res = await fetch(`${base}/metrics`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/plain/);
  const text = await res.text();
  assert.match(text, /^# TYPE messages_control_up gauge$/m);
  assert.match(text, new RegExp(`^messages_control_build_info\\{commit="${COMMIT}"\\} 1$`, 'm'));
  assert.match(text, /^messages_control_healthy 1$/m);
  assert.match(text, /^messages_control_events_total\{outcome="blocked"\} 1$/m);
  assert.match(text, /^messages_control_verdicts\{label="spam"\} 1$/m);
  assert.match(text, /^messages_control_llm_calls_total 3$/m);
  assert.match(text, /^messages_control_page_loaded_timestamp_seconds 0$/m, 'no page report before watching starts');
  healthy = { ok: true, alive: true, paired: true, page: { loadedAt: 1700000000000, reloads: 3, forced: 1, triggered: 1, failures: 2, client: { tapped: true, connected: false, downSeconds: 200, events: { bound: 4, error: 1 } } } };
  const watching = await (await fetch(`${base}/metrics`)).text();
  healthy = { ok: true, alive: true, paired: true };
  assert.match(watching, /^messages_control_page_loaded_timestamp_seconds 1700000000$/m);
  assert.match(watching, /^messages_control_page_reloads_total\{kind="done"\} 3$/m);
  assert.match(watching, /^messages_control_page_reloads_total\{kind="forced"\} 1$/m);
  assert.match(watching, /^messages_control_page_reloads_total\{kind="failed"\} 2$/m);
  assert.match(watching, /^messages_control_page_reloads_total\{kind="triggered"\} 1$/m);
  assert.match(watching, /^messages_control_page_client_tapped 1$/m);
  assert.match(watching, /^messages_control_page_client_connected 0$/m);
  assert.match(watching, /^messages_control_page_client_down_seconds 200$/m);
  assert.match(watching, /^messages_control_page_client_events_total\{event="error"\} 1$/m);
  assert.doesNotMatch(text, /^messages_control_page_client_(tapped|connected) /m, 'unknown is not exported as 0');
  assert.match(text, /^messages_control_llm_seconds_total 1\.5$/m);
  assert.match(text, /^messages_control_dry_run 1$/m);
  assert.match(text, /^messages_control_last_scan_timestamp_seconds 1700000000$/m);
  assert.match(text, /^# HELP messages_control_digest_scheduled .*digest\.time/m);
  assert.match(text, /^messages_control_digest_scheduled 0$/m);
  assert.match(text, /^messages_control_digest_scheduled_since_timestamp_seconds 0$/m);
  assert.match(text, /^messages_control_digest_last_run_timestamp_seconds 0$/m);
  assert.match(text, /^messages_control_digest_last_success_timestamp_seconds 0$/m);
  assert.doesNotMatch(text, /^messages_control_digest_last_ok/m);

  db.setMeta('digestSchedule', { enabled: true, since: 1700001000000, time: '08:00', timeZone: '', lastDay: null });
  db.setMeta('lastDigest', { time: 1700003600000, ok: true, delivered: 1, total: 1 });
  db.setMeta('lastDigestSuccess', 1700003600000);
  const okText = await (await fetch(`${base}/metrics`)).text();
  assert.match(okText, /^messages_control_digest_scheduled 1$/m);
  assert.match(okText, /^messages_control_digest_scheduled_since_timestamp_seconds 1700001000$/m);
  assert.match(okText, /^messages_control_digest_last_run_timestamp_seconds 1700003600$/m);
  assert.match(okText, /^messages_control_digest_last_success_timestamp_seconds 1700003600$/m);
  assert.match(okText, /^messages_control_digest_last_ok 1$/m);
  db.setMeta('digestSchedule', null);

  db.setMeta('lastDigest', { time: 1700090000000, ok: false, delivered: 0, total: 1 });
  const failText = await (await fetch(`${base}/metrics`)).text();
  assert.match(failText, /^messages_control_digest_last_run_timestamp_seconds 1700090000$/m);
  assert.match(failText, /^messages_control_digest_last_success_timestamp_seconds 1700003600$/m);
  assert.match(failText, /^messages_control_digest_last_ok 0$/m);
});

test('the LCARS publisher is a dependency and a metric only while it is configured', async (t) => {
  const start = (lcarsEvents) => startApi({ settings, port: 0, token: 'secret-token', db, store, backend, health: async () => healthy, policy: globalThis.MessagesPolicy, lcarsEvents, log: () => {} });
  const read = async (s, route) => (await fetch(`http://127.0.0.1:${s.address().port}${route}`, { headers: auth }));
  let dep = null;
  const publisher = { dependency: () => dep, stats: () => ({ queueDepth: 3, counts: [{ kind: 'text-received', outcome: 'delivered', value: 2 }, { kind: 'scan-failed', outcome: 'retrying', value: 4 }] }) };
  const s = await start(publisher);
  t.after(() => s.close());

  // Off: no dependency at all, and the state is what it was.
  let body = await (await read(s, '/api/status')).json();
  assert.deepEqual(body.dependencies.map((d) => d.name), ['browser', 'pairing', 'page', 'model']);
  assert.equal(body.state, 'ok');

  dep = { name: 'lcars-events', ok: true, reason: null };
  body = await (await read(s, '/api/status')).json();
  assert.deepEqual(body.dependencies.at(-1), dep);
  assert.equal(body.state, 'ok');

  dep = { name: 'lcars-events', ok: false, reason: 'LCARS refused the last event (HTTP 401): the hook source or its secret is wrong' };
  body = await (await read(s, '/api/status')).json();
  assert.equal(body.state, 'degraded');
  assert.equal(body.reason, dep.reason);

  const text = await (await read(s, '/metrics')).text();
  assert.match(text, /^messages_control_lcars_events_total\{kind="text-received",outcome="delivered"\} 2$/m);
  assert.match(text, /^messages_control_lcars_events_total\{kind="scan-failed",outcome="retrying"\} 4$/m);
  assert.match(text, /^messages_control_lcars_events_queue_depth 3$/m);
  // The same scrape twice mirrors the totals, it does not add them up.
  assert.match(await (await read(s, '/metrics')).text(), /outcome="delivered"\} 2$/m);
  // Without a publisher (one-off commands, older callers) the queue is 0.
  assert.match(await (await fetch(`${base}/metrics`)).text(), /^messages_control_lcars_events_queue_depth 0$/m);
});

test('metrics reports classifier time after the wall clock moves backwards', async (t) => {
  const backend = new Backend({ settings });
  const metricsServer = await startApi({
    settings, port: 0, db, store, backend,
    health: async () => healthy,
    log: () => {},
  });
  t.after(() => metricsServer.close());

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.method(backend, 'classify', async () => {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.setTime(Date.now() - 500);
    return { label: 'ok' };
  });
  const result = await backend.handle({ type: 'classify', thread: {} });
  t.mock.timers.reset();
  assert.equal(result.ok, true);

  const res = await fetch(`http://127.0.0.1:${metricsServer.address().port}/metrics`);
  assert.equal(res.status, 200);
  const duration = (await res.text()).match(/^messages_control_llm_seconds_total (.+)$/m);
  assert.ok(Number(duration?.[1]) > 0, 'the elapsed duration is positive');
});

// fetch() drops a custom Host header, so these go through http.request.
const rawGet = (pathname, host, headers = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: pathname, headers: { Host: host, ...headers } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });

test('a foreign Host header is refused (DNS rebinding)', async () => {
  assert.equal(await rawGet('/healthz', 'evil.example'), 421);
  assert.equal(await rawGet('/healthz', 'evil.example:7373'), 421);
  assert.equal(await rawGet('/healthz', 'localhost:9'), 200);
  assert.equal(await rawGet('/healthz', '127.0.0.1'), 200);
  const page = await fetch(`${base}/`);
  assert.match(page.headers.get('content-security-policy'), /connect-src 'self'/);
});

// Token-free /healthz and /metrics need a loopback peer AND a loopback Host
// (homelab#3931): a LAN client can type any Host, and a same-host proxy delivers
// public traffic over loopback under the public name.
const lanAddress = Object.values(os.networkInterfaces()).flat()
  .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;

test('healthz and metrics need the token unless a loopback peer names loopback', { skip: lanAddress ? false : 'no non-loopback IPv4 interface' }, async () => {
  const wide = await startApi({
    settings, bind: '0.0.0.0', port: 0, token: 'secret-token', hosts: ['messages.example.test'], db, store,
    backend: { stats: { calls: 0, failures: 0, ms: 0 } },
    health: async () => healthy, deliver: async () => ({ ok: true }), policy: globalThis.MessagesPolicy, log: () => {},
  });
  try {
    const get = (target, pathname, host, headers = {}) =>
      new Promise((resolve, reject) => {
        const req = http.request({ host: target, port: wide.address().port, path: pathname, headers: { Host: host, ...headers } }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end();
      });
    const bearer = { Authorization: 'Bearer secret-token' };
    // A non-loopback peer spoofing a loopback Host still needs the token.
    assert.equal(await get(lanAddress, '/healthz', '127.0.0.1'), 401, 'a loopback Host header is not a loopback peer');
    assert.equal(await get(lanAddress, '/metrics', 'localhost:7373'), 401);
    assert.equal(await get(lanAddress, '/healthz', 'messages.example.test'), 401, 'a configured host is accepted, but is not trusted');
    assert.equal(await get(lanAddress, '/metrics', 'messages.example.test', bearer), 200);
    assert.equal(await get(lanAddress, '/healthz', 'messages.example.test', bearer), 200);
    // The dashboard page carries no data and stays reachable.
    assert.equal(await get(lanAddress, '/', 'messages.example.test'), 200);
    // A foreign Host is still refused, even with a valid token.
    assert.equal(await get(lanAddress, '/healthz', 'evil.example', bearer), 421, 'the token does not excuse a foreign Host');
    // A loopback peer naming loopback (the edge scrape rewrites Host to
    // 127.0.0.1; the deploy health gate calls 127.0.0.1) needs no token.
    assert.equal(await get('127.0.0.1', '/metrics', '127.0.0.1'), 200);
    assert.equal(await get('127.0.0.1', '/healthz', 'localhost:7373'), 200);
    // A loopback peer carrying a public name is proxied public traffic: a
    // same-host reverse proxy delivers it over loopback, so it needs the token.
    assert.equal(await get('127.0.0.1', '/healthz', 'messages.example.test'), 401, 'proxied public traffic is not a local caller');
    assert.equal(await get('127.0.0.1', '/metrics', 'messages.example.test'), 401);
    assert.equal(await get('127.0.0.1', '/metrics', 'messages.example.test', bearer), 200);
  } finally {
    wide.close();
  }
});

test('the dashboard is served at / and /api needs the token', async () => {
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>Messages Control<\/title>/);
  assert.equal((await fetch(`${base}/api/status`)).status, 401);
  assert.equal((await fetch(`${base}/api/status`, { headers: { Authorization: 'Bearer wrong-token!' } })).status, 401);
  assert.equal((await fetch(`${base}/nope`)).status, 404);
});

test('status, events, review and policies', async () => {
  const status = await (await fetch(`${base}/api/status`, { headers: auth })).json();
  assert.equal(status.mode, 'full');
  assert.equal(status.last24h.blocked, 1);
  assert.equal(status.llm.calls, 3);
  const events = await (await fetch(`${base}/api/events?limit=5`, { headers: auth })).json();
  assert.equal(events[0].name, '+1 555');
  const review = await (await fetch(`${base}/api/review`, { headers: auth })).json();
  assert.deepEqual(review.map((r) => [r.id, r.name, r.decision.rule]), [['t1', '+1 555', 'spam-review']]);
  assert.equal(review[0].text, undefined);
  const policies = await (await fetch(`${base}/api/policies`, { headers: auth })).json();
  assert.ok(policies.rules.some((r) => r.name === 'spam-review'));
});

test('status carries the shared status contract beside its own fields', async (t) => {
  const read = async () => {
    const res = await fetch(`${base}/api/status`, { headers: auth });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, body.state === 'ok');
    return body;
  };
  const meta = ['digestSchedule', 'lastDigest', 'lastDigestSuccess'];
  t.after(() => {
    store.set({ scanOutcome: { ok: true, time: 1699999000000 } });
    healthy = { ok: true, alive: true, paired: true };
    backend.pausedUntil = 0;
    for (const key of meta) db.setMeta(key, null);
  });
  const UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

  let body = await read();
  for (const key of ['service', 'commit', 'ok', 'state', 'reason', 'checked_at', 'dependencies', 'work']) assert.ok(key in body, `${key} is present`);
  assert.equal(body.service, 'messages-control');
  assert.equal(body.commit, COMMIT, 'the commit /healthz reports');
  assert.equal(body.state, 'ok');
  assert.equal(body.reason, null);
  assert.match(body.checked_at, UTC);
  assert.deepEqual(body.dependencies, ['browser', 'pairing', 'page', 'model'].map((name) => ({ name, ok: true, reason: null })));
  // lastScan is a progress snapshot; only a scan that ended moves the scope.
  assert.deepEqual(body.work, [{ scope: 'scan', outcome: 'success', last_success: '2023-11-14T21:56:40Z', expected_interval_seconds: null }]);
  store.set({ scanOutcome: { ok: false, time: 1700000600000 } });
  body = await read();
  assert.equal(body.state, 'degraded');
  assert.equal(body.reason, 'The last scan failed');
  assert.deepEqual(body.work, [{ scope: 'scan', outcome: 'failed', last_success: '2023-11-14T21:56:40Z', expected_interval_seconds: null }]);
  store.set({ scanOutcome: { ok: true, time: 1699999000000 } });
  // The fields clients already read are still there.
  for (const key of ['alive', 'paired', 'canSignIn', 'mode', 'dryRun', 'lastScan', 'lastDigest', 'last24h', 'llm', 'startedAt']) assert.ok(key in body, `${key} is kept`);

  // A lost pairing is the upstream sign-in: 200, and the state says so.
  for (const lost of [{ unpaired: true, pairing: false }, { unpaired: false, pairing: true, pairingStage: 'waiting' }]) {
    healthy = { ok: false, alive: true, paired: false, ...lost };
    body = await read();
    assert.equal(body.state, 'reauth_required');
    assert.match(body.reason, /not paired/);
    assert.deepEqual(body.dependencies.filter((d) => !d.ok).map((d) => d.name), ['pairing']);
  }

  // A page still loading shows neither screen: unknown, not a lost pairing.
  healthy = { ok: false, alive: true, paired: false, unpaired: false, pairing: false };
  body = await read();
  assert.equal(body.state, 'degraded');
  assert.equal(body.reason, 'Pairing is unknown while the Messages page is loading');

  // A browser that does not answer cannot say the pairing is lost.
  healthy = { ok: false, alive: false, paired: false };
  body = await read();
  assert.equal(body.state, 'degraded');
  assert.equal(body.reason, 'The browser is not answering');

  // Paired, but the list is stale or the watcher is not loaded.
  healthy = { ok: false, alive: true, paired: true, page: { stale: true } };
  body = await read();
  assert.equal(body.state, 'degraded');
  assert.deepEqual(body.dependencies.filter((d) => !d.ok), [{ name: 'page', ok: false, reason: 'The Messages page has not been reloaded on time' }]);
  healthy = { ok: false, alive: true, paired: true, page: { stale: false } };
  assert.match((await read()).reason, /watcher is not loaded/);

  // A failing model degrades the service while the health check stays ok.
  healthy = { ok: true, alive: true, paired: true };
  backend.pausedUntil = Date.now() + 60000;
  body = await read();
  assert.equal(body.state, 'degraded');
  assert.equal(body.reason, 'The classifier model endpoint is failing');
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  backend.pausedUntil = 0;

  // The digest is a work scope only while it is scheduled.
  for (const key of meta) db.setMeta(key, null);
  db.setMeta('digestSchedule', { enabled: true, since: Date.now() - 3600000, time: '08:00' });
  body = await read();
  assert.equal(body.state, 'ok', 'a digest that has not run yet is not a failure');
  assert.deepEqual(body.work[1], { scope: 'digest', outcome: null, last_success: null, expected_interval_seconds: 86400 });
  db.setMeta('digestSchedule', { enabled: true, since: Date.now() - 3 * 86400000, time: '08:00' });
  body = await read();
  assert.equal(body.state, 'degraded', 'a digest that never ran is overdue two days after it was scheduled');
  assert.match(body.reason, /^The daily digest has never succeeded since it was scheduled at \d{4}-/);
  db.setMeta('digestSchedule', { enabled: true, since: Date.now() - 3600000, time: '08:00' });
  db.setMeta('lastDigest', { time: Date.now(), ok: false, delivered: 0, total: 1 });
  body = await read();
  assert.equal(body.state, 'degraded');
  assert.equal(body.reason, 'The last daily digest failed');
  assert.equal(body.work[1].outcome, 'failed');
  db.setMeta('lastDigest', { time: Date.now() - 3 * 86400000, ok: true, delivered: 1, total: 1 });
  db.setMeta('lastDigestSuccess', Date.now() - 3 * 86400000);
  body = await read();
  assert.equal(body.state, 'degraded');
  assert.match(body.reason, /^The daily digest has not succeeded since \d{4}-/);
  db.setMeta('lastDigestSuccess', Date.now() - 3600000);
  body = await read();
  assert.equal(body.state, 'ok');
  assert.match(body.work[1].last_success, UTC);
});

test('a thread acted on from the review queue leaves it until a newer verdict holds it again', async () => {
  const held = async () => (await (await fetch(`${base}/api/review`, { headers: auth })).json()).map((r) => r.id);
  const verdicts = store.get('verdicts').verdicts;
  store.set({ verdicts: { ...verdicts, acted: { label: 'spam', score: 0.75, reason: 'pitch', time: Date.now() - 2000 } } });
  assert.ok((await held()).includes('acted'));
  db.recordEvent({ time: Date.now() - 1000, label: 'error', threadId: 'acted', outcome: 'block failed: gone', rule: 'review' });
  assert.ok((await held()).includes('acted'), 'a failed action leaves the thread held');
  db.recordEvent({ time: Date.now() - 1000, label: 'review', threadId: 'acted', outcome: 'blocked & reported', rule: 'review' });
  assert.ok(!(await held()).includes('acted'));
  store.set({ verdicts: { ...store.get('verdicts').verdicts, acted: { label: 'spam', score: 0.75, reason: 'again', time: Date.now() } } });
  assert.ok((await held()).includes('acted'), 'a newer message is judged afresh');
  store.set({ verdicts });
});

test('message details require authentication and show the action snapshot without page actions', async () => {
  db.recordEvent({ threadId: 'detail', name: 'Sample sender', text: '<b>Original message</b>', outcome: 'blocked & reported', rule: 'review' });
  const event = db.events({ limit: 1 })[0];
  store.set({ verdicts: { ...store.get('verdicts').verdicts, detail: { label: 'ok', text: 'Newer message' } } });
  const count = delivered.length;
  assert.equal((await fetch(`${base}/api/events/${event.id}`)).status, 401);
  assert.equal((await fetch(`${base}/api/events/9999`, { headers: auth })).status, 404);
  const details = await (await fetch(`${base}/api/events/${event.id}`, { headers: auth })).json();
  assert.equal(details.text, '<b>Original message</b>');
  assert.equal(details.outcome, 'blocked & reported');
  const list = await (await fetch(`${base}/api/events?limit=1`, { headers: auth })).json();
  assert.equal(list[0].text, undefined, 'previews are fetched only when a message is viewed');
  assert.equal(delivered.length, count, 'viewing saved details never opens or acts on the Google Messages page');
});

test('legacy details use only a matching original log preview, never a newer verdict', async () => {
  const time = Date.now();
  db.recordEvent({ time, threadId: 'legacy', name: 'Sample sender', label: 'review', rule: 'review', outcome: 'blocked & reported' });
  const event = db.events({ limit: 1 })[0];
  const original = { time: time - 1, threadId: 'legacy', name: 'Sample sender', label: 'review', rule: 'review', outcome: 'blocked & reported', text: 'Original log preview' };
  store.set({ log: [original], verdicts: { ...store.get('verdicts').verdicts, legacy: { label: 'spam', text: 'Newer message' } } });
  const detail = async () => (await fetch(`${base}/api/events/${event.id}`, { headers: auth })).json();
  assert.equal((await detail()).text, 'Original log preview');
  store.set({ log: [] });
  assert.equal((await detail()).text, null, 'missing original evidence is shown as unavailable');
  store.set({ log: [original, { ...original, text: 'Ambiguous second entry' }] });
  assert.equal((await detail()).text, null, 'ambiguous log entries are not guessed');
  store.set({ log: [{ ...original, time: time + 1001 }] });
  assert.equal((await detail()).text, null, 'a different action time is not matched');
});

test('act, undo and scan go to the page; live follows dryRun', async () => {
  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post('/api/act', { id: 't1' })).status, 400);
  assert.equal((await post('/api/act', { id: 't1', action: 'keep' })).status, 200);
  assert.deepEqual(delivered.at(-1), { type: 'act', id: 't1', action: 'keep', live: false });
  assert.equal((await post('/api/undo', { event: 1 })).status, 200);
  assert.equal(delivered.at(-1).type, 'undo');
  assert.equal(delivered.at(-1).kind, 'blocked');
  assert.equal((await post('/api/undo', { event: 999 })).status, 404);
  const scan = await (await post('/api/scan', { includeSeen: true })).json();
  assert.equal(scan.summary, 'scanned');
  assert.deepEqual(delivered.at(-1), { type: 'scanNow', includeSeen: true, checkPictures: false, trashSpam: false, processAll: false });
});

test('undo carries the selected historical preview to the page for its audit result', async () => {
  const time = Date.now();
  db.recordEvent({ time, threadId: 'undo-context', name: 'Sample sender', label: 'review', rule: 'review', outcome: 'blocked & reported' });
  const event = db.events({ limit: 1 })[0];
  store.set({ log: [{ time, threadId: 'undo-context', name: 'Sample sender', label: 'review', rule: 'review', outcome: 'blocked & reported', text: 'Action preview' }],
    verdicts: { 'undo-context': { label: 'ok', text: 'Newer message' } } });
  const response = await fetch(`${base}/api/undo`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ event: event.id }) });
  assert.equal(response.status, 200);
  assert.equal(delivered.at(-1).text, 'Action preview');
});

test('digest sends the summary through the notify channels on request', async () => {
  const calls = [];
  let answer = [true];
  const digestServer = await startApi({
    settings, port: 0, token: 'secret-token', db, store, backend: { stats: {} },
    health: async () => healthy, deliver: async () => ({ ok: true }), policy: globalThis.MessagesPolicy,
    notify: async (s, event, text) => (calls.push({ event, text }), answer), log: () => {},
  });
  const at = `http://127.0.0.1:${digestServer.address().port}`;
  const post = (body, headers = auth) => fetch(`${at}/api/digest`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const lastDigest = db.getMeta('lastDigest');
  try {
    assert.equal((await post({}, {})).status, 401, 'the digest needs the token');
    assert.equal((await post({ since: 'yesterday' })).status, 400);
    assert.equal(calls.length, 0);
    let res = await post({ since: '7d' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, delivered: 1, total: 1 });
    assert.equal(calls.at(-1).event, 'digest');
    assert.match(calls.at(-1).text, /^Messages Control, last 7 days: \d+ blocked/);
    answer = [true, false];
    res = await post({});
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { ok: false, delivered: 1, total: 2 });
    answer = [];
    res = await post({});
    assert.equal(res.status, 409, 'no channel is not a success');
    assert.deepEqual(db.getMeta('lastDigest'), lastDigest, 'an on-demand digest leaves the scheduled digest metrics alone');
  } finally {
    digestServer.close();
  }
});

test('digest is unavailable without a notifier', async () => {
  const res = await fetch(`${base}/api/digest`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 503);
});

test('refresh reloads the page, also when the page is stale', async () => {
  let answer = true;
  let state = { ok: false, alive: true, paired: true, page: { loadedAt: 1, stale: true } };
  const s = await startApi({ settings, port: 0, token: 'secret-token', db, store, backend: { stats: {} }, health: async () => state, deliver: async () => ({ ok: true }), refreshPage: async () => answer, policy: globalThis.MessagesPolicy, log: () => {} });
  const post = (p) => fetch(`http://127.0.0.1:${s.address().port}${p}`, { method: 'POST', headers: auth });
  try {
    assert.equal((await post('/api/scan')).status, 503, 'a stale page takes no other request');
    let res = await post('/api/refresh');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, page: { loadedAt: 1, stale: true } });
    answer = false;
    res = await post('/api/refresh');
    assert.equal(res.status, 409);
    assert.equal((await res.json()).ok, false);
    state = { ok: false, alive: true, paired: false };
    assert.equal((await post('/api/refresh')).status, 503, 'an unpaired page is not reloaded on request');
  } finally {
    s.close();
  }
  assert.equal((await fetch(`${base}/api/refresh`, { method: 'POST', headers: auth })).status, 503, 'no refresher before watching starts');
});
