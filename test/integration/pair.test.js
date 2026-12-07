import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { MESSAGES_URL, resumePairing } from '../../src/pair.js';

test('a display still observes a late phone challenge after automatic recovery expires', { timeout: 30000 }, async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', (route) => route.fulfill({
    contentType: 'text/html',
    body: `<img src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2210%22 height=%2210%22/%3E">
      <button onclick="history.pushState({}, '', '/web/pair?secret=private'); this.remove()">Sign in</button>`,
  }));
  await page.goto(MESSAGES_URL);
  const stages = [];
  const logs = [];
  const approvals = [];
  const loading = Promise.withResolvers();
  const result = resumePairing(page, {
    timeout: 0, interactive: true,
    onStage: (s) => {
      stages.push(s);
      if (s === 'loading_challenge') loading.resolve();
    },
    out: (line) => logs.push(line),
    onApproval: async (photo, message) => {
      approvals.push({ photo, message });
      await page.setContent('<mws-conversations-list></mws-conversations-list>');
    },
  });
  await Promise.race([loading.promise, result]);
  assert.equal(stages.at(-1), 'loading_challenge');
  assert.deepEqual(approvals, []);
  await page.setContent('Your verification code is a fox. Tap it on the phone.');
  assert.equal(await result, true);
  assert.equal(stages.at(-1), 'phone_approval');
  assert.deepEqual(approvals, [{ photo: null, message: 'Approve on the phone. Your verification code is a fox. Tap it on the phone.' }]);
  assert.doesNotMatch([...stages, ...logs].join(' '), /fox|private/);
});

test('a Google login redirect identifies the blocker without exposing its query', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', (route) => route.fulfill({
    contentType: 'text/html',
    body: route.request().url() === MESSAGES_URL
      ? `<button onclick="location.href='https://accounts.google.com/v3/signin/identifier?account=private'">Sign in</button>`
      : '<input type="email">',
  }));
  await page.goto(MESSAGES_URL);
  const stages = [];
  const login = Promise.withResolvers();
  const result = resumePairing(page, {
    timeout: 20000,
    onStage: (stage) => {
      stages.push(stage);
      if (stage === 'google_login_required') login.resolve();
    },
    onApproval: () => assert.fail('no phone challenge'),
  });
  await Promise.race([login.promise, result]);
  assert.equal(stages.at(-1), 'google_login_required');
  assert.doesNotMatch(stages.join(' '), /private/);
  await page.setContent('<mws-conversations-list></mws-conversations-list>');
  assert.equal(await result, true);
});
