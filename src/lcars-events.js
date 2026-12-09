import { createHmac } from 'node:crypto';

// Publishes what the watcher already notices to an LCARS hook source, so an
// agent can `lcars watch hook:messages` instead of polling this API.
//
// An event leaves the LAN and is typed into agent terminals, so it carries
// no content: a kind from the list below and an id built from that kind and
// a number this install counts itself (a row id of its own database, a
// counter, a clock reading). Never a sender, a phone number, a thread id or
// message text; there is no `object`, because the only thing an event could
// be about is a conversation. The agent reads the details from this API.
//
// Configured by the environment only: LCARS_HOOK_URL (the whole endpoint,
// source name included) and LCARS_HOOK_SECRET. Without both the publisher is
// off: nothing is queued and nothing is sent.
export const KINDS = ['text-received', 'review-queued', 'pairing-lost', 'pairing-restored', 'scan-failed'];
export const OUTCOMES = ['delivered', 'duplicate', 'rejected', 'dropped', 'retrying'];
// The contract's token rule for an id (LCARS OPERATIONS.md, "Hook event sources").
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;

const MAX_BODY_BYTES = 4096;
const FAILING_AFTER_MS = 15 * 60000;
const MAX_BACKOFF_MS = 5 * 60000;

// The LCARS-Signature header for a body sent at t (unix milliseconds): an
// HMAC-SHA256 over "<t>.<body>", the exact bytes that go on the wire.
export function signature(secret, t, body) {
  return `t=${t},s=${createHmac('sha256', secret).update(`${t}.`).update(body).digest('hex')}`;
}

// The endpoint, or null when it is not one this publisher will sign for: the
// signed body only ever goes to an HTTPS URL without credentials in it.
function endpoint(value) {
  const url = URL.parse(String(value ?? '').trim());
  return url && url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
}

export function createPublisher({
  env = process.env,
  fetchImpl = fetch,
  now = Date.now,
  maxQueue = 200,
  maxAgeMs = 3600000,
  timeoutMs = 5000,
  backoffMs = 5000,
  coalesceMs = 3000,
  log = console.warn,
} = {}) {
  const secret = String(env.LCARS_HOOK_SECRET ?? '');
  const given = String(env.LCARS_HOOK_URL ?? '').trim();
  const url = given && secret ? endpoint(given) : null;
  if (given && secret && !url) log('LCARS events are off: LCARS_HOOK_URL must be an https URL without credentials.');
  const enabled = !!url;

  const counts = new Map(); // "kind outcome" -> n
  const count = (kind, outcome) => counts.set(`${kind} ${outcome}`, (counts.get(`${kind} ${outcome}`) ?? 0) + 1);
  const queue = [];
  // The event being sent is out of the queue, so an overflow while LCARS
  // answers drops a waiting event and never the one on the wire.
  let inflight = null;
  const pending = new Map(); // kind -> { n, timer }
  let timer = null;
  let sending = false;
  let stopped = false;
  // For the status dependency: since when deliveries have been failing, and
  // the last answer that says the publisher itself is wrong.
  let failingSince = null;
  let refused = null;

  function publish(kind, id, { occurredAt = now() } = {}) {
    if (!enabled || stopped) return false;
    if (!KINDS.includes(kind) || !ID_PATTERN.test(String(id))) {
      log(`LCARS event not queued: ${KINDS.includes(kind) ? 'its id is not a valid token' : 'unknown kind'}.`);
      return false;
    }
    // The same event noticed twice while it waits is still one event.
    if (inflight?.id === id || queue.some((e) => e.id === id)) return true;
    const body = Buffer.from(JSON.stringify({ id: String(id), kind, occurredAt: new Date(occurredAt).toISOString() }));
    if (body.length > MAX_BODY_BYTES) return false;
    queue.push({ id, kind, body, queuedAt: now(), attempts: 0 });
    // A wake-up that is an hour late or 200 behind is no use: the oldest goes.
    while (queue.length > maxQueue) count(queue.shift().kind, 'dropped');
    schedule(0);
    return true;
  }

  // One event for a pass that finds several items: the numbers noted within
  // coalesceMs become one event named for the highest, so a busy scan is one
  // notice and the id is the same whenever the same rows are found.
  function note(kind, n) {
    if (!enabled || stopped || !Number.isSafeInteger(n) || n < 0) return;
    const p = pending.get(kind);
    if (p) {
      p.n = Math.max(p.n, n);
      return;
    }
    const entry = { n };
    entry.timer = setTimeout(() => {
      pending.delete(kind);
      publish(kind, `${kind}.${entry.n}`);
    }, coalesceMs);
    entry.timer.unref?.();
    pending.set(kind, entry);
  }

  function schedule(delay) {
    if (stopped || timer || sending || !queue.length) return;
    timer = setTimeout(() => {
      timer = null;
      drain().catch((err) => log(`LCARS event delivery stopped: ${err.message}`));
    }, delay);
    timer.unref?.();
  }

  async function drain() {
    if (sending) return;
    sending = true;
    let wait = 0;
    try {
      while (queue.length && !stopped) {
        const event = queue.shift();
        if (now() - event.queuedAt > maxAgeMs) {
          count(event.kind, 'dropped');
          continue;
        }
        inflight = event;
        let answer;
        try {
          answer = await send(event);
        } finally {
          inflight = null;
        }
        if (answer.done) {
          count(event.kind, answer.outcome);
          continue;
        }
        // LCARS is not answering: the event goes back to the front and the
        // whole queue waits, in order. If the queue filled up meanwhile, it
        // is the oldest and is the one dropped.
        event.attempts++;
        count(event.kind, 'retrying');
        failingSince ??= now();
        if (queue.length >= maxQueue) count(event.kind, 'dropped');
        else queue.unshift(event);
        wait = Math.min(MAX_BACKOFF_MS, Math.max(answer.retryAfterMs ?? 0, backoffMs * 2 ** Math.min(event.attempts - 1, 10)));
        break;
      }
    } finally {
      sending = false;
    }
    if (queue.length) schedule(wait);
  }

  async function send(event) {
    const t = now();
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'LCARS-Signature': signature(secret, t, event.body) },
        body: event.body,
        // A redirect would carry the signed event to another host.
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return { done: false };
    }
    const status = res.status;
    if (status === 200) {
      const answer = await res.json().catch(() => ({}));
      failingSince = null;
      refused = null;
      return { done: true, outcome: answer?.outcome === 'duplicate' ? 'duplicate' : 'delivered' };
    }
    await res.body?.cancel().catch(() => {});
    if (status === 408 || status === 429 || status >= 500) {
      const seconds = Number(res.headers.get('retry-after'));
      return { done: false, retryAfterMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0 };
    }
    // The request itself is wrong (400, 401, 413 and the like): sending it
    // again fails the same way.
    if (status === 400 || status === 401) refused = status;
    return { done: true, outcome: 'rejected' };
  }

  // Counts since the process started and how many events wait, for /metrics.
  const stats = () => ({
    queueDepth: queue.length + (inflight ? 1 : 0),
    counts: [...counts].map(([key, value]) => {
      const [kind, outcome] = key.split(' ');
      return { kind, outcome, value };
    }),
  });

  // The /api/status dependency, or null when the publisher is off: off is a
  // setting, not a failure.
  function dependency() {
    if (!enabled) return null;
    const reason = refused
      ? `LCARS refused the last event (HTTP ${refused}): the hook source or its secret is wrong`
      : failingSince != null && now() - failingSince > FAILING_AFTER_MS
        ? `LCARS has not accepted an event since ${new Date(failingSince).toISOString().replace(/\.\d{3}Z$/, 'Z')}`
        : null;
    return { name: 'lcars-events', ok: !reason, reason };
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
    for (const p of pending.values()) clearTimeout(p.timer);
    pending.clear();
  }

  return { enabled, publish, note, stats, dependency, stop };
}

// The pairing with the phone, as events: one when it is lost and one when it
// is back, however often the watcher looks or restarts in between. The count
// of losses is kept in the watcher's own database, so the id of a loss is the
// same after a restart and is not published twice.
export function pairingEvents(db, publisher, key = 'lcarsPairing') {
  return (lost) => {
    if (!publisher.enabled) return;
    try {
      const state = db.getMeta(key) ?? { n: 0, lost: false };
      if (!!state.lost === lost) return;
      const next = { n: lost ? state.n + 1 : state.n, lost };
      db.setMeta(key, next);
      const kind = lost ? 'pairing-lost' : 'pairing-restored';
      publisher.publish(kind, `${kind}.${next.n}`);
    } catch (err) {
      console.warn('pairing event not published:', err.message);
    }
  };
}
