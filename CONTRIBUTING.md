# Contributing

## Development setup

Use Node.js 26. Read [AGENTS.md](AGENTS.md) and the
[development skill](.agents/skills/messages-control-dev/SKILL.md) for repository
workflow and account authority. Create a feature worktree from current
`origin/main`, then run:

```sh
./tools/setup-worktree.sh
```

Setup installs dependencies and the worktree guard required by commit and
push hooks. Submit a PR describing the behavior, relevant validation and limits.
Use synthetic examples in issues, fixtures and screenshots. Report security
vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## LCARS code review

A pull request merges only with one approving review of its current head;
GitHub dismisses an approval when the head moves. Agent LCARS reviews every
pull request as an ordinary reviewer, so its approval normally satisfies the
rule and its change request blocks the merge. Comment `/review` to ask for a
fresh review. Verified Renovate updates are approved without a review run.

## Tests

```sh
npm test
npx playwright install chromium
npm run test:integration
xvfb-run -a node --test test/integration/remote-display.mjs
npm ci --prefix desktop --ignore-scripts
npm run test:desktop
```

Unit tests cover policy rules, classifier parsing and failure handling,
storage, events, notifications, digests and the local API. Integration tests
run the real CLI and page driver in headless Chromium against a synthetic
Messages page: scan, block, STOP + trash, undo, keep and status, and, with the
`run` watcher, message events (query, stream, restart catch-up), reading a
conversation back with its channel, and sending to a thread or a phone
number from the API and the CLI. They also
exercise the rendered extension settings with a simulated permission prompt.
The desktop test exercises the downloader's proxy bootstrap and artifact
validation against a local HTTP fixture. All three suites run in CI's
required `test` check.

These fixtures do not prove compatibility with Google's current UI. Selector
changes need corresponding mock updates and, when explicitly authorized,
verification against a real account. Live scans can mark messages read or
archive them even in dry run; source work does not authorize account actions.

Check changed JavaScript with `node --check`, parse changed manifests as JSON,
and verify relative documentation links. To run the mock page manually:

```sh
node test/integration/mock/server.mjs 7474
```

Point the CLI at it with
`MESSAGES_CONTROL_MESSAGES_URL=http://127.0.0.1:7474/web/`.

## Desktop build

Install root dependencies and Chromium first, then:

```sh
npm ci --prefix desktop
npm run dist --prefix desktop
```

The default build produces `desktop/dist/linux-unpacked/`. Select other
installer targets through electron-builder. The packaged app still needs a
Node executable; `MESSAGES_CONTROL_NODE` selects it.

## Dependency and secret checks

```sh
npm audit
npm audit --prefix desktop
GITLEAKS_BIN=/path/to/gitleaks ./tools/scan-secrets.sh
```

The required `gitleaks` check uses the Gitleaks version pinned in
[gitleaks.yml](.github/workflows/gitleaks.yml), verifies its download
checksum, and scans all available Git history. It does not require an Action
license secret. A local scanner on PATH can be used without `GITLEAKS_BIN`.

Dependency overrides in `package.json` and `desktop/package.json` address
upstream transitive advisories (currently `nx`, with `undici` and `minimatch`
beneath it, and a `minimatch` range in the root package, and `global-agent`
and `minimatch` in `desktop`). Remove each override
when the upstream dependency resolves a safe version; verify the desktop proxy
fixture when changing its downloader dependencies.

## Source layout

- `messages-dom.js`: Google Messages DOM driver (list, read, send, delete,
  block, archive, diagnose). No `chrome.*` APIs.
- `content.js`: new-thread detection and the classify → act flow. Uses
  `chrome.runtime.sendMessage` and `chrome.storage.local`.
- `policy.js`: the classification rules; plain script shared by the page and Node.
- [docs/messages-web-internals.md](docs/messages-web-internals.md): how
  Google's page works inside and where the watcher hooks into it.
- `client-log.js`: standalone only. Passes the Messages page's own
  connection log to the runner; `src/page-client.js` turns it into a
  connection state and a reason to reload.
- `endpoint-permission.js`: the extension's host permission for the
  configured classifier endpoint (`options.js` requests it on Save,
  `background.js` checks it before classifying).
- `message-events.js`: standalone only. Reports new messages in the list as
  events and answers the API's thread queries and sends.
- `src/page-shim.js`: the slice of `chrome.*` those two use, backed by Node;
  `src/cli.js` injects shim + driver + content.js into the page.
- `src/classifier.js`: shared classifier requests and reply parsing for the
  extension and standalone runner. `src/backend.js`: the standalone log,
  classifier failure tracking and additional verdict fields. `src/store.js`:
  `chrome.storage.local` on a JSON file. `src/pair.js`: pairing.
  `src/refresh.js`: the page reload (backstop timer, connection trigger, on
  request) and its freshness report.
  `src/browser.js`: the persistent Chromium profile. `src/config.js`: modes
  and the config file. `src/version.js`: the source commit (from the image's
  build argument or git) that `/healthz` and `version` report.
- `src/db.js`: the SQLite events and verdicts tables. `src/notify.js`:
  Telegram, Slack and command notifications. `src/digest.js`: the digest text.
  `src/event-details.js`: shared by the API and CLI: an event's saved
  preview (`/api/events/:id`, "View message"), the review queue and what
  `undo` reverses.
  `src/lcars-events.js`: the events published to an LCARS hook source
  (kinds, signing, the delivery queue).
  `src/api.js` and `src/dashboard.html`: the local API, `/healthz`,
  `/metrics` and the dashboard. `src/status.js`: the shared status contract
  fields of `/api/status`.
  `src/openapi.json`: the route document served at `/api/openapi.json`, one
  operation per entry of the `routes` table in `src/api.js`, each with its
  `x-side-effect` class.
- `skills/messages-control/`: the client skill agents load to operate a
  running watcher over its API (installed on workstations from `main`). It
  changes in the same pull request as the routes it describes. The
  development skill is `.agents/skills/messages-control-dev/`.
- `background.js`, `panel.*`, `options.*`, `settings.js`: the same code as a
  Chrome extension (load unpacked in a Chrome that is already paired).
  `settings.js` holds the defaults for both.
