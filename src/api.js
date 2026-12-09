import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { Counter, Gauge, Registry } from '@prometheus-io/client';
import { eventDetails, heldForReview, undoTarget } from './event-details.js';
import { digestText, parseSince } from './digest.js';
import { statusContract } from './status.js';

// The watcher's local HTTP API, on 127.0.0.1 only.
//   GET  /healthz         deployment health and running commit, including while waiting for the phone
//                        (no token only from a loopback peer naming a loopback Host)
//   GET  /metrics         Prometheus text (same rule as /healthz)
//   GET  /                the dashboard (asks for the token in the browser)
//   GET  /api/status, /api/events?since&limit, /api/events/:id, /api/review, /api/policies, /api/verdicts
//   GET  /api/messages?after&since&thread&direction&q&limit   new messages seen arriving (recorded)
//   GET  /api/messages/stream?after&thread&direction          the same, live, as server-sent events
//   GET  /api/threads?q&limit                                 the conversation list, live from the page
//   GET  /api/threads/:id/messages?limit                      one conversation, opened (marks it read)
//   POST /api/act {id, action}, /api/undo {event}, /api/scan {includeSeen, checkPictures, trashSpam, processAll}
//   POST /api/send {thread | to, text}                         sends a text now (dry run does not apply)
//   POST /api/digest {since}                                   sends the digest now to the notify channels
//   POST /api/refresh                                          reloads the Messages page now, so the list is what the phone has
//   GET  /api/openapi.json                                     the route document: every /api/ route with its side-effect class
// /api/* needs "Authorization: Bearer <api.token>".
// Every /api/ route is one entry in the `routes` table inside startApi and
// one operation in src/openapi.json; test/openapi.test.js keeps the two equal.
const DASHBOARD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dashboard.html');
// The route document, read once: a broken file stops the watcher at start
// rather than at the first request.
const OPENAPI = JSON.stringify(JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'openapi.json'), 'utf8')));
const START = Date.now();
const REPLAY_PAGE = 500;

// A send request checked before it reaches the page: a text, and exactly
// one of a listed thread's id or a phone number. Returns {thread, to, text}
// or {error}.
export function sendRequest(body) {
  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  const thread = body?.thread ? String(body.thread) : null;
  const to = body?.to ? String(body.to).trim() : null;
  if (!text) return { error: 'text required' };
  if (text.length > 2000) return { error: 'text is over 2000 characters' };
  // Typing a line break presses Enter, which sends what is typed so far.
  if (/[\r\n]/.test(text)) return { error: 'text must be one line' };
  if (!thread === !to) return { error: 'exactly one of thread (an id) or to (a phone number) required' };
  if (to) {
    const digits = to.replace(/\D/g, '').length;
    if (!/^\+?[\d\s().-]+$/.test(to) || digits < 7 || digits > 15) return { error: `to must be a phone number, not "${to}"` };
  }
  return { thread, to, text };
}

export function startApi({ settings, bind = '127.0.0.1', port, token, hosts = [], db, store, backend, health, deliver, refreshPage = null, messageEvents = null, policy, commit = null, notify = null, lcarsEvents = null, log = console.log }) {
  // The viewer enforces its own owner login. Only redirect to a configured
  // HTTPS origin, never a caller-supplied URL or a link containing credentials.
  const viewer = URL.parse(settings.api?.pairingOrigin);
  const login = viewer?.protocol === 'https:' && viewer.href === viewer.origin + '/' ? viewer.href : null;
  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      send(res, 500, { error: err.message });
    });
  });

  const send = (res, status, body, type = 'application/json') => {
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': `${type}; charset=utf-8`,
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(data),
      'X-Content-Type-Options': 'nosniff',
      ...(type === 'text/html' ? { 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'" } : {}),
    });
    res.end(data);
  };

  // Only names this server is meant to be reached by are accepted: loopback,
  // the bind address, and api.hosts from the config (a reverse proxy's public
  // name, the tailnet name). A browser sent here by DNS rebinding carries the
  // attacker's Host and is refused.
  const hostName = (req) => String(req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
  const allowed = new Set(['127.0.0.1', 'localhost', '[::1]', '::1', String(bind ?? '').toLowerCase(), ...hosts.map((h) => String(h).toLowerCase())]);
  const hostOk = (req) => allowed.has(hostName(req));
  // Token-free /healthz and /metrics need BOTH a loopback socket peer and a
  // loopback Host name (homelab#3931). The peer check stops a LAN client that
  // types `Host: 127.0.0.1`; the Host check stops proxied public traffic, which
  // a same-host reverse proxy also delivers over loopback but under a public
  // api.hosts name. Only a same-host caller that names loopback itself (the
  // Homelab edge's scrape rewrites `Host: 127.0.0.1`, the deploy health gate
  // calls 127.0.0.1) skips the token.
  const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
  const loopbackPeer = (req) => {
    const addr = String(req.socket?.remoteAddress ?? '');
    return addr === '::1' || /^(::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(addr);
  };
  const localCaller = (req) => loopbackPeer(req) && LOOPBACK_NAMES.has(hostName(req));

  const authorized = (req) => {
    const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    if (!token || !given || given.length !== token.length) return false;
    return timingSafeEqual(Buffer.from(given), Buffer.from(token));
  };

  const readJson = (req) =>
    new Promise((resolve, reject) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
        if (body.length > 65536) reject(new Error('body too large'));
      });
      req.on('end', () => {
        try {
          resolve(body ? JSON.parse(body) : {});
        } catch {
          reject(new Error('bad JSON'));
        }
      });
    });

  async function handle(req, res) {
    if (!hostOk(req)) return send(res, 421, { error: 'unexpected Host' });
    const url = new URL(req.url, 'http://localhost');
    // Health and metrics answer without the token only to a same-host caller
    // that names loopback (localCaller). Anyone else needs the token like
    // /api/*: a configured Host name alone
    // used to hand the pairing state and message counters to any process that
    // could reach the port (homelab#3931).
    if (req.method === 'GET' && (url.pathname === '/healthz' || url.pathname === '/metrics')) {
      if (!localCaller(req) && !authorized(req)) {
        return send(res, 401, { error: 'bearer token required for healthz and metrics unless called on loopback by name' });
      }
      if (url.pathname === '/healthz') {
        // commit: the source revision this process runs, so a deployment can
        // require the build it just started (null when unknown).
        const h = await health();
        // Only a known pairing wait can stand in for a working watcher.
        const ok = h.alive && (h.ok || h.pairing === true);
        return send(res, ok ? 200 : 503, { ...h, ok, commit });
      }
      return send(res, 200, await metrics(), 'text/plain; version=0.0.4');
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(res, 200, fs.readFileSync(DASHBOARD, 'utf8'), 'text/html');
    }
    if (login && req.method === 'GET' && url.pathname === '/login') {
      res.writeHead(302, { Location: login, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      return res.end();
    }
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    if (!authorized(req)) return send(res, 401, { error: 'bearer token required (api.token in the config)' });

    // A refresh is the cure for a stale page, so it only needs the pairing.
    const ready = (h) => (url.pathname === '/api/refresh' ? h.alive && h.paired : h.ok);
    if ((req.method === 'POST' || url.pathname.startsWith('/api/threads')) && !ready(await health())) {
      return send(res, 503, { ok: false, error: 'Messages watcher is not ready' });
    }
    // POST bodies are read before the route is looked up, so a bad body on
    // any path is reported the same way.
    const body = req.method === 'POST' ? await readJson(req) : null;
    for (const [route, run] of Object.entries(routes)) {
      const [method, template] = route.split(' ');
      if (method !== req.method) continue;
      const params = matchPath(template, url.pathname);
      if (params) return run({ req, res, url, body, params });
    }
    return send(res, req.method === 'GET' || req.method === 'POST' ? 404 : 405, { error: req.method === 'GET' || req.method === 'POST' ? 'not found' : 'method not allowed' });
  }

  // Path parameters of an OpenAPI path template ("/api/events/{id}") in a
  // request path, or null when the path is another route.
  const matchPath = (template, pathname) => {
    const names = [];
    const pattern = template.replace(/\{(\w+)\}/g, (_, name) => (names.push(name), '([^/]+)'));
    const found = new RegExp(`^${pattern}$`).exec(pathname);
    return found && Object.fromEntries(names.map((name, i) => [name, found[i + 1]]));
  };

  // Every route under /api/, keyed "METHOD path" with OpenAPI path templates.
  // src/openapi.json documents exactly these keys.
  const routes = {
    'GET /api/openapi.json': ({ res }) => send(res, 200, OPENAPI),
    'GET /api/status': async ({ res }) => send(res, 200, await status()),
    'GET /api/events': ({ res, url }) => {
      const since = Number(url.searchParams.get('since') ?? 0);
      const limit = Math.min(1000, Number(url.searchParams.get('limit') ?? 100));
      return send(res, 200, db.events({ since, limit }).map(({ text, ...r }) => r));
    },
    'GET /api/events/{id}': ({ res, params }) => {
      if (!/^\d+$/.test(params.id)) return send(res, 404, { error: 'not found' });
      const event = db.event(Number(params.id));
      if (!event) return send(res, 404, { error: 'event not found' });
      return send(res, 200, eventDetails(db, store, event));
    },
    'GET /api/messages': ({ res, url }) => send(res, 200, db.messages(messageQuery(url))),
    'GET /api/messages/stream': ({ req, res, url }) => stream(req, res, url),
    'GET /api/threads': async ({ res, url }) => {
      const r = await deliver({ type: 'threads', q: url.searchParams.get('q') ?? '', limit: clamp(url.searchParams.get('limit'), 50, 1000) });
      return r?.ok ? send(res, 200, r.threads) : send(res, 409, r ?? { ok: false, error: 'no answer from the page' });
    },
    'GET /api/threads/{id}/messages': async ({ res, url, params }) => {
      const limit = clamp(url.searchParams.get('limit'), 50, 500);
      const r = await deliver({ type: 'readMessages', id: decodeURIComponent(params.id), limit });
      if (!r) return send(res, 409, { ok: false, error: 'no answer from the page' });
      if (!r.ok) return send(res, /not in the loaded/.test(r.error ?? '') ? 404 : 409, r);
      return send(res, 200, r.thread);
    },
    'GET /api/review': ({ res }) => send(res, 200, review()),
    'GET /api/policies': ({ res }) => send(res, 200, { mode: settings.mode, dryRun: settings.dryRun, threshold: settings.threshold, spamAction: settings.spamAction, rules: policy.rules(settings) }),
    'GET /api/verdicts': ({ res }) => {
      const { verdicts = {} } = store.get('verdicts');
      return send(res, 200, verdicts);
    },
    'POST /api/act': async ({ res, body }) => {
      if (!body.id || !/^(block|trash|archive|keep)$/.test(body.action ?? '')) return send(res, 400, { error: 'id and action (block|trash|archive|keep) required' });
      const r = await deliver({ type: 'act', id: String(body.id), action: body.action, live: !settings.dryRun });
      return send(res, r?.ok ? 200 : 409, r ?? { ok: false, error: 'no answer from the page' });
    },
    'POST /api/undo': async ({ res, body }) => {
      const target = undoTarget(db, store, body.event);
      if (target.error === 'not_found') return send(res, 404, { error: `no event ${body.event}` });
      if (!target.ok) return send(res, 400, { error: `event ${target.event.id} ("${target.event.outcome}") cannot be undone` });
      const r = await deliver(target.msg);
      return send(res, r?.ok ? 200 : 409, r ?? { ok: false, error: 'no answer from the page' });
    },
    'POST /api/send': async ({ res, body }) => {
      const request = sendRequest(body);
      if (request.error) return send(res, 400, { ok: false, error: request.error });
      const r = await deliver({ type: 'sendMessage', ...request });
      if (!r) return send(res, 409, { ok: false, error: 'no answer from the page' });
      return send(res, r.ok ? 200 : /not in the loaded/.test(r.error ?? '') ? 404 : 409, r);
    },
    'POST /api/digest': async ({ res, body }) => {
      // An on-demand digest through the configured notify channels. It
      // leaves the scheduled digest's metrics alone, like `digest --send`.
      if (!notify) return send(res, 503, { ok: false, error: 'notifications are not available in this watcher' });
      let since;
      try {
        since = parseSince(body.since ?? '24h');
      } catch {
        return send(res, 400, { ok: false, error: 'since wants a number and h, d or m, e.g. "24h"' });
      }
      const now = Date.now();
      const sent = await notify(settings, 'digest', digestText(db, { since: now - since, now }));
      const delivered = sent.filter(Boolean).length;
      if (!sent.length) return send(res, 409, { ok: false, error: 'no notify channel takes the digest', delivered: 0, total: 0 });
      const ok = delivered === sent.length;
      return send(res, ok ? 200 : 502, { ok, delivered, total: sent.length });
    },
    'POST /api/refresh': async ({ res }) => {
      // Waits for a running scan or read, reloads, and answers once the
      // reloaded list is in the message log, so /api/messages is current.
      const done = await refreshPage?.();
      if (done == null) return send(res, 503, { ok: false, error: 'the watcher is not watching yet' });
      const page = (await health()).page ?? null;
      return send(res, done ? 200 : 409, done ? { ok: true, page } : { ok: false, error: 'the page stayed busy, the reload failed, or the reloaded list was not recorded in time; try again shortly', page });
    },
    'POST /api/scan': async ({ res, body }) => {
      const opts = Object.fromEntries(['includeSeen', 'checkPictures', 'trashSpam', 'processAll'].map((k) => [k, !!body[k]]));
      const r = await deliver({ type: 'scanNow', ...opts });
      return send(res, 200, r ?? {});
    },
  };

  const clamp = (value, fallback, max) => {
    const n = Number(value ?? fallback);
    return Number.isFinite(n) && n > 0 ? Math.min(max, Math.floor(n)) : fallback;
  };
  const cursor = (value) => (value != null && /^\d+$/.test(String(value)) ? Number(value) : null);
  function messageQuery(url, { after = cursor(url.searchParams.get('after')) } = {}) {
    const direction = url.searchParams.get('direction');
    return {
      after,
      since: Number(url.searchParams.get('since') ?? 0) || 0,
      thread: url.searchParams.get('thread') || null,
      direction: direction === 'in' || direction === 'out' ? direction : null,
      q: url.searchParams.get('q') || null,
      limit: clamp(url.searchParams.get('limit'), 100, 1000),
    };
  }

  // Server-sent events: one "message" event per new message, its id the
  // row id. With ?after=ID (or the Last-Event-ID a reconnecting client
  // sends) every row after that id is replayed first, so nothing is lost
  // across a reconnect. The replay goes page by page, waits whenever the
  // client is behind (drain) and yields between pages, so a long backlog
  // neither fills memory nor holds up other requests; live messages that
  // arrive meanwhile wait their turn. A comment line every 25 s keeps
  // proxies from timing out.
  function stream(req, res, url) {
    const after = cursor(url.searchParams.get('after') ?? req.headers['last-event-id']);
    const query = messageQuery(url, { after });
    const matches = (m) => (!query.thread || m.threadId === query.thread) && (!query.direction || m.direction === query.direction);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    let last = after ?? 0;
    let closed = false;
    let replaying = after != null;
    const waiting = [];
    // False when the client is behind and the replay should wait.
    const write = (m) => {
      if (m.id <= last) return true;
      last = m.id;
      return res.write(`id: ${m.id}\nevent: message\ndata: ${JSON.stringify(m)}\n\n`);
    };
    const drained = () =>
      new Promise((resolve) => {
        const done = () => {
          res.off('drain', done);
          res.off('close', done);
          resolve();
        };
        res.on('drain', done);
        res.on('close', done);
      });
    res.write(`retry: 5000\n: ${settings.messageRetentionDays > 0 ? 'watching for messages' : 'messageRetentionDays is 0: no messages are recorded'}\n\n`);
    // Subscribed before the replay reads anything, so no row falls between
    // the two; the ids drop whatever both deliver.
    const onMessage = (m) => {
      if (!matches(m)) return;
      if (replaying) waiting.push(m);
      else write(m);
    };
    messageEvents?.on('message', onMessage);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    const stop = () => {
      closed = true;
      clearInterval(ping);
      messageEvents?.off('message', onMessage);
    };
    req.on('close', stop);
    res.on('error', stop);
    if (!replaying) return;
    (async () => {
      for (let page; !closed && (!page || page.length === REPLAY_PAGE); ) {
        page = db.messages({ ...query, after: last, limit: REPLAY_PAGE });
        for (const m of page) if (!write(m) && !closed) await drained();
        await new Promise((resolve) => setImmediate(resolve));
      }
      replaying = false;
      for (const m of waiting.splice(0)) if (!closed) write(m);
    })().catch((err) => {
      log(`message stream replay failed: ${err.message}`);
      res.destroy();
    });
  }

  const review = () => heldForReview(db, store, policy, settings);

  async function status() {
    const { lastScan, baselined = false, scanOutcome = null, lastScanSuccess = null } = store.get(['lastScan', 'baselined', 'scanOutcome', 'lastScanSuccess']);
    const h = await health();
    return {
      ...h,
      // The shared status contract (src/status.js). Its ok is stricter than
      // the health check's: a failing model or digest also clears it.
      // /healthz, the metrics and the request gate keep the health check's.
      ...statusContract({
        health: h,
        commit,
        modelFailing: !!backend.pausedUntil,
        scanOutcome,
        lastScanSuccess,
        digestSchedule: db.getMeta('digestSchedule'),
        lastDigest: db.getMeta('lastDigest'),
        lastDigestSuccess: db.getMeta('lastDigestSuccess'),
        lcarsEvents: lcarsEvents?.dependency() ?? null,
      }),
      canSignIn: !!login && !!h.pairing && !h.paired && h.alive,
      mode: settings.mode,
      dryRun: settings.dryRun,
      spamAction: settings.spamAction,
      model: settings.model,
      baselined,
      lastScan: lastScan ? { time: lastScan.time, summary: lastScan.summary } : null,
      lastDigest: db.getMeta('lastDigest'),
      last24h: db.counts(Date.now() - 86400000),
      llm: { ...backend.stats, retryAt: backend.pausedUntil || null },
      startedAt: START,
    };
  }

  // Prometheus metrics on their own registry: only the series below, no
  // default Node.js process collectors.
  const registry = new Registry();
  const gauge = (name, help, labelNames = []) => new Gauge({ name, help, labelNames, registers: [registry] });
  const counter = (name, help, labelNames = []) => new Counter({ name, help, labelNames, registers: [registry] });
  const m = {
    up: gauge('messages_control_up', '1 while the watcher process runs.'),
    buildInfo: gauge('messages_control_build_info', 'Always 1; commit is the source revision this process runs ("unknown" when unknown).', ['commit']),
    healthy: gauge('messages_control_healthy', '1 when paired and the watcher is loaded on a responsive page that is being reloaded on time.'),
    paired: gauge('messages_control_paired', '1 when the browser profile is paired with the phone.'),
    dryRun: gauge('messages_control_dry_run', '1 when actions are only logged.'),
    lastScan: gauge('messages_control_last_scan_timestamp_seconds', 'When the page last finished a scan.'),
    pageLoaded: gauge('messages_control_page_loaded_timestamp_seconds', 'When the Messages page was last loaded (0 before the watcher starts watching). Texts pushed since may be missing until the next load.'),
    pageReloads: counter('messages_control_page_reloads_total', 'Page reloads since the process started, by kind: done (all), of which forced (past a busy page) and triggered (the page reported its connection down), and failed.', ['kind']),
    found: counter('messages_control_messages_found_total', 'Texts recorded since the process started, by how they were found: push (the open page showed them), reload (only a page reload showed them: a missed push), start (already there when the watcher started).', ['by']),
    clientDown: gauge('messages_control_page_client_down_seconds', "How long the page has been cut off: its connection to Google down, or its session with the phone ended or taken by another browser (0 while it is up)."),
    clientEvents: counter('messages_control_page_client_events_total', "Events the page's client logged since the page was loaded, by event: connection events, session_<status>, and push_<type> for each update the phone pushed.", ['event']),
    digestScheduled: gauge('messages_control_digest_scheduled', '1 when the watcher has a daily digest schedule configured (digest.time).'),
    digestScheduledSince: gauge('messages_control_digest_scheduled_since_timestamp_seconds', 'Unix timestamp when the current daily digest schedule was enabled or changed (0 if not scheduled).'),
    digestLastRun: gauge('messages_control_digest_last_run_timestamp_seconds', 'When the watcher last attempted a scheduled daily digest delivery (0 if never).'),
    digestLastSuccess: gauge('messages_control_digest_last_success_timestamp_seconds', 'When the watcher last delivered a scheduled daily digest to every configured channel (0 if never).'),
    events: counter('messages_control_events_total', 'Log entries ever recorded, by outcome.', ['outcome']),
    verdicts: gauge('messages_control_verdicts', 'Cached verdicts, by label.', ['label']),
    llmCalls: counter('messages_control_llm_calls_total', 'Classifier calls since the process started.'),
    llmFailures: counter('messages_control_llm_failures_total', 'Classifier calls that failed since the process started.'),
    llmSeconds: counter('messages_control_llm_seconds_total', 'Time spent in the classifier since the process started.'),
    lcarsEvents: counter('messages_control_lcars_events_total', 'Events for LCARS since the process started, by kind and outcome: delivered, duplicate (LCARS had it already), rejected (LCARS refused it; not sent again), dropped (the queue was full or the event waited over an hour) and retrying (one count per failed try).', ['kind', 'outcome']),
    lcarsQueue: gauge('messages_control_lcars_events_queue_depth', 'Events waiting to be delivered to LCARS (0 while the publisher is off).'),
    processStart: gauge('process_start_time_seconds', 'Start time of the process since unix epoch in seconds.'),
  };
  // Exported only once a scheduled digest has run, so an alert on 0 means a
  // real failure.
  // Exported only once the page has reported, so 0 means "not" and never
  // "not known yet".
  m.clientTapped = new Gauge({ name: 'messages_control_page_client_tapped', help: "1 when the watcher is reading the Messages page's own client log, 0 when it could not find it (Google changed the page).", registers: [] });
  m.clientConnected = new Gauge({ name: 'messages_control_page_client_connected', help: "1 when the page's client has a working connection to Google and an active session with the phone, 0 otherwise.", registers: [] });
  const digestLastOk = new Gauge({ name: 'messages_control_digest_last_ok', help: '1 when the last scheduled daily digest succeeded, 0 when it failed.', registers: [] });
  m.up.set(1);
  m.buildInfo.set({ commit: commit ?? 'unknown' }, 1);
  m.processStart.set(Math.floor(START / 1000));
  const seconds = (ms) => (typeof ms === 'number' && ms ? Math.floor(ms / 1000) : 0);

  async function metrics() {
    const h = await health();
    const all = db.counts(0);
    const { verdicts = {} } = store.get('verdicts');
    const { lastScan } = store.get('lastScan');
    const lastDigest = db.getMeta('lastDigest');
    const lastDigestSuccess = db.getMeta('lastDigestSuccess');
    const digestSchedule = db.getMeta('digestSchedule');
    const scheduled = Boolean(digestSchedule?.enabled);
    m.healthy.set(h.ok ? 1 : 0);
    m.paired.set(h.paired ? 1 : 0);
    m.dryRun.set(settings.dryRun ? 1 : 0);
    m.lastScan.set(seconds(lastScan?.time));
    m.pageLoaded.set(seconds(h.page?.loadedAt));
    m.pageReloads.reset();
    for (const [kind, value] of [['done', h.page?.reloads], ['forced', h.page?.forced], ['triggered', h.page?.triggered], ['failed', h.page?.failures]]) m.pageReloads.inc({ kind }, value ?? 0);
    // Unknown is not 0: both gauges are exported only once there is an answer.
    const client = h.page?.client;
    for (const [g, value] of [[m.clientTapped, client?.tapped], [m.clientConnected, client?.connected]]) {
      if (typeof value === 'boolean') {
        g.set(value ? 1 : 0);
        if (!registry.getSingleMetric(g.name)) registry.registerMetric(g);
      } else registry.removeSingleMetric(g.name);
    }
    m.found.reset();
    for (const [by, value] of Object.entries(h.page?.found ?? {})) m.found.inc({ by }, value);
    m.clientDown.set(client?.downSeconds ?? 0);
    m.clientEvents.reset();
    for (const [event, value] of Object.entries(client?.events ?? {})) m.clientEvents.inc({ event }, value);
    m.digestScheduled.set(scheduled ? 1 : 0);
    m.digestScheduledSince.set(scheduled ? seconds(digestSchedule?.since) : 0);
    m.digestLastRun.set(seconds(lastDigest?.time));
    m.digestLastSuccess.set(seconds(lastDigestSuccess));
    if (lastDigest) {
      digestLastOk.set(lastDigest.ok ? 1 : 0);
      if (!registry.getSingleMetric(digestLastOk.name)) registry.registerMetric(digestLastOk);
    } else registry.removeSingleMetric(digestLastOk.name);
    // The counters mirror totals kept elsewhere (the events table, the
    // backend's stats), so each scrape replaces their values.
    m.events.reset();
    for (const [outcome, key] of [['blocked', 'blocked'], ['deleted', 'deleted'], ['archived', 'archived'], ['dry_run', 'dryRun'], ['error', 'errors'], ['any', 'total']]) {
      m.events.inc({ outcome }, all[key] ?? 0);
    }
    m.verdicts.reset();
    for (const v of Object.values(verdicts)) m.verdicts.inc({ label: String(v.label) });
    for (const [c, value] of [[m.llmCalls, backend.stats.calls], [m.llmFailures, backend.stats.failures], [m.llmSeconds, backend.stats.ms / 1000]]) {
      c.reset();
      c.inc(value ?? 0);
    }
    const published = lcarsEvents?.stats() ?? { queueDepth: 0, counts: [] };
    m.lcarsQueue.set(published.queueDepth);
    m.lcarsEvents.reset();
    for (const { kind, outcome, value } of published.counts) m.lcarsEvents.inc({ kind, outcome }, value);
    return registry.metrics();
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    // The route list, for the test that holds the route document to it.
    server.routes = Object.keys(routes);
    server.listen(port, bind, () => {
      log(`API on http://${bind}:${port} (healthz, metrics; dashboard at /)`);
      resolve(server);
    });
  });
}
