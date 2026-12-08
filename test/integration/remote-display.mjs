// Run under xvfb-run so only the test window is resized.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser } from '../../src/browser.js';

test('remote sign-in keeps Cancel reachable when the phone rotates', async (t) => {
  // An empty user data directory asks Playwright for a temporary profile.
  const { context, page } = await launchBrowser({ profileDir: '', headed: true, remoteDisplay: true });
  t.after(() => context.close());
  assert.equal(context.pages().length, 1);
  await page.setContent(`<button style="position:fixed;bottom:0;right:0;width:90px;height:44px"
    onclick="this.textContent='Cancelled'">Cancel</button>`);

  // Resize the real browser window. A Playwright viewport override would
  // hide the oversized window that clipped the right edge on phones.
  const browser = await context.newCDPSession(page);
  const { windowId } = await browser.send('Browser.getWindowForTarget');
  const button = page.locator('button');
  for (const [width, height] of [[390, 844], [844, 390]]) {
    await browser.send('Browser.setWindowBounds', { windowId, bounds: { width, height } });
    // A busy CI runner's X server can take well over five seconds to resize.
    await page.waitForFunction(([w, h]) => innerWidth === w && innerHeight === h, [width, height], { timeout: 30000 });
    await page.mouse.click(width - 45, height - 22);
    assert.equal(await button.textContent(), 'Cancelled');
    await button.evaluate((el) => { el.textContent = 'Cancel'; });
  }
});
