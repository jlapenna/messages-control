import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createWatcherHarness, reservePort, waitForWatcherHealth } from './integration/watcher-harness.mjs';

test('reservePort allocates distinct ports concurrently, reclaims stale locks, and releases idempotently', async () => {
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-port-lock-test-'));
  try {
    const leases = await Promise.all(Array.from({ length: 8 }, () => reservePort({ lockDir })));
    const ports = new Set(leases.map((l) => l.port));
    assert.equal(ports.size, 8, 'all concurrent reservations must get distinct ports');

    // Contested port already locked by a live worker is skipped while keeping
    // the probe socket held until a free port is returned.
    const livePort = leases[0].port;
    const probes = [livePort, livePort + 1000];
    let closedCount = 0;
    let idx = 0;
    const skipped = await reservePort({
      lockDir,
      probePort: async () => ({
        port: probes[idx++],
        close: async () => {
          closedCount++;
        },
      }),
    });
    assert.equal(skipped.port, livePort + 1000);
    assert.equal(closedCount, 2, 'all probe sockets must close in finally');
    skipped.release();

    // Release is idempotent: a second release on an old lease does not delete
    // a newer lease that later claimed the same port.
    leases[0].release();
    const reclaimed = await reservePort({
      lockDir,
      probePort: async () => ({ port: livePort, close: async () => {} }),
    });
    leases[0].release();
    assert.ok(fs.existsSync(path.join(lockDir, `mc-e2e-port-${livePort}.lock`)), 'duplicate release must not remove a re-acquired lock');
    reclaimed.release();

    // A dead owner lock older than staleMs is reclaimed cleanly.
    const stalePort = 45678;
    const staleLock = path.join(lockDir, `mc-e2e-port-${stalePort}.lock`);
    fs.writeFileSync(staleLock, '999999\n');
    const reused = await reservePort({
      lockDir,
      staleMs: 0,
      isPidAlive: () => false,
      probePort: async () => ({ port: stalePort, close: async () => {} }),
    });
    assert.equal(reused.port, stalePort);
    reused.release();

    for (const l of leases.slice(1)) l.release();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
});

test('waitForWatcherHealth rejects another watcher PID and detects EADDRINUSE or early exit', async () => {
  const mkWatcher = (overrides = {}) => ({
    pid: 2002,
    exitCode: null,
    signalCode: null,
    output: () => '',
    ...overrides,
  });

  // Another watcher owns the port and answers 200 OK (finding:1 reproducer).
  const wrongOk = await waitForWatcherHealth({
    watcher: mkWatcher(),
    port: 41001,
    intervalMs: 5,
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, pid: 1001 }), { status: 200 }),
    sleepImpl: async () => {},
  });
  assert.equal(wrongOk.status, 'collision');

  // Another watcher owns the port and is still booting (503 with wrong PID).
  const wrong503 = await waitForWatcherHealth({
    watcher: mkWatcher(),
    port: 41001,
    intervalMs: 5,
    fetchImpl: async () => new Response(JSON.stringify({ ok: false, pid: 1001 }), { status: 503 }),
    sleepImpl: async () => {},
  });
  assert.equal(wrong503.status, 'collision');

  // Non-watcher holds the port; child logs EADDRINUSE and continues.
  const eaddr = await waitForWatcherHealth({
    watcher: mkWatcher({ output: () => 'API not started (listen EADDRINUSE: address already in use 127.0.0.1:41001); healthz and the dashboard are off.\n' }),
    port: 41001,
    intervalMs: 5,
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
    sleepImpl: async () => {},
  });
  assert.equal(eaddr.status, 'collision');

  // Own watcher transitions from 503 to 200 OK with matching PID.
  let calls = 0;
  const ready = await waitForWatcherHealth({
    watcher: mkWatcher(),
    port: 41001,
    intervalMs: 5,
    fetchImpl: async () => {
      calls++;
      return calls === 1
        ? new Response(JSON.stringify({ ok: false, pid: 2002 }), { status: 503 })
        : new Response(JSON.stringify({ ok: true, pid: 2002 }), { status: 200 });
    },
    sleepImpl: async () => {},
  });
  assert.equal(ready.status, 'ready');
  assert.equal(calls, 2);

  // Early exit fails fast without waiting for timeout.
  const exited = await waitForWatcherHealth({
    watcher: mkWatcher({ exitCode: 1, output: () => 'boom' }),
    port: 41001,
    intervalMs: 5,
    fetchImpl: async () => {
      throw new Error('should not fetch');
    },
    sleepImpl: async () => {},
  });
  assert.equal(exited.status, 'exited');
});

test('createWatcherHarness never adopts a colliding watcher, retries on a fresh port, and uses unique tokens', async () => {
  // Simulate another parallel worker's healthy watcher already holding port P.
  const otherServer = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, pid: process.pid + 500000 }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ owner: 'wrong-watcher' }));
  });
  await new Promise((r) => otherServer.listen(0, '127.0.0.1', r));
  const collidingPort = otherServer.address().port;

  // Fake CLI child that mimics src/cli.js:785-794: on bind failure it logs
  // "API not started (EADDRINUSE)" and still writes state.json; on an open port
  // it binds, serves /healthz with process.pid and enforces api.token.
  const fakeWatcherScript = `
    const fs = require('node:fs');
    const http = require('node:http');
    const path = require('node:path');
    const stateDir = process.argv[process.argv.indexOf('--state-dir') + 1];
    const cfg = JSON.parse(fs.readFileSync(process.env.MESSAGES_CONTROL_CONFIG, 'utf8'));
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({ messageSnapshot: { ok: true } }));
    const srv = http.createServer((req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, pid: process.pid }));
      }
      if (req.headers.authorization !== 'Bearer ' + cfg.api.token) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'unauthorized' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ owner: 'own-watcher', pid: process.pid }));
    });
    srv.on('error', (err) => {
      console.warn('API not started (' + err.message + '); healthz and the dashboard are off.');
    });
    srv.listen(cfg.api.port, '127.0.0.1');
    process.on('SIGTERM', () => srv.close(() => process.exit(0)));
  `;

  let portCalls = 0;
  let releasedColliding = false;
  const reservePortImpl = async () => {
    portCalls++;
    if (portCalls === 1) {
      return {
        port: collidingPort,
        release: () => {
          releasedColliding = true;
        },
      };
    }
    return reservePort();
  };
  const spawnImpl = (execPath, args, opts) => {
    const stateIdx = args.indexOf('--state-dir');
    return spawn(execPath, ['-e', fakeWatcherScript, '--', '--state-dir', args[stateIdx + 1]], opts);
  };

  let h1;
  let h2;
  try {
    h1 = await createWatcherHarness({
      spawnImpl,
      reservePortImpl,
      healthTimeoutMs: 10000,
      healthIntervalMs: 20,
    });
    assert.notEqual(h1.port, collidingPort, 'harness must rotate off the colliding port');
    assert.equal(releasedColliding, true, 'old colliding lease must be released after rotating');
    const res = await h1.api('/api/threads');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.owner, 'own-watcher');
    assert.equal(body.pid, h1.watcher.pid);

    // Config file was updated to the bound port so external CLI commands reach the right watcher.
    const writtenCfg = JSON.parse(fs.readFileSync(h1.env.MESSAGES_CONTROL_CONFIG, 'utf8'));
    assert.equal(writtenCfg.api.port, h1.port);
    assert.equal(writtenCfg.api.token, h1.token);

    // Each harness gets a distinct bearer token.
    h2 = await createWatcherHarness({
      spawnImpl,
      healthTimeoutMs: 10000,
      healthIntervalMs: 20,
    });
    assert.notEqual(h1.token, h2.token, 'parallel harnesses must not share a static API token');
    assert.notEqual(h1.port, h2.port, 'parallel harnesses must not share a port');

    // A request to h1 carrying h2's token is rejected with 401.
    const cross = await fetch(`http://127.0.0.1:${h1.port}/api/threads`, {
      headers: { Authorization: `Bearer ${h2.token}` },
    });
    assert.equal(cross.status, 401);
  } finally {
    await h1?.close();
    await h2?.close();
    await new Promise((r) => otherServer.close(r));
  }
});
