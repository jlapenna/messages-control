import path from 'node:path';

// MESSAGES_CONTROL_MESSAGES_URL points the whole thing at a stand-in page
// (the integration tests' mock); the paths under it stay the same.
export const MESSAGES_URL = (process.env.MESSAGES_CONTROL_MESSAGES_URL ?? 'https://messages.google.com/web/').replace(/\/?$/, '/');
export const LIST = 'mws-conversations-list';

// Where the page landed: 'paired' once the conversation list shows,
// 'unpaired' on the welcome or sign-in screen, null while it's still deciding.
export async function pairingState(page) {
  if (await page.locator(LIST).count()) return 'paired';
  if (/\/web\/(authentication|welcome)/.test(page.url())) return 'unpaired';
  return null;
}

export async function waitForState(page, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const state = await pairingState(page);
    if (state) return state;
    await page.waitForTimeout(500);
  }
  throw new Error(`Messages showed neither the conversation list nor the pairing screen within ${timeout / 1000}s`);
}

// A spinner or decorative SVG alone is not a phone challenge. Match the
// screen-reader code or an emoji with pairing instructions on the page.
async function phoneChallenge(page) {
  const { words, mentionsEmoji } = await page.evaluate(() => {
    const text = document.body.innerText.replace(/\s+/g, ' ');
    return { words: text.match(/Your verification code is[^.]*\.[^.]*\./)?.[0], mentionsEmoji: /\bemoji\b/i.test(text) };
  }).catch(() => ({}));
  const image = page.locator('img[src^="data:image/svg"]').last();
  const emoji = await image.isVisible().catch(() => false) ? image : null;
  return words || (emoji && mentionsEmoji) ? { words, emoji } : null;
}

function googleStage(url) {
  if (url.pathname.includes('/challenge/')) return 'google_challenge';
  if (url.pathname.includes('/rejected')) return 'google_sign_in_rejected';
  if (url.pathname.includes('/identifier')) return 'google_login_required';
  return 'google_sign_in';
}

// The Google session usually outlives the Messages pairing: after an unpair
// the welcome page offers "Continue as <name>", and Messages then asks the
// person to match an emoji in the phone's app. No window is needed: the emoji
// is saved as a picture (pairing-emoji.png in the state dir) and handed to
// onApproval, and this waits for the phone. Returns true once the list shows.
export async function resumePairing(page, { stateDir, timeout = 10 * 60000, interactive = false, onApproval = () => {}, onStage = () => {}, out = console.log } = {}) {
  onStage('sign_in');
  const signIn = page.getByRole('button', { name: /^(sign in|continue as .+)$/i }).first();
  // The welcome page shows its button once it has looked up the session.
  if (!(await signIn.waitFor({ timeout: 15000 }).then(() => true, () => false))) {
    onStage('sign_in_missing');
    return false;
  }
  out("Trying the browser's Google session…");
  try {
    await signIn.click();
  } catch {
    onStage('sign_in_click_failed');
    return false;
  }
  const messagesOrigin = new URL(MESSAGES_URL).origin;
  const end = Date.now() + timeout;
  let announced = false;
  while (interactive || Date.now() < end) {
    if ((await pairingState(page)) === 'paired') return true;
    // Only report fixed labels. Google redirects can contain account identifiers.
    const url = new URL(page.url());
    const account = page.locator('[data-identifier]').first();
    const google = url.hostname === 'accounts.google.com' ? googleStage(url) : null;
    if (google && google !== 'google_sign_in') {
      onStage(google);
    } else if (await account.isVisible().catch(() => false)) {
      onStage('account_chooser');
      // After the automatic attempt, the owner controls the browser.
      if (Date.now() < end) {
        try {
          await account.click();
        } catch {
          onStage('account_click_failed');
          return false;
        }
      }
    } else if (google) {
      onStage(google);
    } else if (url.origin === messagesOrigin && /^\/web\/pair(?:\/|$)/.test(url.pathname)) {
      const challenge = await phoneChallenge(page);
      onStage(challenge ? 'phone_approval' : 'loading_challenge');
      if (!announced && challenge) {
        const { words, emoji } = challenge;
        let photo = null;
        if (emoji) {
          const file = path.join(stateDir, 'pairing-emoji.png');
          photo = await emoji.screenshot({ path: file, timeout: 5000 }).then(() => file, () => null);
        }
        if (photo || words) {
          announced = true;
          const message = 'Approve on the phone. ' + (words || 'Open Google Messages and tap the emoji shown in ' + photo);
          out('Phone approval requested.');
          await onApproval(photo, message);
        }
      }
    } else {
      const popup = page.context().pages().find((p) => p !== page && new URL(p.url()).hostname === 'accounts.google.com');
      if (popup) onStage(googleStage(new URL(popup.url())) + '_popup');
      else onStage(url.pathname.startsWith('/web/welcome') ? 'welcome' : 'unknown');
    }
    await page.waitForTimeout(2000);
  }
  return false;
}

// Headed: a person is at the window, so they sign in with the Google account
// the phone uses; this just waits for the list.
export async function waitForPairing(page, { out = console.log } = {}) {
  out('In the browser window: Sign in with the Google account the phone uses, and approve on the phone if it asks.');
  while ((await pairingState(page)) !== 'paired') await page.waitForTimeout(2000);
}
