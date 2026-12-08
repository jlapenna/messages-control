// The shared service status contract (repo-tools service-repo skill,
// "Status"): the top-level fields every personal service answers on
// GET /api/status, built only from what this process already holds.
//   state         reauth_required when the Google Messages pairing is lost;
//                 else degraded when a dependency is not ok, a work scope
//                 failed or its last success is older than twice its expected
//                 interval; else ok. ok is exactly state === 'ok'.
//   dependencies  browser, pairing, page (the watcher loaded on a list that is
//                 reloaded on time) and model (the classifier endpoint).
//   work          scan (runs when the conversation list changes, so it has no
//                 expected interval) and, when digest.time is set, the daily
//                 digest.
export const SERVICE = 'messages-control';
const DAY_SECONDS = 86400;

// RFC 3339 UTC, to the second; null for a time that is not known.
export const utc = (ms) => (typeof ms === 'number' && ms > 0 ? new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z') : null);

function dependencies(h, { modelFailing }) {
  const alive = !!h.alive;
  const paired = alive && !!h.paired;
  const stale = !!h.page?.stale;
  // health.ok is paired, watcher loaded and page not stale; with the other
  // two known, it tells whether the watcher is loaded.
  const loaded = !paired || stale || !!h.ok;
  const dep = (name, ok, reason) => ({ name, ok, reason: ok ? null : reason });
  return [
    dep('browser', alive, 'The browser is not answering'),
    dep('pairing', paired, alive ? 'Google Messages is not paired with the phone' : 'Pairing is unknown while the browser is not answering'),
    dep('page', !stale && loaded, stale ? 'The Messages page has not been reloaded on time' : 'The watcher is not loaded in the Messages page'),
    dep('model', !modelFailing, 'The classifier model endpoint is failing'),
  ];
}

function work({ lastScan, digestScheduled, lastDigest, lastDigestSuccess }) {
  const scopes = [{ scope: 'scan', outcome: lastScan?.time ? 'success' : null, last_success: utc(lastScan?.time), expected_interval_seconds: null }];
  if (digestScheduled) {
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

export function statusContract({ health: h, commit = null, modelFailing = false, lastScan = null, digestScheduled = false, lastDigest = null, lastDigestSuccess = null, now = Date.now() }) {
  const deps = dependencies(h, { modelFailing });
  const scopes = work({ lastScan, digestScheduled, lastDigest, lastDigestSuccess });
  const problems = deps.filter((d) => !d.ok).map((d) => d.reason);
  for (const w of scopes) {
    const name = WORK_NAMES[w.scope];
    if (w.outcome === 'failed') problems.push(`The last ${name} failed`);
    else if (w.last_success && w.expected_interval_seconds && now - Date.parse(w.last_success) > 2 * w.expected_interval_seconds * 1000) {
      problems.push(`The ${name} has not succeeded since ${w.last_success}`);
    }
  }
  // Only a browser that answers can say the pairing is lost.
  const reauth = !!h.alive && !h.paired;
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
