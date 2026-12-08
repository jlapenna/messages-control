# How Google Messages for web works inside

What the page's own code does, for choosing where Messages Control hooks into
it. Read from Google's public JavaScript on 2026-12-08 (bundle
`messagesweb.mw.en_US.7XVZUsIF6vQ`: the base module and its 43 lazily loaded
modules, 6.5 MB). Nothing here came from a signed-in session.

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
| Connection ("Tachyon") | A long-lived `ReceiveMessages` stream to `instantmessaging` on Google's servers. The page rebinds when the stream ends, errors, or stays silent past a server-set interval. Tag `TachyonClient`. | **Seen live**: the stream ends or is cancelled (code 1) every 5 to 15 minutes and rebinds within a second. |
| Pull fallback | Next to the stream, the page polls `PullMessages`; it starts when the stream has not delivered in time, and its interval differs for an active and an idle user. Logged as "Starting manual PullMessages polling". | **Seen live** a few seconds after most binds. |
| Session | The phone grants the page a session and can end it. Tag `BaseBugleSessionService`, line `Session status: <status>`. | **Read.** See below. |
| Activity | `WebActivityService` counts the user as active while the window has focus and there was a trusted click, key, touch or wheel event in the last 2 minutes. While active it tells the phone once a minute ("Notifying backend of activity"). After 2 minutes without input it logs "User is inactive". | **Read.** |
| Store | An NgRx store with about 300 named actions (`[Conversations] CONVERSATION_UPDATE`, `[Messages] MESSAGE_UPDATE`, `[App] SET_DISCONNECTED_WITH_REASON`, …). Many also pass through one "PubSub" function that logs the action's type. | **Read.** Not hooked. |
| New build | `WEB_ONLY_APP_UPDATE_SERVICE` logs "New version detected", then shows a "Refresh" toast. | **Read.** |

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
2026-12-06 (issue #205), when no reload ran. This is **read, not seen**: the
alert has not yet been observed on the live watcher, and how long the phone
waits is set on the phone.

What the watcher does with it (`src/page-client.js`):

- Reloads when the session ends for lack of activity or by timeout.
- Does not reload a session another browser took: that would take it back
  from whoever is using it.
- Reloads when the page logs a new build, unless the page has closed its
  connection itself: a second tab taking the tab lock disconnects the page
  without a takeover status.
- Does not fake activity. Trusted input would tell the phone a person is at
  the computer, and the page marks an open conversation's messages read once
  it sees user activity ("Waiting for user activity to mark messages as
  read"), which sends read receipts.

## Hooks not taken yet

- **The action stream.** Wrapping the PubSub function would give every action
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
limit. Its browser capture tools need a signed-in session and were not used.
