# Usage guide

[Getting started](../README.md) · [Contributing](../CONTRIBUTING.md)

## Commands

| Command | What it does |
| --- | --- |
| `run` | Watch and act on new threads (the default). |
| `pair --headed` | Pair the browser with your phone through a sign-in window. |
| `scan` | one scan now; `--include-seen` treats the top 20 threads as new |
| `sweep` | "Process all messages": label the whole list, archive old codes and notices (full mode), act on spam and marketing unless dry run |
| `act-on-spam` | block/trash threads already labelled spam (`--live`) |
| `check-pictures` | open every pending picture thread and classify it |
| `diagnose` | what the page driver can see (thread count, menu found) |
| `log [--limit N]`, `clear-log` | the activity log |
| `messages [--since 24h] [--thread ID] [--limit N] [--json]` | new messages the watcher saw arrive, every sender (see [Message events](#message-events-and-queries)) |
| `status` | config, pairing, last scan, actions in the last 24 h, service state |
| `init`, `test-classifier` | write the config; send sample texts to the LLM |
| `version` | print the package version and, from a git checkout, the short commit |
| `install-service [--enable]`, `uninstall-service` | Install or remove the systemd user service. |
| `review` | List threads held for manual review. |
| `act ID ACTION` | Apply block, trash, archive or keep to a selected thread. |
| `undo EVENT` | Reverse a block or archive by its event number. |
| `send ID TEXT --live`, `send --to NUMBER TEXT --live` | Send a text to a thread, or to a phone number (its conversation or a new one). With the watcher running, this goes through its API. |
| `digest [--send]` | Display a digest, or send it to notification destinations. |
| `policy show`, `policy test` | Display rules or evaluate them against cached verdicts. |

Options: `--headed`, `--live`, `--mode spam|full`, `--state-dir DIR`;
`init --endpoint URL --model NAME --api-key KEY` writes those without asking.

## Settings

`~/.config/messages-control/config.json` (written by `init`, owner-only)
overrides the defaults in [`settings.js`](../settings.js):

Use `MESSAGES_CONTROL_CONFIG` to choose a different configuration file and
`MESSAGES_CONTROL_STATE` or `--state-dir DIR` to choose a state directory.
The default locations also respect `XDG_CONFIG_HOME` and `XDG_STATE_HOME`.

| Key | Default | Purpose |
| --- | --- | --- |
| `endpoint` | OpenAI chat completions | any OpenAI-compatible URL (LiteLLM, OpenRouter, Ollama…) |
| `model` | `gpt-4o-mini` | needs JSON output; pictures need a vision model |
| `apiKey` | | or `MESSAGES_CONTROL_API_KEY` in the environment |
| `mode` | `spam` | `spam` or `full` |
| `enabled` | `true` | watch for new threads. `false`: the watcher's scans and a plain `scan` do nothing ("Watching is off."; `scan` still exits 0). `scan --include-seen` and `check-pictures` still classify, but a block, trash or archive they would make is skipped as "watching turned off" (in `scan --include-seen` that also ends the queue). `sweep`, `act-on-spam` and manual `act`/`undo` still act |
| `dryRun` | `true` | `--live` sets it false for that run; holds blocks and trashing only, not `full` mode's archiving |
| `spamAction` | `block` | `block` (block & report) or `trash` |
| `threshold` | `0.8` | spam probability needed to act |
| `topN` | `20` | only threads this close to the top of the list count as newly arrived |
| `skipNamedContacts` | `true` | skip automatic classification when the displayed name has no digits or `@`; not an address-book lookup |
| `reloadMinutes` | `180` | standalone only: the backstop reload of the Messages page, for missed pushes and a revoked pairing that the connection watch did not catch; see page freshness under [the local API](#api-dashboard-and-monitoring) |
| `openPictureThreads` | `true` | open picture threads so the model sees them (marks them read) |
| `archiveOldNotices` | `true` | let the `archive_after` rules run; `spam` mode forces it off |
| `labelExisting` | `true` | label threads already in the list, not only new ones; `spam` mode forces it off |
| `unsubscribeMarketing` | `false` | reply `unsubscribeText` to a marketing sender before trashing its thread |
| `unsubscribeText` | `STOP` | the reply `unsubscribeMarketing` sends |
| `api` | `{ "bind": "127.0.0.1", "port": 7373, "token": "", "hosts": [] }` | standalone: the local API and dashboard, plus optional `pairingOrigin`; see [the local API](#api-dashboard-and-monitoring) |
| `notify` | | notification channels (`telegram`, `slack`, `command`) and event filter; see [Notifications and the daily digest](#notifications-and-the-daily-digest) |
| `digest` | `{ "time": "", "timeZone": "" }` | standalone: optional in-process daily digest schedule (`time`: `"HH:MM"`, `timeZone`: optional IANA zone); empty `time` disables scheduled digests |
| `messageRetentionDays` | `30` | standalone: days new-message previews are kept for `/api/messages`; `0` records none |
| `prompt` | see `settings.js` | the classifier instructions; a custom prompt must still ask for [the classifier answer](#classifier-answer) |

## Policies

### Classifier answer

The model must reply with one JSON object, as the default `prompt` asks:

```json
{"spam_probability": 0.1, "marketing": false, "otp": false, "notification": true, "transactional": false, "extract": {}, "reason": "short"}
```

[`src/classifier.js`](../src/classifier.js) parses it and the page turns it
into one label, the first that applies:

| Label | When |
| --- | --- |
| `spam` | `spam_probability` ≥ 0.5 (the other flags are then ignored) |
| `marketing` | `marketing: true` |
| `otp` | `otp: true` from the model |
| `notice` | `notification: true` |
| `transactional` | `transactional: true` |
| `otp` | no flag, but the text looks like a one-time code (a regex backstop; `byModel` is false) |
| `ok` | none of the above |

`extract` keeps only `summary`, `date`, `amount` and `code` (for the digest);
`reason` is shown in the log. A custom prompt that still answers
`{"spam": true|false, "confidence": 0-1}` is read as a spam probability.

### Rules

What happens to a thread is decided by rules in [`policy.js`](../policy.js), tried in
order; the first whose `match` fits the verdict wins. The defaults are:

| Rule | Match | Action | Modes |
| --- | --- | --- | --- |
| `spam-block` | label spam, score ≥ `threshold` | `spamAction` (block & report, or trash) | spam, full |
| `spam-review` | label spam, score ≥ 0.5 and below `threshold` | hold for review | full |
| `marketing-delete` | label marketing | trash | spam, full |
| `otp-archive` | label otp, flagged by the model | archive after 6 h | full |
| `notice-archive` | label notice | archive after 24 h | full |
| `transactional-keep` | label transactional | keep | spam, full |

In full mode the `spam-review` rule holds spam-ish threads under the
threshold (score ≥ 0.5) for a person: `messages-control review` lists them
and `messages-control act <id> block|trash|archive|keep [--live]` decides
one (`keep` is remembered, so no rule fires on it again).

`messages-control undo <event>` reverses a block (Spam & blocked →
Unblock / Not spam) or an archive (Archived → Unarchive) by its number in
`log`; the thread is then remembered as kept. A trashed thread cannot be
undone: Messages for web has no trash view.

`messages-control policy show` prints the rules in force;
`messages-control policy test` replays every cached verdict through them
and tallies what each rule would do, touching nothing. A `"policies"` list
in the config replaces the defaults. For example, this configuration trashes
only high-confidence spam and keeps marketing:

```json
{
"policies": [
  { "name": "spam-trash", "match": { "label": ["spam"], "minScore": 0.9 }, "action": "trash" },
  { "name": "marketing-keep", "match": { "label": ["marketing"] }, "action": "keep" }
]
}
```

Fields: `match.label` (list), `match.minScore` (number or `"threshold"`),
`match.byModel`, `action` (`block_report`, `trash`, `archive_after` with
`hours`, `keep`, `hold` (list it for `messages-control review`), or
`spamAction`), `modes`, `enabled`. Threads skipped by the
name heuristic do not reach the automatic rules. Explicit manual actions
still operate on the thread you select.

## Notifications and the daily digest

Choose Telegram, Slack, a shell command, or any mix. Add a `notify` section to your config:

```json
{
  "notify": {
    "telegram": {
      "token": "YOUR_BOT_TOKEN",
      "chatId": "YOUR_CHAT_ID"
    },
    "slack": {
      "token": "xoxb-YOUR-BOT-TOKEN",
      "channel": "C0123456789"
    },
    "command": "printf \"%s\\n\" \"$MC_MESSAGE\" | mail -s \"$MC_EVENT\" me@example.com",
    "events": [
      "pairing-approval",
      "digest"
    ]
  }
}
```

Telegram gets plain text (the pairing emoji as a photo). Slack gets the text
through `chat.postMessage` (no photo), so the bot must be a member of the
channel. `command` runs
with `MC_EVENT`, `MC_MESSAGE` and `MC_PHOTO` set. Events: `action` (every
block, delete or archive), `pairing-approval` (the emoji to tap on the phone)
and `digest`; `events` omitted means all of them. Faults are not
notifications: a lost pairing, a failing classifier or a crashed browser shows
in `/healthz`, `/metrics` (`messages_control_paired`,
`messages_control_llm_failures_total`) and the exit code, for your monitoring
to alert on.

`messages-control digest [--since 7d] [--send]` summarises the events
table: counts, each action with the model's reason, what dry run held,
errors (manual CLI runs do not alter scheduled digest metrics). `POST /api/digest {"since": "24h"}` sends the same digest now through the
running watcher (`since` defaults to `24h`) and answers `{ok, delivered,
total}`: 409 when no channel takes the digest, 502 when a channel failed. Like
the CLI, it leaves the scheduled digest metrics alone. To send a
daily digest automatically from the watcher, set `"digest": { "time": "08:00" }`
(with optional `"timeZone"`, e.g. `"America/Los_Angeles"`) in `config.json`, or
pass `--digest 08:00` to `install-service`.

## API, dashboard and monitoring

While `run` is active it serves `http://127.0.0.1:7373/` (`api.bind`,
`api.port` in the config; port 0 turns it off). To put the dashboard behind
a reverse proxy, list the names requests will carry —
`"api": { "hosts": ["messages.lan.example"] }` — other `Host` headers are
refused; `/api/*` keeps its token. Keep the loopback bind when the proxy runs
on the same host's network. `/healthz` and `/metrics` skip the token only for a
caller that connects from loopback *and* names a loopback `Host` (a local
scrape or health check). Everything else needs it, including a same-host
proxy forwarding a public `api.hosts` name, because the proxy's traffic is
loopback too and a header alone is not evidence of who is asking. Bind beyond loopback (`"bind": "0.0.0.0"`) only
when the proxy cannot reach loopback, such as a separate host or a bridged
container, and firewall the port to that proxy.

- `/healthz` — 200 when the watcher is ready or a responsive browser is
  recovering a lost pairing (`pairing: true`). Other failures return 503.
  Check `/api/status` or `messages_control_healthy` for functional readiness.
  While waiting, POST requests and live thread reads return 503. No token
  from a loopback connection that names a loopback `Host`; the token otherwise.
  Its JSON names the running source revision as `commit` (`null` when
  unknown), so a deployment can require the build it just started.
- `/metrics` — Prometheus text, same token rule as `/healthz`: `messages_control_up`, `messages_control_build_info{commit=…}`, `messages_control_healthy`,
  `messages_control_paired`, `messages_control_dry_run`,
  `messages_control_last_scan_timestamp_seconds`,
  `messages_control_page_loaded_timestamp_seconds` (when the Messages page was
  last loaded; `0` before watching starts),
  `messages_control_page_reloads_total{kind=…}` (`done`, of which `forced`
  past a busy page and `triggered` by a connection that stayed down, and
  `failed`),
  `messages_control_messages_found_total{by=…}` (`push`, `reload`, `start`),
  `messages_control_page_client_tapped` and
  `messages_control_page_client_connected` (both absent until the page
  reports), `messages_control_page_client_down_seconds`,
  `messages_control_page_client_events_total{event=…}`,
  `messages_control_digest_scheduled` (`1` when `digest.time` is configured on
  this watcher),
  `messages_control_digest_scheduled_since_timestamp_seconds`,
  `messages_control_digest_last_run_timestamp_seconds`,
  `messages_control_digest_last_success_timestamp_seconds`,
  `messages_control_digest_last_ok`,
  `messages_control_events_total{outcome=…}`,
  `messages_control_verdicts{label=…}`, `messages_control_llm_calls_total`,
  `messages_control_llm_failures_total`, `messages_control_llm_seconds_total`,
  `messages_control_lcars_events_total{kind=…,outcome=…}` and
  `messages_control_lcars_events_queue_depth` ([Events for LCARS](#events-for-lcars)),
  `process_start_time_seconds`.
- `/` — the dashboard: health, the last 24 hours, the review queue with
  keep/archive/block/trash buttons (a thread leaves the queue once acted on,
  and returns only if a newer message is held), recent activity with "View message", the
  rules in force, a "Scan now" button. View message shows the sender, action,
  reason and saved preview before offering "Undo block" or "Unarchive".
  Previews contain up to 500 characters from the conversation list, not the
  full conversation or attachments. Viewing them does not open the Google
  Messages conversation or change its read status. If an older event has no
  saved preview, review and undo it in Google Messages instead.
- `/api/openapi.json` — the route document: an OpenAPI 3.1 file
  (`src/openapi.json`) listing every route under `/api/` with its parameters
  and answers. Each operation carries `x-side-effect`, the highest class the
  call can reach: `read` (durable state unchanged apart from the service's
  caches of the account), `write` (only the service's own stored state),
  `act` (acts toward a person or the Google Messages account: sending,
  opening a conversation, which marks it read, blocking, deleting,
  archiving, undoing, scanning, reloading the page, which scans again,
  posting the digest) or `physical` (nothing
  here). The class is documentation; no call is refused by class.
  `test/openapi.test.js` holds the file to the router's route table, so a
  new route needs its entry in both.
- `/api/status`, `/api/events?since&limit`, `/api/events/:id`, `/api/review`, `/api/policies`,
  `/api/verdicts`; `POST /api/act {id, action}`, `POST /api/undo {event}`,
  `POST /api/scan {includeSeen, checkPictures, trashSpam, processAll}`,
  `POST /api/digest {since}`, `POST /api/refresh` —
  all behind `Authorization: Bearer <api.token>`. The token is generated on
  the first run and written to the config; the dashboard asks for it once.
- `/api/status` answers 200 whenever the process can answer and carries the
  status contract shared by the owner's services beside its own fields:
  `service` (`messages-control`), `commit` (the same value as `/healthz`),
  `state`, `ok`, `reason`, `checked_at`, `dependencies` and `work`. `state` is
  `reauth_required` when the page shows the pairing screen or the watcher is
  recovering the pairing (a page still loading is unknown, so `degraded`);
  else `degraded` when a dependency is not ok, the last scan or scheduled
  digest failed, or no scheduled digest has succeeded for two days (counted
  from when it was scheduled until the first success); else `ok`. `ok` is exactly
  `state == "ok"`, and `reason` is one sentence naming the first problem or
  `null`. `dependencies` lists `browser`, `pairing`, `page` (the watcher
  loaded on a list that is reloaded on time) and `model` (not ok while the
  classifier endpoint is failing), each `{name, ok, reason}`, and
  `lcars-events` only while the [LCARS event publisher](#events-for-lcars) is
  configured. `work` lists
  `scan` and, when `digest.time` is set, `digest`, each `{scope, outcome,
  last_success, expected_interval_seconds}` with RFC 3339 UTC times. Only a
  scan that ran to its end is a `scan` success; `lastScan` is also written
  while one is under way. `/healthz` and `/api/status` also carry `unpaired`,
  true when the page shows the pairing screen. This `ok`
  is stricter than `messages_control_healthy` and the `ok` in `/healthz`,
  which do not count the model or the digest. Building the answer reads only
  the local browser and the state the process holds; nothing is sent to
  Google or the model.
- Page freshness. Google pushes new texts to the open page over a
  connection the page keeps to Google, and that connection can fail with
  nothing in the conversation list to show it. The watcher reads the page's
  own client log (connection events only: attempts, binds, errors, rebinds
  and a count of messages received; never their text) and reloads the page
  when the connection has been down for 3 minutes, when the phone ends the
  page's session (it does for a page with no user activity), or when Google
  has a new build, at most once every 10 minutes. A session another browser
  took over (Messages for web opened elsewhere and "Use here" chosen) is
  left to it for 30 minutes (the periodic reload waits too) and then taken
  back by a reload: the page cannot
  tell when the other browser is done, and no text reaches it meanwhile. The
  other browser then shows "Use here" again. [How the page works inside](messages-web-internals.md)
  has the details. As a backstop it also reloads a page older than `reloadMinutes`
  (180). A reload waits for a running scan, read or send and is retried
  every few seconds; a page still busy 10 minutes past due is reloaded
  anyway, and a pairing recovery is never interrupted.
  `/api/status` and `/healthz` report `page: {loadedAt, ageSeconds,
  overdueSeconds, stale, reloads, forced, triggered, failures, client,
  found}`,
  where `client` is `{tapped, connected, last, lastAt, receivedAt,
  downSeconds, paused, session, sessionEnded, taken, pushAt, events}`.
  `session` is the page's last session status and `sessionEnded` the reason
  the phone ended it, if it did; `taken` means another browser or tab has
  it. `connected` is true only with a working connection and an active
  session, and null until a connection line has been seen: the page keeps a second connection for RCS that stays up after
  the session is gone. `pushAt` is when the phone last pushed an update,
  and `events` counts those as `push_conversations`, `push_messages`,
  `push_typing`, `push_settings`, `push_alert`, `push_ack` or
  `push_<type number>`. `msg_ignored` counts pushed messages the page set
  aside because their parts were not ready to show; one that no later
  message update follows within 5 minutes reloads the page. `paused` means the page closed the
  connection itself.
  `page.found` counts recorded texts by how they were found: `push` (the
  open page showed them), `reload` (only a page reload showed them, so
  Google's push never reached the page) and `start` (already there when the
  watcher started). Each `reload` one is logged as "Text found only by
  reloading", with the page's age and what its connection looked like
  before the reload; a text that arrives during a reload, or before the
  reloaded list has shown nothing new for 10 seconds, counts too. `tapped: false` means Google changed the page and
  the log was not found: only the backstop reloads then. A text can still be
  missing while the connection looks up, so `POST /api/refresh` reloads now
  (after the page goes idle) and answers `{ok, page}` once what the reloaded
  list shows is recorded; use it before trusting "nothing new". It takes a
  few seconds (over a minute on an empty inbox), and answers 409 if the page
  stays busy for a minute, the reload fails or the list is not recorded
  within 150 seconds, a failed database write included. A `stale` page
  (reloads failing for 20 minutes past due) makes the watcher unhealthy.
- Debugging the page. A file `debug-port` in the state folder holding a port
  number (1024 to 65535) makes the watcher start its browser with Chromium's
  DevTools protocol on that port, on the loopback address only, and log a
  warning once it is open. A debugger in the watcher's network namespace
  can then inspect the live page next to the watcher: on the same host for
  a native run or a container on the host network, inside the container
  for one on a bridge network. Only `run` opens it, never `pair` or a
  one-off command, and a port the API uses or something else holds leaves
  it closed with a warning. Anything that reaches the port controls the
  signed-in Google session, so create the file only for a debugging session,
  then remove it and restart the watcher. Without the file nothing is opened.
- `/api/messages`, `/api/messages/stream`, `/api/threads`,
  `/api/threads/:id/messages`, `POST /api/send` — message events, queries
  and sending, below.

### Message events and queries

The watcher records every new message that reaches the top of the
conversation list, from any sender (saved contacts too), RCS and SMS/MMS
alike, because it reads Messages for web rather than the carrier. A new
message is a changed preview: two identical texts in a row count once, and
the first look at an inbox is the baseline, not events. Only a thread's latest
preview is visible, so several texts that reach one thread within half a
second, or while the watcher is down, are recorded as the last of them; read
the conversation for the rest. All text supplied by the conversation list
is kept for `messageRetentionDays`, without a character cutoff. Previously
stored text cut off at 500 characters cannot be recovered from the event log;
use the conversation read below for full message bodies. Messages that arrive while the
watcher is down are recorded when it comes back.

- `GET /api/messages?after&since&thread&direction&q&limit` — recorded
  messages: `{id, time, threadId, name, direction: "in"|"out", text, unread,
  listTime, msgTime}`. Newest first; with `after=ID`, the ones after that id
  oldest first, for following along. `text` contains the entire recorded text,
  including in the stream and replay. `q` matches the text or the name.
  `direction` comes from the preview's "You:" prefix, so an incoming text
  that itself starts with "You:" is recorded as outgoing; the conversation
  read below has the page's own marker.
- `GET /api/messages/stream?after&thread&direction` — the same as
  server-sent events (`event: message`, `id:` the row id). Reconnecting with
  `Last-Event-ID` or `after` replays what was missed. For example:
  `curl -N -H "Authorization: Bearer $TOKEN" http://127.0.0.1:7373/api/messages/stream`.
- `GET /api/threads?q&limit` — the conversation list as the page shows it:
  `{id, name, snippet, timestamp, msgTime, unread}`.
- `GET /api/threads/:id/messages?limit` — opens one conversation and returns
  `{id, name, channel: "rcs"|"sms"|null, messages: [{direction, sender, text,
  images, time, status, encrypted}]}`, oldest first, read from the page's
  message bubbles and labels, with no character cutoff. Only currently loaded
  messages are returned. Opening marks the conversation read and sends an RCS read
  receipt if those are on. 404 if the thread is not in the loaded list, 409
  while a scan holds the page.
- `POST /api/send {thread, text}` or `{to, text}` — sends one text (a single
  line, up to 2000 characters) now, from the phone, to a thread id (or unique prefix) or a phone number. A number
  goes to the listed conversation whose name is that number, else through
  "Start chat", which opens the existing conversation with a saved contact
  who has it, or a new one. Answers `{ok, sent: {id, name, started, text},
  row}` when the open conversation shows an additional outgoing message
  with the exact text, a fresh “Sent on” timestamp and no pending, failed
  or unknown status. Recipient delivery remains unverified.
  An unconfirmed attempt returns 409 without a sent activity entry or an
  automatic retry. The watcher separately records changed previews. Dry run
  does not apply: the request is the authorization, so keep the token
  private. 400 for a bad request, 404 for an unknown thread, 409 otherwise
  (busy page, or the message did not show as sent; check the conversation
  before retrying, since it may still have gone out). A new number's
  conversation is listed as soon as it is opened, so a send that fails after
  that leaves it empty in the list. A conversation's "Texting with …"
  banner, which the list also shows while an MMS downloads, is not recorded
  as a message; a text that reads exactly like it is not recorded either. Sends and
  conversation reads that arrive together take turns on the page, in order.

Prometheus scrape config:

```yaml
- job_name: messages-control
  static_configs:
    - targets: ['127.0.0.1:7373']
```

Alert on `messages_control_healthy == 0` (or the target going down) and on
`increase(messages_control_llm_failures_total[1h]) > 5`.

### Events for LCARS

The watcher (`run`) can publish what it already notices to an
[Agent LCARS](https://github.com/jlapenna/agent-lcars) hook source, so an
agent runs `lcars watch hook:messages` instead of polling this API. It is
configured by the environment only and is off, with no network call, unless
both are set:

- `LCARS_HOOK_URL`: the whole endpoint, source name included
  (`https://<console>/api/hooks/messages`). Only an `https` URL without
  credentials is accepted.
- `LCARS_HOOK_SECRET`: the source's signing key. It is never logged.

| Kind | Sent when | Id |
| --- | --- | --- |
| `text-received` | New incoming texts were recorded. All found within 3 seconds are one event. Needs `messageRetentionDays` above 0. | `text-received.<highest message row id>` |
| `review-queued` | A scan logged threads as held for review; all within 3 seconds are one event. | `review-queued.<highest event row id>` |
| `pairing-lost` | The page shows the pairing screen. Once per loss, also across restarts. | `pairing-lost.<loss count>` |
| `pairing-restored` | The pairing is back after a loss. | `pairing-restored.<loss count>` |
| `scan-failed` | A scan failed and the one before it had not. | `scan-failed.<when it ended, ms>` |

An event is `{id, kind, occurredAt}` and nothing else. It leaves the LAN, so
it has no sender, number, thread id or text, and no `object`: the numbers in
an id are this install's own row ids, a counter and a clock. Whoever gets
the notice reads the details from `/api/messages` (`after=<id>` with the row
id before the one in the event id), `/api/review` and `/api/status`.

Publishing never waits on LCARS: events queue in memory (200 at most, the
oldest dropped first) and a background task sends them with a 5-second
timeout, signed with `LCARS-Signature: t=<ms>,s=<HMAC-SHA256 of "<t>.<body>">`.
A 200 is done (`delivered`, or `duplicate` when LCARS had the id). A 408,
429, 5xx or network error is tried again with the same id, backing off up to
5 minutes, for an hour, then `dropped`. Any other answer is `rejected` and
not sent again. Events still queued when the watcher stops are lost; the
service stays the record of what happened.
`messages_control_lcars_events_total{kind,outcome}` counts `delivered`,
`duplicate`, `rejected`, `dropped` and `retrying` (one per failed try), and
`messages_control_lcars_events_queue_depth` the events waiting. While the
publisher is configured, `/api/status` lists a `lcars-events` dependency that
is not ok when deliveries have been failing for over 15 minutes or LCARS
last answered 400 or 401.

## Running as a service

```sh
messages-control install-service --enable
journalctl --user -fu messages-control
loginctl enable-linger        # optional: keep running while logged out
```

The service uses your configured mode and dry-run setting. Add `--live` when
installing it to enable automatic blocking and deletion. Add `--digest 08:00`
to set `digest.time` in `config.json` so the watcher sends a daily digest
in-process (and remove any legacy digest timer units); configure a notification
destination first.

If pairing is lost, the watcher tries to restore it using the saved Google
session. `pairing: true` includes sign-in and retry delays. Check
`pairingStage` in `/healthz` or `/api/status` before looking for a phone prompt.
Only `phone_approval` means the web page shows a challenge. `welcome`,
`google_sign_in`, `google_login_required`, `google_sign_in_rejected`,
`google_challenge`, and `account_chooser` are earlier steps. The `_popup`
suffix means Google opened a separate window. `loading_challenge` means the
pairing page opened without a usable challenge. During `backoff`, the watcher
log gives the last step and retry delay. Outside recovery the stage is `null`.

For a service with a private browser display, use `run --headed` and set
`api.pairingOrigin` to the display's HTTPS origin, such as
`https://sign-in.example.org`. The display must authenticate its owner separately.
During recovery, **Sign in to Google Messages** opens the existing browser.
You can also bookmark `/login` on the dashboard site. It redirects to the configured
origin without passing API credentials or query parameters. Close the viewer tab
after verification and leave the service browser running.

Without a private display, if the Google session has expired, stop the service,
run `messages-control pair --headed`, then restart the service.
Do not open the same browser profile from two processes at once.

Exit code `2` means pairing needs attention. The service restarts failures
after 30 seconds, except exit code `2`. When the classifier fails five times
in a row the watcher keeps running: it logs the failure once, then tries
the classifier again after a pause that doubles from 1 to 30 minutes
(`llm.retryAt` in `/api/status`). Threads skipped during a pause keep their
tries; each call that reaches the classifier uses one try of its thread.
A new thread from today or yesterday is never given up on: it is tried again
until the classifier answers.
Use `messages-control uninstall-service` to remove the service, clean up any
legacy digest timer units, and clear `digestSchedule` metadata in `state.db`
(`digest.time` in `config.json` is left untouched).

## Storage

`~/.local/state/messages-control/`: `profile/` (the browser, with the
pairing), `state.json` (what the page keeps: seen threads, verdict cache,
the recent log) and `state.db` (SQLite: an append-only `events` table with
every log entry and the rule that produced it, a `messages` table of the new
messages seen, pruned after `messageRetentionDays`, and a `verdicts` table
mirrored from the cache). `log` and `status` read `state.db`; `clear-log`
clears only the page's recent log.

## Docker

Pair locally before starting a container; the pairing command needs a desktop
window. This example uses a dedicated local state directory and copies it into
a new Docker volume:

```sh
messages-control pair --headed --state-dir ./paired-state
docker build -t messages-control .
docker volume create messages-control
docker create --name messages-control -v messages-control:/data --restart unless-stopped messages-control run
docker cp ./paired-state/. messages-control:/data/
docker run --rm -it -v messages-control:/data messages-control init
docker start messages-control
docker logs -f messages-control
```

`init` writes `/data/config.json`; the same volume stores the paired profile
and message state. Leave dry run enabled until you have reviewed the log.
To enable live actions, recreate the container with `run --live`, retaining
the volume. If you use an environment API key, pass `-e MESSAGES_CONTROL_API_KEY`
to each container that needs it.

The dashboard binds to container loopback by default. Publishing a port also
requires `api.bind` to be `0.0.0.0` and the request hostname to be in `api.hosts`.
Use an authenticated reverse proxy for access beyond your machine; keep the
API token requirement. See [API, dashboard and monitoring](#api-dashboard-and-monitoring).
Keep the volume and local `paired-state` directory private.

Images record their source: build with
`--build-arg SOURCE_REVISION=$(git rev-parse HEAD)` and `/healthz` reports that
commit (the image has no `.git`). The image runs as any non-root user with a
read-only root filesystem when `/tmp` is a writable tmpfs, `HOME` points into
it and `/dev/shm` is large enough for Chromium (`--shm-size 1g`).

## Desktop app

The Electron app starts the standalone watcher, displays its dashboard, and
provides a tray menu for pairing, starting, stopping and viewing logs.
Complete the CLI setup first. Stop any existing watcher or service before
starting the desktop app because they share the same browser profile.

```sh
npm ci --prefix desktop
npm start --prefix desktop
```

Node.js and Chromium must be installed as in the CLI quickstart. To choose a
Node executable, set `MESSAGES_CONTROL_NODE`. For packaging instructions, see
[Contributing](../CONTRIBUTING.md#desktop-build).
