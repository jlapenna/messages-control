// The shared service status contract (repo-tools service-repo skill,
// "Status"): the top-level fields every personal service answers on
// GET /api/status, built only from what this process already holds.
//   state         reauth_required when the page shows the pairing is lost or
//                 the watcher is recovering it (a page still loading is
//                 unknown, so degraded);
//                 else degraded when a dependency is not ok, a work scope
//                 failed or its last success is older than twice its expected
//                 interval; else ok. ok is exactly state === 'ok'.
//   dependencies  browser, pairing, page (the watcher loaded on a list that is
//                 reloaded on time) and model (the classifier endpoint); and
//                 lcars-events while the LCARS event publisher is configured
//                 (src/lcars-events.js), absent when it is not.
//   work          scan (runs when the conversation list changes, so it has no
//                 expected interval; only a scan that ran to its end counts)
//                 and, when digest.time is set, the daily digest. A digest
//                 that has never succeeded is overdue two days after it was
//                 scheduled.
export const SERVICE = 'messages-control';
const DAY_SECONDS = 86400;

// RFC 3339 UTC, to the second; null for a time that is not known.
export const utc = (ms) => (typeof ms === 'number' && ms > 0 ? new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z') : null);

// Only a browser that answers, on a page that shows the pairing screen or
// that the watcher is taking through pairing, says the pairing is lost.
const lostPairing = (h) => !!h.alive && !h.paired && (h.unpaired === true || h.pairing === true);

function dependencies(h, { modelFailing }) {
  const alive = !!h.alive;
  const paired = alive && !!h.paired;
  const pairingReason = !alive ? 'Pairing is unknown while the browser is not answering' : lostPairing(h) ? 'Google Messages is not paired with the phone' : 'Pairing is unknown while the Messages page is loading';
  const stale = !!h.page?.stale;
  // health.ok is paired, watcher loaded and page not stale; with the other
  // two known, it tells whether the watcher is loaded.
  const loaded = !paired || stale || !!h.ok;
  const dep = (name, ok, reason) => ({ name, ok, reason: ok ? null : reason });
  return [
    dep('browser', alive, 'The browser is not answering'),
    dep('pairing', paired, pairingReason),
    dep('page', !stale && loaded, stale ? 'The Messages page has not been reloaded on time' : 'The watcher is not loaded in the Messages page'),
    dep('model', !modelFailing, 'The classifier model endpoint is failing'),
  ];
}

function work({ scanOutcome, lastScanSuccess, digestSchedule, lastDigest, lastDigestSuccess }) {
  const scopes = [{ scope: 'scan', outcome: scanOutcome ? (scanOutcome.ok ? 'success' : 'failed') : null, last_success: utc(lastScanSuccess), expected_interval_seconds: null }];
  if (digestSchedule?.enabled) {
    scopes.push({
      scope: 'digest',
      outcome: lastDigest ? (lastDigest.ok ? 'success' : 'failed') : null,
      last_success: utc(lastDigestSuccess),
      expected_interval_seconds: DAY_SECONDS,
    });
  }
  return scopes;
}

const WORK_NAMES = { scan: 'scan', digest: 'daily digest' };

export function statusContract({ health: h, commit = null, modelFailing = false, scanOutcome = null, lastScanSuccess = null, digestSchedule = null, lastDigest = null, lastDigestSuccess = null, lcarsEvents = null, now = Date.now() }) {
  const deps = [...dependencies(h, { modelFailing }), ...(lcarsEvents ? [lcarsEvents] : [])];
  const scopes = work({ scanOutcome, lastScanSuccess, digestSchedule, lastDigest, lastDigestSuccess });
  // Until the first success, a scope is due from when it was scheduled.
  const since = { digest: utc(digestSchedule?.since) };
  const problems = deps.filter((d) => !d.ok).map((d) => d.reason);
  for (const w of scopes) {
    const name = WORK_NAMES[w.scope];
    if (w.outcome === 'failed') problems.push(`The last ${name} failed`);
    else {
      const from = w.last_success ?? since[w.scope];
      if (from && w.expected_interval_seconds && now - Date.parse(from) > 2 * w.expected_interval_seconds * 1000) {
        problems.push(w.last_success ? `The ${name} has not succeeded since ${from}` : `The ${name} has never succeeded since it was scheduled at ${from}`);
      }
    }
  }
  const reauth = lostPairing(h);
  const state = reauth ? 'reauth_required' : problems.length ? 'degraded' : 'ok';
  return {
    service: SERVICE,
    commit,
    ok: state === 'ok',
    state,
    reason: reauth ? deps[1].reason : problems[0] ?? null,
    checked_at: utc(now),
    dependencies: deps,
    work: scopes,
  };
}
