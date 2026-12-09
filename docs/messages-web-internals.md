# How Google Messages for web works inside

What the page's own code does, for choosing where Messages Control hooks into
it. Read from Google's public JavaScript on 2026-12-08 (bundle
`messagesweb.mw.en_US.7XVZUsIF6vQ`: the base module and its 43 lazily loaded
modules, 6.5 MB), then checked the same day against the paired watcher's own
page through its debug port (`debug-port`, see the usage guide), read-only.

Two rules for anything built on this:

- Minified names (`_.my`, `Kwa`) change with every build. Find things by what
  they do or by the strings they log, as `client-log.js` does, and report when
  they are not found.
- Reading the code shows what the page can do, not what it did. Each claim
  below is marked **seen live** (observed on the paired watcher) or **read**
  (from the code only).

## The pieces

| Piece | What it is | How it shows itself |
| --- | --- | --- |
| Logger | One class keeps the client's recent log lines (about 300 KB) and every service writes to it: `<ISO time> <severity> <tag> <text>`. Console output is off unless a server flag turns it on. | **Seen live.** `client-log.js` wraps its `log()`. |
| Connection ("Tachyon") | A long-lived `ReceiveMessages` stream to `instantmessaging` on Google's servers. The page keeps two, one to the phone and one for RCS (`JibeRcsBackendService`), and both log the same `TachyonClient` lines: connection lines alone do not say the phone's one is up. The page rebinds when the stream ends, errors, or stays silent past a server-set interval. Tag `TachyonClient`. | **Seen live**: the stream ends or is cancelled (code 1) every 5 to 15 minutes and rebinds within a second. |
| Pull fallback | Next to the stream, the page polls `PullMessages`; it starts when the stream has not delivered in time, and its interval differs for an active and an idle user. Logged as "Starting manual PullMessages polling" and "Stopping …". | **Seen live**: starts 3 s after a bind without data, polls every 3 s for an active user and every 60 s for an idle one (server-set), and stopped 7 s later once the stream delivered. |
| Session | The phone grants the page a session and can end it. Tag `BaseBugleSessionService`, line `Session status: <status>`. | **Seen live**: `UNKNOWN`, then `ACTIVE` at load. The ended statuses are **read**. See below. |
| Activity | `WebActivityService` counts the user as active while the window has focus and there was a trusted click, key, touch or wheel event in the last 2 minutes. While active it tells the phone once a minute ("Notifying backend of activity"). After 2 minutes without input it logs "User is inactive". | **Seen live**: one "Notifying backend of activity" a minute after load, "User is inactive" a minute later, then nothing. |
| Store | An NgRx store with about 300 named actions (`[Conversations] CONVERSATION_UPDATE`, `[Messages] MESSAGE_UPDATE`, `[App] SET_DISCONNECTED_WITH_REASON`, …). Every dispatched action is logged under the tag `NGRX` with its type and a few fields (`[UserAlert] USER_ALERT_UPDATE type: 4`). | **Seen live.** Not hooked. |
| Phone updates | Each update the phone pushes is logged by `BugleBackendService` as `[RPC] Received push update. type: <n> timestamp: … sId: … tachyonId: …`; each request to the phone as `[RPC] Make request <id> type: <n>`. Push types: 2 conversations (and their latest message), 3 messages, 4 typing, 5 settings, 6 an alert from the phone (session, battery, data connection), 7 a request to acknowledge; 10 is not yet identified. A pushed message whose parts are not ready is set aside with the line `Ignoring msg update … Msg parts are not ready for rendering` (that line's tag is "Ignoring msg update"), and a push older than the last one seen for the same message or conversation is dropped. Request types: 16 start a session, 31 capabilities, 1 list conversations, 22 report user activity. | **Seen live** (2, 5, 6; 16, 31, 1, 22). Pushes are counted by type. |
| Tab lock | `WebExclusiveTabService` logs "Taking exclusive tab lock": one tab per profile holds the session. | **Seen live.** |
| New build | `WEB_ONLY_APP_UPDATE_SERVICE` logs "New version detected", then shows a "Refresh" toast. | **Seen live** on 2026-12-08; the watcher reloaded on it. |

## Sessions: why an unattended page goes stale

The phone sends the page alerts. Four of them change the session:

| Status | Cause | What the page does |
| --- | --- | --- |
| `ACTIVE` | The phone accepted this browser. | Works. |
| `INACTIVE_LACK_OF_ACTIVITY` | The phone saw no activity from this browser. | Disconnects and stays disconnected. |
| `INACTIVE_TIMEOUT` | The phone's own session timeout (ignored within 30 s of a new session). | Disconnects and stays disconnected. |
| `INACTIVE_PREEMPTED`, `INACTIVE_PREEMPTED_RPC` | Another tab or browser took the session. | Disconnects and asks "Use Google Messages for web here?". |

After any of them the status becomes `DISCONNECTED`. Only a reload starts a
new session.

Messages Control's page has focus but no person, so by the page's own rule its
user is idle and it never tells the phone otherwise. That makes
`INACTIVE_LACK_OF_ACTIVITY` the likely cause of the 15 hours of stale data on
2026-12-06 (issue #205), when no reload ran. The first half is **seen live**:
the watcher's page reported activity once after loading, declared its user
inactive two minutes in, and reported nothing after. The second half is
**read, not seen**: the phone ending the session has not yet been observed,
and how long it waits is set on the phone. The watcher now logs and counts
it (`session_inactive_lack_of_activity`), so the next occurrence is recorded.

What the watcher does with it (`src/page-client.js`):

- Reloads when the session ends for lack of activity or by timeout.
- Leaves a session another browser took to that browser for 30 minutes,
  then reloads to take it back. Seen live on 2026-12-08: a browser took the
  session two minutes after a reload, and the page stayed deaf for 46
  minutes, missing two texts, while its RCS connection kept rebinding and
  the watcher reported it connected. A session that is not `ACTIVE` now
  counts as down whatever the connection lines say.
- Reloads when the page logs a new build, unless the page has closed its
  connection itself: a second tab taking the tab lock disconnects the page
  without a takeover status.
- Does not fake activity. Trusted input would tell the phone a person is at
  the computer, and the page marks an open conversation's messages read once
  it sees user activity ("Waiting for user activity to mark messages as
  read"), which sends read receipts.

## Texts that reached the page late

The first day of the missed-push record (2026-12-08) showed two cases that
the session does not explain. Both were sent by the account holder, not
received:

- Four texts sent at about 18:39 UTC appeared in the page together at 19:04,
  25 minutes later. A scheduled reload at 18:49 did not show them either, so
  the phone had not yet passed them on: no reload would have helped.
- A reaction sent at 19:07 appeared only with the reload at 20:34, 87 minutes
  later, on a page whose connection was up and whose session was `ACTIVE`.

Incoming texts in the same conversation arrived within seconds throughout.
Whether the phone pushed the reaction and the page dropped it, or the phone
never pushed it, is not known: pushes were not yet counted by type. They are
now, and the record of a missed text says when the phone last pushed.

An incoming text on 2026-12-09 showed the same thing: sent at 04:39 UTC,
pushed by the phone within the minute (a conversation, six message and one
typing update were counted at 04:39 to 04:40), never shown in the page's
list, and found only by the reload at 06:15. The list recorder checks at
least every 30 seconds, so the page itself did not show it. One path in the
page's code drops such an update: a message whose parts are not ready is
set aside until a later update for it. That line is now counted
(`msg_ignored`), and the page is reloaded when no message update follows it
within 5 minutes.

## Hooks not taken yet

- **Actions from the log.** The `NGRX` lines already pass through the logger
  the watcher reads; `[UserAlert] USER_ALERT_UPDATE type: <n>` would show
  the phone's battery and data-connection alerts.
- **The action stream.** Wrapping the store's dispatch would give every action
  with its payload: a new message as data, with ids and times, instead of a
  change in the list's text. It would remove the "two identical texts count
  once" and "several texts at once count as the last" limits. It needs a
  paired session to verify the payload shapes, and breaks silently if the
  function is inlined in a later build, so it must run beside the DOM path
  before replacing it.
- **Disconnect reasons.** `[App] SET_DISCONNECTED_WITH_REASON` carries
  `PHONE_NO_CONNECTION`, `BROWSER_OFFLINE` and `SESSION_PREEMPTED`: the phone
  being offline is otherwise invisible to the watcher.
- **Dispatching actions** (archive, block, mark read) instead of clicking.
  Not recommended: it skips the page's own confirmation steps.

## How this was read

The base bundle URL is in the page's HTML. Its last statement lists every
module (`_ModuleManager_initialize`); the lazy ones are fetched from the same
URL with `/exm=mw_b/ed=1/` and `m=<ids>`. Useful searches: the log tags above,
`this.type="[`, `instantmessaging.v1`.

[REA](https://github.com/morluto/rea)'s static JavaScript analysis
(`rea-agents` 7.0.0, `analyze-javascript-application`) parsed all three files
but produced no call, event or route facts: each file exceeded its alias-state
limit. Its passive page inspection (`inspect-web-page`) against the watcher's
debug port returned the page's storage names and DOM structure, and no
network requests in 75 seconds: the receive stream was already open when it
attached, and an idle page makes no other request.

Two things that inspection and a read of the logger's buffer showed that the
code did not:

- The profile holds 177 IndexedDB databases named
  `<hash>_androidmessagescommon.storage.RcsConfig`. What creates one each
  time is not established; if it is each page load, frequent reloads grow
  the profile.
- The page registers a service worker (`/web/` scope, cache `mw-sw-cache`)
  with notifications denied.
