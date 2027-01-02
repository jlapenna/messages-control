// Shared watcher fixture for end-to-end integration tests: starts a local mock
// Messages page and classifier, launches the real `run` watcher in an isolated
// temp directory and ephemeral API port, and tears both down cleanly.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startMock } from './mock/server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const CLI = path.join(root, 'bin', 'messages-control.js');
const fixtureThreads = JSON.parse(fs.readFileSync(path.join(root, 'test/integration/mock/threads.json'), 'utf8'));
export const TOKEN = 'test-token';

export const rcsThread = {
  id: 't-rcs',
  name: 'Alex Rivera',
  phone: '+15550100142',
  rcs: true,
  snippet: 'Laughed at an image',
  timestamp: 'Fri',
  messages: [{ text: 'Could you reply with their cell numbers?', outgoing: true, at: 'October 15, 2026 at 2:39 PM', status: 'Delivered' }],
};

// t-mms-loading never loads a message (covered by cli.test.js); leaving it in
// a full-mode watcher makes every reload wait 8 s on withOpenThread().
export const defaultThreads = [rcsThread, ...fixtureThreads.filter((t) => t.id !== 't-mms-loading')];

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: p } = s.address();
      s.close(() => resolve(p));
    });
  });

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(fn, timeout = 30000, what = 'condition') {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${typeof what === 'function' ? what() : what}`);
}

export async function createWatcherHarness({ threads = defaultThreads } = {}) {
  const mock = await startMock({ threads });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-msg-e2e-'));
  const port = await freePort();
  const config = path.join(work, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ endpoint: mock.endpoint, apiKey: 'mock', model: 'mock', mode: 'full', dryRun: true, api: { port, token: TOKEN } }));
  let env = { ...process.env, MESSAGES_CONTROL_CONFIG: config, MESSAGES_CONTROL_MESSAGES_URL: mock.url };
  let watcher = null;

  const api = (p, init = {}) =>
    fetch(`http://127.0.0.1:${port}${p}`, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) } });
  const post = (p, body) =>
    api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const outgoing = (thread, text) =>
    until(async () => {
      const r = await (await api(`/api/messages?thread=${thread}&direction=out`)).json();
      return r.find((m) => m.text === text) ?? null;
    }, 20000, `the outgoing "${text}"`);

  async function startWatcher({ waitForBaseline = true, env: envOverride } = {}) {
    if (envOverride) env = envOverride;
    watcher = spawn(process.execPath, [CLI, 'run', '--state-dir', path.join(work, 'state')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    watcher.stdout.on('data', (c) => (out += c));
    watcher.stderr.on('data', (c) => (out += c));
    watcher.output = () => out;
    await until(async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).ok, 90000, () => `healthz (watcher output: ${out.slice(-500)})`);
    if (!waitForBaseline) return;
    // The page's first look at the list is the baseline: wait for it.
    await until(async () => JSON.parse(fs.readFileSync(path.join(work, 'state', 'state.json'), 'utf8')).messageSnapshot, 30000, 'the message baseline');
  }

  async function stopWatcher() {
    if (!watcher || watcher.exitCode != null) return;
    const exited = new Promise((r) => watcher.once('exit', r));
    watcher.kill('SIGTERM');
    await exited;
  }

  async function close() {
    await stopWatcher();
    await mock?.close();
    fs.rmSync(work, { recursive: true, force: true });
  }

  try {
    await startWatcher();
  } catch (err) {
    await close();
    throw err;
  }
  return {
    mock,
    work,
    get env() {
      return env;
    },
    get watcher() {
      return watcher;
    },
    api,
    post,
    outgoing,
    startWatcher,
    stopWatcher,
    close,
  };
}
