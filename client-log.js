// Standalone runner only: listens to the Messages page's own client log.
//
// Google's page keeps a log of its connection to Google ("Tachyon"): each
// attempt to listen for messages, each bind, each error and rebind, each
// message received. It also logs the session the phone grants the page (the
// phone ends it when the page shows no user activity, or another browser
// takes over), whether the page counts its user as active, and when Google
// has a new build. That is the only first-hand account of whether texts can
// still reach this page, so the lines about the connection are passed to the
// runner, which reloads the page when the connection stays down.
//
// The logger is found by what it does, not by its name: names in Google's
// bundle change with every build. If it is not found, the runner is told so
// and falls back to its periodic reload.
(() => {
  // Tachyon*: the connection. The others: the session the phone grants the
  // page, each update the phone pushes (its type number only), whether the
  // page counts its user as active, and a new build.
  // "Ignoring msg update" is the tag of one line, the page setting aside a
  // pushed message it cannot show yet; read back from the buffer it splits
  // into "Ignoring" and the rest.
  const TAG = /^(Tachyon|BaseBugleSessionService$|BugleBackendService$|WebActivityService$|WEB_ONLY_APP_UPDATE_SERVICE$|Ignoring( msg update)?$)/;
  const SESSION = new Set(['ACTIVE', 'INACTIVE_LACK_OF_ACTIVITY', 'INACTIVE_TIMEOUT', 'INACTIVE_PREEMPTED', 'INACTIVE_PREEMPTED_RPC', 'DISCONNECTED']);
  const LINE = /^(\S+) ([A-Z]) (\S+) ([\s\S]*)$/;
  const report = (entry) =>
    chrome.runtime.sendMessage({ type: 'clientLog', entry }).catch((err) => console.warn('[messages-control] client log not passed on', err));

  // What a line says about the connection; the text never leaves the page
  // except for the few fields named here (attempt, reason, code).
  function classify(value, tag) {
    const text = String(value);
    let m;
    if (tag === 'BaseBugleSessionService') return (m = /^Session status: (\w+)$/.exec(text)) && SESSION.has(m[1]) ? { event: 'session', status: m[1] } : null;
    if (/^Ignoring/.test(tag)) return /Msg parts are not ready for rendering/.test(text) ? { event: 'msg_ignored' } : null;
    if (tag === 'BugleBackendService') return (m = /^\[RPC\] Received push update\. type: (\d{1,2}) /.exec(text)) ? { event: 'push', kind: Number(m[1]) } : null;
    if (tag === 'WebActivityService') return /^User is inactive/.test(text) ? { event: 'user_inactive' } : /^Notifying backend of activity/.test(text) ? { event: 'activity_notified' } : null;
    if (tag === 'WEB_ONLY_APP_UPDATE_SERVICE') return /^New version detected/.test(text) ? { event: 'new_version' } : null;
    if ((m = /^listenForIncomingMessages attempt (\d+)/.exec(text))) return { event: 'listen', attempt: Number(m[1]) };
    if (/^ReceiveMessages request id/.test(text)) return { event: 'bound' };
    if (/^Received message/.test(text)) return { event: 'received' };
    if ((m = /^Tachyon rebind reason: ([^,]*)/.exec(text))) return { event: 'rebind', reason: m[1].slice(0, 40) };
    if (/^Tachyon bind ended/.test(text)) return { event: 'ended' };
    if ((m = /^Tachyon bind error occurred: (\d+)/.exec(text))) return { event: 'error', code: Number(m[1]) };
    if (/^Starting manual PullMessages polling/.test(text)) return { event: 'polling' };
    if (/^Cancelling listen/.test(text)) return { event: 'cancelled' };
    if (/^disconnect$/.test(text)) return { event: 'disconnect' };
    if (/^Provided auth token is expired/.test(text)) return { event: 'auth_expired' };
    return null;
  }

  // The logger class: the one whose log() stamps each line with the time.
  function findLogger() {
    for (const ns of [globalThis.default_mw, globalThis._]) {
      if (!ns || typeof ns !== 'object') continue;
      for (const key of Object.keys(ns)) {
        try {
          const v = ns[key];
          if (typeof v === 'function' && typeof v.prototype?.log === 'function' && Function.prototype.toString.call(v.prototype.log).includes('toISOString')) return v;
        } catch {
          // A getter that throws is not the logger.
        }
      }
    }
    return null;
  }

  // What the page logged before this script arrived (the connection is made
  // while the page loads): the logger keeps its recent lines. Read at the
  // page's next line, whatever it is about, which is when the logger itself
  // is first in hand.
  function replay(logger) {
    const buffer = Object.values(logger).find((v) => Array.isArray(v) && v.length && v.every((line) => typeof line === 'string'));
    for (const line of buffer ?? []) {
      const m = LINE.exec(line);
      if (!m || !TAG.test(m[3])) continue;
      const entry = classify(m[4], m[3]);
      const time = Date.parse(m[1]);
      if (entry && Number.isFinite(time)) report({ ...entry, time, replayed: true });
    }
  }

  function tap(cls) {
    const original = cls.prototype.log;
    let replayed = false;
    cls.prototype.log = function (severity, tag, value) {
      try {
        if (!replayed) {
          replayed = true;
          replay(this);
        }
        if (TAG.test(String(tag))) {
          const entry = classify(value, String(tag));
          if (entry) report({ ...entry, time: Date.now() });
        }
      } catch {
        // The page's own logging must not break because ours did.
      }
      return original.call(this, severity, tag, value);
    };
  }

  // The bundle may still be loading: look for a minute, then say it is not there.
  let tries = 0;
  const look = () => {
    const cls = findLogger();
    if (cls) {
      tap(cls);
      report({ event: 'tapped', time: Date.now() });
    } else if (++tries < 60) setTimeout(look, 1000);
    else report({ event: 'untapped', time: Date.now() });
  };
  look();
})();
