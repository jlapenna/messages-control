import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { chromium } from 'playwright';

const PLATFORM_UA = {
  linux: 'X11; Linux x86_64',
  darwin: 'Macintosh; Intel Mac OS X 10_15_7',
};

// Matches Chromium's reduced User-Agent string without the HeadlessChrome
// token, so headless runs do not have to launch a throwaway browser just to
// read navigator.userAgent.
export function chromeUserAgent(versionOutput, { platform = process.platform } = {}) {
  const osToken = PLATFORM_UA[platform];
  const major = String(versionOutput ?? '').match(/\b(\d+)\.\d+\.\d+\.\d+\b/)?.[1];
  if (!osToken || !major) return null;
  return `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

let cachedUa;
function headlessUserAgent() {
  if (cachedUa !== undefined) return cachedUa;
  if (!PLATFORM_UA[process.platform]) return (cachedUa = null);
  try {
    const out = execFileSync(chromium.executablePath(), ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    cachedUa = chromeUserAgent(out);
  } catch {
    cachedUa = null;
  }
  return cachedUa;
}

// A persistent Chromium profile: the Messages pairing lives in it. Full
// Chromium (not the headless shell), so the page sees an ordinary browser.
//
// debugPort opens Chromium's DevTools protocol on that loopback port, for a
// debugger on the same host. Whoever reaches it controls the signed-in
// browser, so it is off unless asked for.
export async function launchBrowser({ profileDir, headed, remoteDisplay = false, debugPort = null }) {
  const opts = {
    channel: 'chromium',
    headless: !headed,
    viewport: { width: 1280, height: 900 },
    args: ['--disable-blink-features=AutomationControlled'],
    ignoreDefaultArgs: ['--enable-automation'],
  };
  if (debugPort) opts.args.push(`--remote-debugging-port=${debugPort}`, '--remote-debugging-address=127.0.0.1');
  if (headed && remoteDisplay) {
    // Follow the viewer as it resizes. Chromium's tab strip enforces a minimum
    // width wider than a phone. Start a single blank app window for the CLI
    // to navigate, suppressing Playwright's extra tabbed window.
    opts.viewport = null;
    opts.args.push('--start-maximized', '--app=data:,');
    opts.ignoreDefaultArgs.push('about:blank');
  }
  if (!headed) {
    const preset = headlessUserAgent();
    if (preset) opts.userAgent = preset;
  }
  let context = await chromium.launchPersistentContext(profileDir, opts);
  let page = await firstPage(context);
  // Fallback if the binary's version could not be read ahead of launch:
  // headless Chromium calls itself HeadlessChrome; present the same name a
  // window would.
  if (!headed && !opts.userAgent) {
    const ua = await page.evaluate(() => navigator.userAgent);
    if (ua.includes('HeadlessChrome')) {
      await context.close();
      context = await chromium.launchPersistentContext(profileDir, { ...opts, userAgent: ua.replace('HeadlessChrome', 'Chrome') });
      page = await firstPage(context);
    }
  }
  return { context, page };
}

async function firstPage(context) {
  return context.pages()[0] ?? (await context.newPage());
}

// The port in a debug-port file (an unprivileged port number and nothing
// else), or null: no file, or anything else in it, opens nothing.
export function readDebugPort(file, read = (f) => fs.readFileSync(f, 'utf8')) {
  let text;
  try {
    text = read(file).trim();
  } catch {
    return null;
  }
  const port = /^\d{4,5}$/.test(text) ? Number(text) : 0;
  return port >= 1024 && port <= 65535 ? port : null;
}

// The port if Chromium can have it, else null with the reason logged: the
// watcher's own API port, or one something already listens on (Chromium
// would take the API's socket, or never come up).
export async function usableDebugPort(port, { apiPort, log = console.warn, isFree = portIsFree } = {}) {
  if (!port) return null;
  if (port === Number(apiPort)) {
    log(`DEBUG: port ${port} is the watcher's API port; DevTools stays closed.`);
    return null;
  }
  if (!(await isFree(port))) {
    log(`DEBUG: port ${port} is in use; DevTools stays closed.`);
    return null;
  }
  return port;
}

// Nothing listens on the port on either loopback address.
async function portIsFree(port) {
  const tryHost = (host) =>
    new Promise((resolve) => {
      const server = net.createServer();
      // A host without IPv6 has nothing to collide with there.
      server.once('error', (err) => resolve(err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT'));
      server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
    });
  return (await tryHost('127.0.0.1')) && (await tryHost('::1'));
}
