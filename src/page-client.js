// What the Messages page's own client says about its connection to Google
// (client-log.js passes the lines on). `down` is the time since which the
// page has had no working bind: texts cannot reach it, and it may not say so
// anywhere a person or the conversation list would show.
//
// The page rebinds by itself within seconds, so a short `down` is normal; one
// that lasts `downAfter` is taken for a connection the page will not mend,
// and the caller reloads the page.
const UP = new Set(['bound', 'received']);
const DOWN = new Set(['listen', 'rebind', 'ended', 'error', 'disconnect', 'auth_expired']);
// The page closed the connection itself without a session status that says
// why (a second tab taking the tab lock does that): reported, but a reload
// would take the session back from whoever is using it, so it is left to the
// backstop reload.
const PAUSE = 'disconnect';
const KNOWN = new Set([...UP, ...DOWN, 'polling', 'cancelled']);
// What the phone pushes, by the type number in the page's log line. The
// others are counted by number.
const PUSH = { 2: 'conversations', 3: 'messages', 4: 'typing', 5: 'settings', 6: 'alert', 7: 'ack' };
// A pushed message the page set aside because its parts were not ready to
// show: only a later update for it, or a reload, shows it. When no message
// update follows within this long, the page is reloaded.
const IGNORED_FOR = 5 * 60000;
// The session the phone grants the page (docs/messages-web-internals.md).
// The phone ends it when the page reports no user activity or after its own
// timeout, and the page then disconnects for good: only a reload starts a
// new one. A session another browser took over is left to them for
// `yieldFor`, then taken back: the page cannot tell when they are done, and
// until then no text reaches it.
//
// The page has two connections that log the same lines: one to the phone,
// which the session governs, and one for RCS, which keeps rebinding after
// the session is gone. So a session that is not ACTIVE counts as down
// whatever the connection lines say.
const ENDED = { INACTIVE_LACK_OF_ACTIVITY: 'for lack of activity', INACTIVE_TIMEOUT: 'after its timeout' };
const TAKEN = new Set(['INACTIVE_PREEMPTED', 'INACTIVE_PREEMPTED_RPC']);
const SIDE = new Set(['user_inactive', 'activity_notified', 'new_version', 'msg_ignored']);

export function createClientMonitor({ downAfter = 3 * 60000, yieldFor = 30 * 60000, now = Date.now, log = console.log } = {}) {
  let state;
  const counts = {};
  const reset = () => {
    for (const k of Object.keys(counts)) delete counts[k];
    state = { tapped: null, last: null, lastAt: null, receivedAt: null, downSince: null, paused: false, session: null, sessionDownSince: null, ended: null, takenAt: null, pushAt: null, ignoredAt: null, newVersion: false };
  };
  reset();

  function record(entry) {
    if (!entry || typeof entry.event !== 'string') return;
    const { event } = entry;
    const time = Number.isFinite(entry.time) ? entry.time : now();
    if (event === 'tapped' || event === 'untapped') {
      state.tapped = event === 'tapped';
      if (!state.tapped) log('Page client log not found: Google changed its page; reloading on the timer only.');
      return;
    }
    if (event === 'session') {
      const { status } = entry;
      if (typeof status !== 'string' || !/^[A-Z_]{1,40}$/.test(status)) return;
      counts[`session_${status.toLowerCase()}`] = (counts[`session_${status.toLowerCase()}`] ?? 0) + 1;
      state.session = status;
      if (status === 'ACTIVE') {
        state.ended = null;
        state.takenAt = null;
        state.sessionDownSince = null;
      } else {
        state.sessionDownSince ??= time;
        // A session gone without the phone saying it ended it was taken:
        // by another browser, or (with no status of its own) by another tab.
        if (ENDED[status]) state.ended = status;
        else if (!state.ended) state.takenAt ??= time;
      }
      if (!entry.replayed) log(`Page client: session ${status}`);
      return;
    }
    if (event === 'push') {
      if (!Number.isInteger(entry.kind) || entry.kind < 0 || entry.kind > 99) return;
      const name = `push_${PUSH[entry.kind] ?? entry.kind}`;
      counts[name] = (counts[name] ?? 0) + 1;
      state.pushAt = time;
      // A later message update may be the one that shows it.
      if (entry.kind === 3 && state.ignoredAt != null && time > state.ignoredAt) state.ignoredAt = null;
      return;
    }
    if (SIDE.has(event)) {
      counts[event] = (counts[event] ?? 0) + 1;
      if (event === 'new_version') state.newVersion = true;
      if (event === 'msg_ignored') state.ignoredAt ??= time;
      if (event !== 'activity_notified' && !entry.replayed) log(`Page client: ${event}`);
      return;
    }
    if (!KNOWN.has(event)) return;
    counts[event] = (counts[event] ?? 0) + 1;
    state.last = event;
    state.lastAt = time;
    if (UP.has(event)) {
      if (state.downSince != null && time - state.downSince >= 5000 && !entry.replayed) log(`Page client: connection back after ${Math.round((time - state.downSince) / 1000)} s.`);
      state.downSince = null;
      if (event === 'received') state.receivedAt = time;
    } else if (DOWN.has(event)) {
      state.downSince ??= time;
    }
    if (event === PAUSE) {
      state.paused = true;
      // Closed with no session status to say why: another tab took the tab
      // lock. Counted as taken from now, like a session another browser took.
      if (!state.ended) {
        state.takenAt ??= time;
        state.sessionDownSince ??= time;
      }
    }
    else if (UP.has(event) || event === 'listen') state.paused = false;
    // Every line but the per-message one, which would be most of the log.
    if (event !== 'received' && !entry.replayed) {
      const detail = [entry.attempt > 1 ? `attempt ${entry.attempt}` : '', entry.reason ? `reason ${entry.reason}` : '', entry.code != null ? `code ${entry.code}` : ''].filter(Boolean).join(', ');
      log(`Page client: ${event}${detail ? ` (${detail})` : ''}`);
    }
  }

  return {
    record,
    // A new page load starts a new connection and a new log.
    reset,
    // Why the page should be reloaded now, or null.
    reloadReason() {
      if (state.ended) return `the phone ended the page's session ${ENDED[state.ended]}`;
      if (state.takenAt != null) {
        const held = now() - state.takenAt;
        return held < yieldFor ? null : `another browser took the session ${Math.round(held / 60000)} min ago and no text has reached the page since`;
      }
      if (state.newVersion) return 'Google has a new version of the page';
      if (state.ignoredAt != null && now() - state.ignoredAt >= IGNORED_FOR) return `the page set aside a pushed message it could not show ${Math.round((now() - state.ignoredAt) / 60000)} min ago and nothing has shown it since`;
      if (state.downSince == null || now() - state.downSince < downAfter) return null;
      return `the page's connection to Google has been down for ${Math.round((now() - state.downSince) / 60000)} min (last: ${state.last})`;
    },
    // True while a taken session is being left to whoever took it.
    yielding() {
      return !state.ended && state.takenAt != null && now() - state.takenAt < yieldFor;
    },
    // One line on the connection, for the record of a text the page missed.
    describe() {
      if (!state.tapped) return 'connection log not read';
      const ago = (t) => (t == null ? 'never' : `${Math.round((now() - t) / 60000)} min before`);
      return `connection ${state.last == null ? 'unknown' : state.downSince == null ? 'up' : `down ${Math.round((now() - state.downSince) / 60000)} min`}, last event ${state.last ?? 'none'} ${ago(state.lastAt)}, last message from Google ${ago(state.receivedAt)}, last update from the phone ${ago(state.pushAt)}, session ${state.session ?? 'unknown'}, events ${JSON.stringify(counts)}`;
    },
    status() {
      const since = Math.min(state.downSince ?? Infinity, state.sessionDownSince ?? Infinity);
      const down = since === Infinity ? 0 : Math.max(0, now() - since);
      return { tapped: state.tapped, connected: !state.tapped ? null : since !== Infinity ? false : state.last != null ? true : null, last: state.last, lastAt: state.lastAt, receivedAt: state.receivedAt, downSeconds: Math.floor(down / 1000), paused: state.paused, session: state.session, sessionEnded: state.ended, taken: state.takenAt != null, pushAt: state.pushAt, events: { ...counts } };
    },
  };
}
