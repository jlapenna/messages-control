// End to end: a refresh of an empty inbox still completes after inject()'s
// row wait expires, without hanging POST /api/refresh.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createWatcherHarness } from './watcher-harness.mjs';

let h;
before(async () => {
  h = await createWatcherHarness();
});
after(async () => {
  await h?.close();
});

test('a refresh of an empty inbox still answers', async () => {
  h.mock.reset([]);
  const res = await h.post('/api/refresh', {});
  assert.equal(res.status, 200, `a loaded empty list counts as looked at: ${await res.clone().text()}`);
  assert.deepEqual(await (await h.api('/api/threads')).json(), []);
});
