import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startPageRefresh } from '../src/refresh.js';

const MIN = 60000;

// A refresher on a hand-moved clock; the test calls tick() itself.
function setup(overrides = {}) {
  const t = { now: 0, busy: false, reloads: 0, fail: false, logs: [] };
  const refresh = startPageRefresh({
    every: 20 * MIN,
    now: () => t.now,
    isBusy: async () => t.busy,
    reload: async () => {
      if (t.fail) throw new Error('net::ERR_FAILED\n  at somewhere');
      t.reloads++;
    },
    log: (line) => t.logs.push(line),
    setTimer: () => null,
    ...overrides,
  });
  return { t, refresh };
}

test('reloads once the page is older than the period, not before', async () => {
  const { t, refresh } = setup();
  t.now = 19 * MIN;
  await refresh.tick();
  assert.equal(t.reloads, 0);
  t.now = 20 * MIN;
  await refresh.tick();
  assert.equal(t.reloads, 1);
  assert.equal(refresh.status().loadedAt, 20 * MIN);
  t.now = 21 * MIN;
  await refresh.tick();
  assert.equal(t.reloads, 1, 'the next reload is a full period after the last load');
});

// The regression: a scan that runs at every period boundary (content.js's
// 120 s backstop divides the 20 min period) used to cancel every reload.
test('a page busy at every period boundary is reloaded at the next check', async () => {
  const { t, refresh } = setup();
  for (let period = 1; period <= 3; period++) {
    t.now = refresh.status().loadedAt + 20 * MIN;
    t.busy = true;
    await refresh.tick();
    t.now += 5000;
    t.busy = false;
    await refresh.tick();
    assert.equal(t.reloads, period);
  }
  assert.equal(refresh.status().forced, 0);
});

test('a page busy long past due is reloaded anyway', async () => {
  const { t, refresh } = setup();
  t.busy = true;
  t.now = 29 * MIN;
  await refresh.tick();
  assert.equal(t.reloads, 0);
  t.now = 30 * MIN;
  await refresh.tick();
  assert.equal(t.reloads, 1);
  assert.equal(refresh.status().forced, 1);
  assert.match(t.logs[0], /busy for 10 min past its reload/);
});

test('a load from elsewhere restarts the period', async () => {
  const { t, refresh } = setup();
  t.now = 15 * MIN;
  refresh.loaded();
  t.now = 30 * MIN;
  await refresh.tick();
  assert.equal(t.reloads, 0);
  t.now = 35 * MIN;
  await refresh.tick();
  assert.equal(t.reloads, 1);
});

test('failed reloads are retried, counted, and end in a stale page', async () => {
  const { t, refresh } = setup();
  t.fail = true;
  t.now = 20 * MIN;
  await refresh.tick();
  assert.equal(refresh.status().failures, 1);
  assert.equal(t.logs[0], 'reload failed: net::ERR_FAILED');
  assert.equal(refresh.status().stale, false);
  t.now = 51 * MIN;
  await refresh.tick();
  assert.deepEqual({ ...refresh.status(), loadedAt: undefined }, { loadedAt: undefined, ageSeconds: 51 * 60, overdueSeconds: 31 * 60, stale: true, reloads: 0, forced: 0, triggered: 0, failures: 2 });
  t.fail = false;
  await refresh.tick();
  assert.equal(refresh.status().stale, false);
});

test('refreshNow waits for an idle page and gives up when it stays busy', async () => {
  const { t, refresh } = setup();
  t.busy = true;
  let waits = 0;
  const sleep = async (ms) => {
    t.now += ms;
    if (++waits === 3) t.busy = false;
  };
  assert.equal(await refresh.refreshNow({ sleep }), true);
  assert.equal(t.reloads, 1);
  t.busy = true;
  assert.equal(await refresh.refreshNow({ wait: 1000, sleep: async (ms) => { t.now += ms; } }), false);
  assert.equal(t.reloads, 1);
});

test('a held page is never reloaded, however overdue', async () => {
  let held = true;
  const { t, refresh } = setup({ isHeld: () => held });
  t.busy = true;
  t.now = 3 * 60 * MIN;
  await refresh.tick();
  assert.equal(t.reloads, 0, 'a pairing recovery keeps the page');
  assert.equal(await refresh.refreshNow({ wait: 1000, sleep: async (ms) => { t.now += ms; } }), false);
  held = false;
  await refresh.tick();
  assert.equal(t.reloads, 1);
});

test('refreshNow answers only once the reloaded list is recorded', async () => {
  const order = [];
  let recorded = true;
  const { t, refresh } = setup({
    reload: async () => order.push('reload'),
    settle: async () => (order.push('settle'), recorded),
  });
  assert.equal(await refresh.refreshNow(), true);
  assert.deepEqual(order, ['reload', 'settle']);
  recorded = false;
  assert.equal(await refresh.refreshNow(), false, 'a list not recorded in time is not a success');
  t.now = 60 * MIN;
  order.length = 0;
  await refresh.tick();
  assert.deepEqual(order, ['reload'], 'the periodic reload does not wait for it');
});

test('a reason reloads the page before its period, but not right after a load', async () => {
  let why = 'the connection is down';
  const { t, refresh } = setup({ every: 180 * MIN, reason: () => why });
  t.now = 9 * MIN;
  await refresh.tick();
  assert.equal(t.reloads, 0, 'a page loaded minutes ago is not reloaded again');
  t.now = 10 * MIN;
  await refresh.tick();
  assert.equal(t.reloads, 1);
  assert.equal(refresh.status().triggered, 1);
  assert.equal(t.logs[0], 'Reloading the page: the connection is down.');
  t.now = 19 * MIN;
  await refresh.tick();
  assert.equal(t.reloads, 1, 'a reason that persists waits out the gap again');
  why = null;
  t.now = 60 * MIN;
  await refresh.tick();
  assert.equal(t.reloads, 1, 'without a reason only the period reloads');
});

test('a reason waits for a busy page, then forces the reload', async () => {
  const { t, refresh } = setup({ every: 180 * MIN, reason: () => 'down' });
  t.busy = true;
  t.now = 30 * MIN;
  await refresh.tick();
  t.now = 39 * MIN;
  await refresh.tick();
  assert.equal(t.reloads, 0);
  t.now = 40 * MIN;
  await refresh.tick();
  assert.equal(t.reloads, 1);
  assert.deepEqual([refresh.status().forced, refresh.status().triggered], [1, 1]);
});

test('a reload wanted for a reason that keeps failing ends in a stale page, until the reason goes', async () => {
  let why = 'down';
  const { t, refresh } = setup({ every: 180 * MIN, reason: () => why });
  t.fail = true;
  t.now = 10 * MIN;
  await refresh.tick();
  assert.deepEqual([refresh.status().failures, refresh.status().stale], [1, false]);
  t.now = 31 * MIN;
  await refresh.tick();
  assert.deepEqual([refresh.status().overdueSeconds, refresh.status().stale], [21 * 60, true], 'long before the period is up');
  why = null;
  await refresh.tick();
  assert.deepEqual([refresh.status().overdueSeconds, refresh.status().stale], [0, false], 'the connection came back by itself');
  why = 'down';
  t.now = 40 * MIN;
  await refresh.tick();
  t.fail = false;
  t.now = 62 * MIN;
  assert.equal(refresh.status().stale, true);
  await refresh.tick();
  assert.deepEqual([refresh.status().stale, refresh.status().triggered], [false, 1], 'a reload that works clears it');
});

test('the periodic reload waits while the caller defers it; a reload for a reason does not', async () => {
  let defer = true;
  let why = null;
  const { t, refresh } = setup({ defer: () => defer, reason: () => why });
  t.now = 45 * MIN;
  await refresh.tick();
  assert.equal(t.reloads, 0, 'another browser has the session');
  assert.deepEqual([refresh.status().overdueSeconds, refresh.status().stale], [0, false], 'a deferred reload is not overdue');
  why = 'the session came due';
  await refresh.tick();
  assert.equal(t.reloads, 1);
  why = null;
  t.now += 20 * MIN;
  defer = false;
  await refresh.tick();
  assert.equal(t.reloads, 2);
});
