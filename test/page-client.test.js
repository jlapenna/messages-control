import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { createClientMonitor } from '../src/page-client.js';

const MIN = 60000;

test('a connection that rebinds at once is never a reason to reload', () => {
  let now = 0;
  const logs = [];
  const m = createClientMonitor({ now: () => now, log: (l) => logs.push(l) });
  assert.equal(m.status().tapped, null, 'not known before the page reports');
  m.record({ event: 'tapped', time: 0 });
  for (const event of ['listen', 'bound']) m.record({ event, time: now });
  assert.equal(m.status().connected, true);
  now = 20 * MIN;
  m.record({ event: 'ended', time: now });
  m.record({ event: 'listen', attempt: 2, time: now + 500 });
  assert.equal(m.status().connected, false);
  m.record({ event: 'bound', time: now + 900 });
  m.record({ event: 'ended', time: now + 1000 });
  m.record({ event: 'bound', time: now + 8000 });
  now = 40 * MIN;
  assert.equal(m.reloadReason(), null);
  assert.deepEqual(m.status().events, { listen: 2, bound: 3, ended: 2 });
  assert.deepEqual(logs, ['Page client: listen', 'Page client: bound', 'Page client: ended', 'Page client: listen (attempt 2)', 'Page client: bound', 'Page client: ended', 'Page client: connection back after 7 s.', 'Page client: bound']);
});

test('a connection down for three minutes is a reason; a received message ends it', () => {
  let now = 0;
  const m = createClientMonitor({ now: () => now, log: () => {} });
  m.record({ event: 'bound', time: 0 });
  now = 10 * MIN;
  m.record({ event: 'error', code: 14, time: now });
  now += 2 * MIN;
  assert.equal(m.reloadReason(), null, 'the page gets time to mend it');
  now += MIN;
  assert.equal(m.reloadReason(), "the page's connection to Google has been down for 3 min (last: error)");
  assert.equal(m.status().downSeconds, 180);
  m.record({ event: 'received', time: now });
  assert.equal(m.reloadReason(), null);
  assert.equal(m.status().receivedAt, now);
  m.record({ event: 'error', code: 14, time: now });
  m.reset();
  now += 10 * MIN;
  assert.equal(m.reloadReason(), null, 'a page load starts over');
});

test('a page whose log cannot be found is reported, and unknown lines are ignored', () => {
  const logs = [];
  const m = createClientMonitor({ log: (l) => logs.push(l) });
  m.record({ event: 'untapped' });
  m.record({ event: 'something new' });
  m.record(null);
  assert.equal(m.status().tapped, false);
  assert.equal(m.status().connected, null);
  assert.match(logs[0], /not found/);
  assert.deepEqual(m.status().events, {});
});

// client-log.js against a stand-in for Google's bundle: a namespace of
// oddly named classes, one of which is the logger.
function page({ withLogger = true } = {}) {
  const sent = [];
  const timers = [];
  class Other { log() {} }
  class Lg {
    constructor() { this.o = []; this.j = 0; }
    log(a, b, c) { const d = `${new Date().toISOString()} ${a} ${b} ${c}`; a !== 'T' && this.o.push(d); }
  }
  const sandbox = {
    console: { warn: () => {} }, Date, Number, String, Object, Array, Function,
    setTimeout: (fn) => timers.push(fn),
    chrome: { runtime: { sendMessage: async (msg) => sent.push(JSON.parse(JSON.stringify(msg.entry))) } },
    default_mw: withLogger ? { a: 1, Xy: Other, my: Lg, get broken() { throw new Error('no'); } } : { Xy: Other },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(new URL('../client-log.js', import.meta.url), 'utf8'), sandbox);
  return { sent, timers, Lg };
}

test('the page log is found by its shape, replayed, and only connection lines leave the page', () => {
  const { sent, Lg } = page();
  assert.deepEqual(sent.map((e) => e.event), ['tapped']);
  const logger = new Lg();
  logger.o.push('2026-12-06T07:49:00.000Z I TachyonClient listenForIncomingMessages attempt 1', '2026-12-06T07:49:01.000Z I PubSub [Conversations] secret text', 'garbage');
  logger.log('I', 'PubSub', 'a private thing');
  assert.deepEqual(sent.slice(1), [{ event: 'listen', attempt: 1, time: Date.parse('2026-12-06T07:49:00.000Z'), replayed: true }]);
  logger.log('I', 'TachyonClient', 'ReceiveMessages request id: abc, instanceId: 3');
  logger.log('I', 'TachyonClient', 'Received message 12345, instanceId: 3');
  logger.log('I', 'TachyonClient', 'Tachyon rebind reason: undefined, instanceId: 3');
  logger.log('E', 'TachyonClient', 'Tachyon bind error occurred: 14');
  logger.log('I', 'TachyonClient', 'something Google added later');
  assert.deepEqual(sent.slice(2).map(({ time, ...e }) => e), [{ event: 'bound' }, { event: 'received' }, { event: 'rebind', reason: 'undefined' }, { event: 'error', code: 14 }]);
  assert.equal(logger.o.length, 9, "the page's own log still gets every line");
});

test('a page without the logger says so after looking for a minute', () => {
  const { sent, timers } = page({ withLogger: false });
  assert.deepEqual(sent, []);
  for (let i = 0; i < 59; i++) timers[i]();
  assert.deepEqual(sent.map((e) => e.event), ['untapped']);
});

test('a connection the page closed itself counts as taken by another tab', () => {
  let now = 0;
  const m = createClientMonitor({ now: () => now, log: () => {} });
  m.record({ event: 'tapped' });
  m.record({ event: 'bound', time: 0 });
  m.record({ event: 'disconnect', time: 0 });
  now = 29 * MIN;
  assert.equal(m.reloadReason(), null, 'another tab may hold the session');
  assert.deepEqual([m.status().connected, m.status().paused, m.status().taken, m.yielding(), m.status().downSeconds], [false, true, true, true, 1740]);
  // The RCS connection's lines do not bring the session back.
  m.record({ event: 'listen', attempt: 1, time: now });
  m.record({ event: 'bound', time: now });
  now = 31 * MIN;
  assert.deepEqual([m.status().connected, m.yielding()], [false, false]);
  assert.match(m.reloadReason(), /took the session 31 min ago/);
});

test('the connection is described in one line, and a page load starts its counts over', () => {
  let now = 0;
  const m = createClientMonitor({ now: () => now, log: () => {} });
  assert.equal(m.describe(), 'connection log not read');
  m.record({ event: 'tapped' });
  assert.match(m.describe(), /^connection unknown, last event none never/);
  m.record({ event: 'bound', time: 0 });
  m.record({ event: 'received', time: 5 * MIN });
  now = 65 * MIN;
  assert.equal(m.describe(), 'connection up, last event received 60 min before, last message from Google 60 min before, last update from the phone never, session unknown, events {"bound":1,"received":1}');
  m.record({ event: 'error', code: 14, time: now });
  now += 2 * MIN;
  assert.match(m.describe(), /^connection down 2 min, last event error 2 min before/);
  m.reset();
  assert.deepEqual(m.status().events, {});
});

test('a session the phone ended is a reason to reload at once; one another browser took is not', () => {
  const logs = [];
  const m = createClientMonitor({ now: () => 0, log: (l) => logs.push(l) });
  m.record({ event: 'tapped' });
  m.record({ event: 'bound', time: 0 });
  m.record({ event: 'session', status: 'ACTIVE' });
  assert.equal(m.reloadReason(), null);
  m.record({ event: 'user_inactive' });
  m.record({ event: 'activity_notified' });
  assert.equal(m.reloadReason(), null, 'an idle user is reported, not acted on');
  m.record({ event: 'session', status: 'INACTIVE_LACK_OF_ACTIVITY' });
  m.record({ event: 'disconnect' });
  m.record({ event: 'session', status: 'DISCONNECTED' });
  assert.equal(m.reloadReason(), "the phone ended the page's session for lack of activity");
  assert.deepEqual([m.status().session, m.status().sessionEnded], ['DISCONNECTED', 'INACTIVE_LACK_OF_ACTIVITY']);
  assert.deepEqual(m.status().events, { bound: 1, session_active: 1, user_inactive: 1, activity_notified: 1, session_inactive_lack_of_activity: 1, disconnect: 1, session_disconnected: 1 });
  assert.deepEqual(logs.filter((l) => /session|user/.test(l)), ['Page client: session ACTIVE', 'Page client: user_inactive', 'Page client: session INACTIVE_LACK_OF_ACTIVITY', 'Page client: session DISCONNECTED']);
  m.reset();
  m.record({ event: 'session', status: 'INACTIVE_TIMEOUT' });
  assert.match(m.reloadReason(), /after its timeout/);
  m.reset();
  m.record({ event: 'session', status: 'INACTIVE_PREEMPTED' });
  m.record({ event: 'disconnect' });
  m.record({ event: 'session', status: 'DISCONNECTED' });
  assert.equal(m.reloadReason(), null, 'the other browser keeps the session');
  m.record({ event: 'session', status: 'not a status' });
  assert.equal(m.status().session, 'DISCONNECTED');
});

test('a session another browser took reads as down, and is taken back after half an hour', () => {
  let now = 0;
  const m = createClientMonitor({ now: () => now, log: () => {} });
  m.record({ event: 'tapped' });
  m.record({ event: 'session', status: 'ACTIVE', time: 0 });
  m.record({ event: 'bound', time: 0 });
  assert.deepEqual([m.status().connected, m.status().taken], [true, false]);
  now = 10 * MIN;
  m.record({ event: 'session', status: 'INACTIVE_PREEMPTED', time: now });
  m.record({ event: 'session', status: 'DISCONNECTED', time: now });
  m.record({ event: 'disconnect', time: now });
  // The page's other connection (RCS) keeps rebinding and logs the same lines.
  now = 12 * MIN;
  m.record({ event: 'listen', attempt: 2, time: now });
  m.record({ event: 'bound', time: now });
  m.record({ event: 'received', time: now });
  assert.deepEqual([m.status().connected, m.status().taken, m.status().downSeconds], [false, true, 120]);
  now = 39 * MIN;
  assert.equal(m.reloadReason(), null, 'the other browser keeps it for half an hour');
  now = 41 * MIN;
  assert.equal(m.reloadReason(), 'another browser took the session 31 min ago and no text has reached the page since');
  m.reset();
  m.record({ event: 'tapped' });
  m.record({ event: 'session', status: 'ACTIVE', time: now });
  assert.deepEqual([m.status().connected, m.status().taken, m.reloadReason()], [null, false, null], 'an active session without a bind seen is not yet known to be connected');
  m.record({ event: 'bound', time: now });
  assert.equal(m.status().connected, true);
});

test('a pushed message the page set aside is a reason to reload unless a later message update follows', () => {
  let now = 0;
  const logs = [];
  const m = createClientMonitor({ now: () => now, log: (l) => logs.push(l) });
  m.record({ event: 'tapped' });
  m.record({ event: 'bound', time: 0 });
  m.record({ event: 'msg_ignored', time: 0 });
  m.record({ event: 'push', kind: 3, time: 0 });
  now = 4 * MIN;
  assert.equal(m.reloadReason(), null);
  // An update at the same moment is not a later one.
  now = 6 * MIN;
  assert.match(m.reloadReason(), /set aside a pushed message it could not show 6 min ago/);
  m.record({ event: 'push', kind: 3, time: now });
  assert.equal(m.reloadReason(), null, 'a later message update may have shown it');
  assert.deepEqual([m.status().events.msg_ignored, logs.includes('Page client: msg_ignored')], [1, true]);
});

test('updates the phone pushes are counted by type', () => {
  let now = 0;
  const m = createClientMonitor({ now: () => now, log: () => assert.fail('pushes are not logged one by one') });
  m.record({ event: 'tapped' });
  for (const kind of [2, 2, 5, 6, 9]) m.record({ event: 'push', kind, time: 60000 });
  for (const kind of ['2', 100, -1, null]) m.record({ event: 'push', kind });
  assert.deepEqual(m.status().events, { push_conversations: 2, push_settings: 1, push_alert: 1, push_9: 1 });
  assert.equal(m.status().pushAt, 60000);
  now = 5 * MIN;
  assert.match(m.describe(), /last update from the phone 4 min before/);
});

test('a new build of the page is a reason to reload', () => {
  const m = createClientMonitor({ log: () => {} });
  m.record({ event: 'new_version' });
  assert.equal(m.reloadReason(), 'Google has a new version of the page');
  // Another tab taking the tab lock disconnects the page without a takeover status.
  m.record({ event: 'disconnect' });
  m.record({ event: 'session', status: 'DISCONNECTED' });
  assert.equal(m.reloadReason(), null, 'not while the page may have lost its session to another tab');
  m.record({ event: 'session', status: 'INACTIVE_TIMEOUT' });
  assert.match(m.reloadReason(), /after its timeout/, 'a session the phone ended still is');
});

test('session, activity and new-build lines are passed on; other lines from those services are not', () => {
  const { sent, Lg } = page();
  const logger = new Lg();
  logger.log('I', 'BaseBugleSessionService', 'Session status: INACTIVE_LACK_OF_ACTIVITY');
  logger.log('I', 'BaseBugleSessionService', 'Session status: <script>');
  logger.log('I', 'WebActivityService', 'User is inactive');
  logger.log('I', 'WebActivityService', 'Focus change: 2');
  logger.log('I', 'WebActivityService', 'Notifying backend of activity');
  logger.log('I', 'WEB_ONLY_APP_UPDATE_SERVICE', 'New version detected');
  logger.log('I', 'BugleBackendService', 'disconnect');
  logger.log('I', 'BugleBackendService', '[RPC] Received push update. type: 2 timestamp: 1796765098380000 sId: 0e1f tachyonId: 9a8b');
  logger.log('I', 'BugleBackendService', '[RPC] Received response for 0e1f');
  logger.log('I', 'Ignoring msg update', 'BugleBackendService Msg parts are not ready for rendering. msg id: 12 conv id: 34');
  logger.log('I', 'Ignoring msg update', 'something else');
  assert.deepEqual(sent.slice(1).map(({ time, ...e }) => e), [{ event: 'session', status: 'INACTIVE_LACK_OF_ACTIVITY' }, { event: 'user_inactive' }, { event: 'activity_notified' }, { event: 'new_version' }, { event: 'push', kind: 2 }, { event: 'msg_ignored' }]);
});
