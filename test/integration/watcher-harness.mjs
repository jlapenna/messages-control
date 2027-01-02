// Shared watcher fixture for end-to-end integration tests: starts a local mock
// Messages page and classifier, launches the real `run` watcher in an isolated
// temp directory and ephemeral API port, and tears both down cleanly.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startMock } from './mock/server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const CLI = path.join(root, 'bin', 'messages-control.js');
const fixtureThreads = JSON.parse(fs.readFileSync(path.join(root, 'test/integration/mock/threads.json'), 'utf8'));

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

const defaultPidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

const defaultProbePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      resolve({
        port,
        close: () => new Promise((r) => s.close(r)),
      });
    });
  });

// Reserve a loopback port exclusively across concurrent test workers using an
// O_CREAT|O_EXCL lock file. Contested probe sockets stay open until the loop
// finishes so the kernel cannot hand the same port back on the next iteration.
export async function reservePort({
  lockDir = os.tmpdir(),
  probePort = defaultProbePort,
  isPidAlive = defaultPidAlive,
  staleMs = 3600000,
  maxAttempts = 64,
} = {}) {
  const held = [];
  const makeLease = (port, lock) => {
    let released = false;
    return {
      port,
      release: () => {
        if (released) return;
        released = true;
        fs.rmSync(lock, { force: true });
      },
    };
  };
  try {
    for (let i = 0; i < maxAttempts; i++) {
      const probe = await probePort();
      held.push(probe);
      const { port } = probe;
      const lock = path.join(lockDir, `mc-e2e-port-${port}.lock`);
      try {
        fs.writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
        return makeLease(port, lock);
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        let ownerText;
        let stat;
        try {
          stat = fs.statSync(lock);
          ownerText = fs.readFileSync(lock, 'utf8').trim();
        } catch (readErr) {
          if (readErr.code === 'ENOENT') {
            try {
              fs.writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
              return makeLease(port, lock);
            } catch (retryErr) {
              if (retryErr.code !== 'EEXIST') throw retryErr;
            }
          }
          continue;
        }
        const owner = Number(ownerText);
        const deadOwner = Number.isInteger(owner) && owner > 0 && owner !== process.pid && !isPidAlive(owner);
        if (deadOwner && Date.now() - stat.mtimeMs >= staleMs) {
          fs.rmSync(lock, { force: true });
          try {
            fs.writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
            return makeLease(port, lock);
          } catch (retryErr) {
            if (retryErr.code !== 'EEXIST') throw retryErr;
          }
        }
      }
    }
    throw new Error(`unable to reserve an exclusive ephemeral port after ${maxAttempts} attempts`);
  } finally {
    await Promise.all(held.map((p) => p.close()));
  }
}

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

// Wait until /healthz on `port` answers OK for `watcher.pid` specifically.
// Treats a /healthz response from another PID or an EADDRINUSE API bind log as
// a port collision so the caller can stop the child and retry on a fresh port.
export async function waitForWatcherHealth({
  watcher,
  port,
  timeoutMs = 90000,
  intervalMs = 250,
  fetchImpl = fetch,
  sleepImpl = sleep,
} = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const out = watcher.output();
    if (watcher.exitCode != null || watcher.signalCode != null) {
      return {
        status: 'exited',
        reason: `watcher exited before healthz (code=${watcher.exitCode}, signal=${watcher.signalCode}, output: ${out.slice(-500)})`,
      };
    }
    if (/API not started \([^)]*EADDRINUSE/i.test(out)) {
      return {
        status: 'collision',
        reason: `watcher failed to bind port ${port} (EADDRINUSE)`,
      };
    }
    if (/API not started \(/i.test(out)) {
      return {
        status: 'failed',
        reason: `watcher API failed to start on port ${port} (output: ${out.slice(-500)})`,
      };
    }
    const res = await fetchImpl(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (res) {
      const body = await res.json().catch(() => null);
      if (body && typeof body.pid === 'number') {
        if (body.pid !== watcher.pid) {
          return {
            status: 'collision',
            reason: `port ${port} answered by pid ${body.pid}, expected ${watcher.pid}`,
          };
        }
        if (res.ok) return { status: 'ready' };
      }
    }
    await sleepImpl(intervalMs);
  }
  return {
    status: 'timeout',
    reason: `timed out waiting for healthz on port ${port} for pid ${watcher.pid} (watcher output: ${watcher.output().slice(-500)})`,
  };
}

export async function createWatcherHarness({
  threads = defaultThreads,
  spawnImpl = spawn,
  reservePortImpl = reservePort,
  healthTimeoutMs = 90000,
  healthIntervalMs = 250,
  maxStartAttempts = 5,
} = {}) {
  const mock = await startMock({ threads });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-msg-e2e-'));
  const token = randomBytes(16).toString('hex');
  let portLease = await reservePortImpl();
  let port = portLease.port;
  const config = path.join(work, 'config.json');
  const writeConfig = () =>
    fs.writeFileSync(config, JSON.stringify({ endpoint: mock.endpoint, apiKey: 'mock', model: 'mock', mode: 'full', dryRun: true, api: { port, token } }));
  writeConfig();
  let env = { ...process.env, MESSAGES_CONTROL_CONFIG: config, MESSAGES_CONTROL_MESSAGES_URL: mock.url };
  let watcher = null;

  const api = (p, init = {}) =>
    fetch(`http://127.0.0.1:${port}${p}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
  const post = (p, body) =>
    api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const outgoing = (thread, text) =>
    until(async () => {
      const r = await (await api(`/api/messages?thread=${thread}&direction=out`)).json();
      return r.find((m) => m.text === text) ?? null;
    }, 20000, `the outgoing "${text}"`);

  async function rotatePort() {
    const nextLease = await reservePortImpl();
    const prevLease = portLease;
    portLease = nextLease;
    port = nextLease.port;
    writeConfig();
    prevLease?.release();
  }

  async function startWatcher({ waitForBaseline = true, env: envOverride } = {}) {
    if (envOverride) env = envOverride;
    for (let attempt = 1; attempt <= maxStartAttempts; attempt++) {
      watcher = spawnImpl(process.execPath, [CLI, 'run', '--state-dir', path.join(work, 'state')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      watcher.stdout.on('data', (c) => (out += c));
      watcher.stderr.on('data', (c) => (out += c));
      watcher.output = () => out;
      const health = await waitForWatcherHealth({ watcher, port, timeoutMs: healthTimeoutMs, intervalMs: healthIntervalMs });
      if (health.status === 'ready') break;
      await stopWatcher();
      if (health.status === 'collision' && attempt < maxStartAttempts) {
        await rotatePort();
        continue;
      }
      throw new Error(health.reason);
    }
    if (!waitForBaseline) return;
    // The page's first look at the list is the baseline: wait for it.
    const baseline = await until(async () => {
      if (watcher.exitCode != null || watcher.signalCode != null) return { exited: true };
      return JSON.parse(fs.readFileSync(path.join(work, 'state', 'state.json'), 'utf8')).messageSnapshot ? { ready: true } : null;
    }, 30000, 'the message baseline');
    if (baseline.exited) {
      throw new Error(`watcher exited before message baseline (code=${watcher.exitCode}, signal=${watcher.signalCode}, output: ${watcher.output().slice(-500)})`);
    }
  }

  async function stopWatcher() {
    if (!watcher || watcher.exitCode != null || watcher.signalCode != null) return;
    const exited = new Promise((r) => watcher.once('exit', r));
    watcher.kill('SIGTERM');
    await exited;
  }

  async function close() {
    await stopWatcher();
    await mock?.close();
    portLease?.release();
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
    token,
    get port() {
      return port;
    },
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
