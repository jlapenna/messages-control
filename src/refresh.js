// Keeps the Messages page fresh. Google pushes new texts to an open page,
// but the push can stop without any sign on the page, and a pairing revoked
// elsewhere does not move it either: only a load shows what the phone has.
// So the page is reloaded once it is older than `every`, and sooner when the
// caller has a reason (`reason()`: the page's own client reporting its
// connection down), though not within `reasonGap` of the last load, so a
// connection that stays down does not reload the page in a loop.
//
// A reload waits while the page is busy (a scan, an API read or a send), and
// looks again `retry` later rather than at the next period: the scan backstop
// in content.js runs on a period that divides this one, so a check made once
// per period met a running scan every time and the page was never reloaded.
// A page still busy `forceAfter` past due is taken for stuck and reloaded
// anyway, unless it is held: a pairing recovery drives the page itself for
// as long as the phone takes, and loads it when it is done.
export function startPageRefresh({ every, retry = 5000, forceAfter = 10 * 60000, isBusy, isHeld = () => false, defer = () => false, reason = () => null, reasonGap = 10 * 60000, reload, settle = async () => true, now = Date.now, log = console.warn, setTimer = setInterval }) {
  const state = { loadedAt: now(), reloads: 0, forced: 0, triggered: 0, failures: 0 };
  let running = null;

  // Any load counts: a pairing recovery or a navigation by Messages itself
  // also fetched the list again.
  let wantedSince = null;
  const loaded = () => {
    state.loadedAt = now();
    wantedSince = null;
  };

  // wait: also see the reloaded list recorded before answering.
  async function run({ force = false, wait = false, triggered = false } = {}) {
    if (running) return wait ? running.then((ok) => ok && settle()) : running;
    running = (async () => {
      try {
        await reload();
        state.reloads++;
        if (force) state.forced++;
        if (triggered) state.triggered++;
        loaded();
        return wait ? await settle() : true;
      } catch (err) {
        state.failures++;
        log(`reload failed: ${String(err?.message ?? err).split('\n')[0]}`);
        return false;
      } finally {
        running = null;
      }
    })();
    return running;
  }

  async function tick() {
    if (running || isHeld()) return;
    const age = now() - state.loadedAt;
    const why = age >= reasonGap ? reason() : null;
    wantedSince = why ? (wantedSince ?? now()) : null;
    if (age < every && !why) return;
    // The periodic reload waits while the caller says so (another browser
    // has the session); a reload for a reason does not.
    if (!why && defer()) return;
    const due = Math.min(state.loadedAt + every, wantedSince ?? Infinity);
    if (await isBusy()) {
      if (now() - due < forceAfter) return;
      log(`The page has been busy for ${Math.round((now() - due) / 60000)} min past its reload; reloading anyway.`);
      return run({ force: true, triggered: !!why });
    }
    if (why) log(`Reloading the page: ${why}.`);
    return run({ triggered: !!why });
  }

  // Reload as soon as the page is idle, for a caller that needs the current
  // list now, and answer once what the reloaded list shows is recorded.
  // Answers false when the page stayed busy or held for `wait`, or the
  // reloaded list was not recorded in time.
  async function refreshNow({ wait = 60000, step = 250, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    const end = now() + wait;
    while (isHeld() || (await isBusy())) {
      if (now() >= end) return false;
      await sleep(step);
    }
    return run({ wait: true });
  }

  const timer = setTimer(() => tick().catch((err) => log(`reload check failed: ${err.message}`)), retry);
  timer?.unref?.();

  return {
    tick,
    loaded,
    refreshNow,
    // overdue: how long past its reload the page is (the period's, or one a
    // reason asked for), 0 while it is fresh.
    // stale: past due by twice what the forced reload allows, so reloads are
    // failing and the list cannot be trusted.
    status() {
      const age = now() - state.loadedAt;
      // The same deadline tick() works to: the period, or sooner when a
      // reason asked for a reload (cleared when the reason goes or the page
      // loads).
      const overdue = wantedSince == null && defer() ? 0 : Math.max(0, now() - Math.min(state.loadedAt + every, wantedSince ?? Infinity));
      return { loadedAt: state.loadedAt, ageSeconds: Math.floor(age / 1000), overdueSeconds: Math.floor(overdue / 1000), stale: overdue > 2 * forceAfter, reloads: state.reloads, forced: state.forced, triggered: state.triggered, failures: state.failures };
    },
    stop: () => clearInterval(timer),
  };
}
