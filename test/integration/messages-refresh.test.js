// End to end: page refresh reloads recover texts whose push never reached the
// open page, re-attach the watcher as soon as the list is drawn, and preserve
// reload attribution across cached rows.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createWatcherHarness, sleep, until } from './watcher-harness.mjs';

let h;
before(async () => {
  h = await createWatcherHarness();
});
after(async () => {
  await h?.close();
});

test('a text whose push never reached the page is in the log as soon as a refresh answers', async () => {
  const texts = async () => (await (await h.api('/api/messages?thread=t-rcs')).json()).map((r) => r.text);
  const before = (await (await h.api('/api/status')).json()).page;
  assert.equal(before.stale, false);
  h.mock.arrive('t-rcs', 'Did you get this one?', { pushed: false });
  await sleep(3000);
  assert.ok(!(await texts()).includes('Did you get this one?'), 'the open page never hears of it');
  const res = await h.post('/api/refresh', {});
  assert.equal(res.status, 200, await res.clone().text());
  assert.ok((await texts()).includes('Did you get this one?'), 'recorded by the time the refresh answers');
  const { page } = await res.json();
  assert.equal(page.reloads, before.reloads + 1);
  assert.equal(page.found.reload, before.found.reload + 1, 'counted as a text only the reload showed');
  assert.match(await (await h.api('/metrics')).text(), /^messages_control_messages_found_total\{by="reload"\} [1-9]/m);
  assert.ok(page.loadedAt > before.loadedAt, 'the page counts as loaded again');
  assert.equal((await (await h.api('/api/status')).json()).ok, true, 'the watcher is back on the reloaded page');
  await until(async () => (await (await h.api('/api/status')).json()).work[0].outcome === 'success', 15000, 'a scan of the reloaded page that ran to its end');
  h.mock.arrive('t-rcs', 'Still there after the reload?');
  await until(async () => ((await texts()).includes('Still there after the reload?') ? true : null), 20000, 'a pushed message after the reload');
  // The first look is over once the reloaded list has been quiet a while.
  await sleep(11000);
  h.mock.arrive('t-rcs', 'And long after it?');
  await until(async () => ((await texts()).includes('And long after it?') ? true : null), 20000, 'a later pushed message');
  const after = (await (await h.api('/api/status')).json()).page.found;
  assert.equal(after.push, page.found.push + 1, 'a text pushed to a settled page is not counted as missed');
});

test('the watcher is back on a reloaded page as soon as the list is drawn, not at the next 30 s check', async (t) => {
  // The load event fires before the list exists; the watcher waits for it (#209).
  h.mock.firstDelay(3000);
  t.after(() => h.mock.firstDelay(0));
  const started = Date.now();
  const res = await h.post('/api/refresh', {});
  assert.equal(res.status, 200, await res.clone().text());
  const took = Date.now() - started;
  assert.equal((await (await h.api('/api/status')).json()).ok, true, 'the watcher is back on the reloaded page');
  assert.ok(took < 12000, `the refresh answered ${took} ms after it was asked for`);
});

test('a missed text that shows only after the cached rows is still counted as found by the reload', async (t) => {
  h.mock.cachedFirst(true);
  t.after(() => h.mock.cachedFirst(false));
  const found = async () => (await (await h.api('/api/status')).json()).page.found;
  const before = await found();
  h.mock.arrive('t-rcs', 'After the cached rows', { pushed: false });
  const res = await h.post('/api/refresh', {});
  assert.equal(res.status, 200, await res.clone().text());
  const rows = await (await h.api('/api/messages?thread=t-rcs')).json();
  assert.ok(rows.some((r) => r.text === 'After the cached rows'), 'recorded by the time the refresh answers');
  const after = await found();
  assert.deepEqual([after.reload, after.push], [before.reload + 1, before.push]);
});
