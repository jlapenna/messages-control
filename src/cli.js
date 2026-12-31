import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { parseArgs } from 'node:util';
import { CONFIG_FILE, STATE_DIR, loadSettings, readConfig, writeConfig } from './config.js';
import { DEFAULTS } from '../settings.js';
import { Store } from './store.js';
import { Db } from './db.js';
import { heldForReview, undoTarget } from './event-details.js';
import { notify as sendNotification } from './notify.js';
import { digestText, parseDigestScheduleConfig, parseSince, startDigestScheduler } from './digest.js';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Backend } from './backend.js';
import { sourceRevision, versionText } from './version.js';
import { createClientMonitor } from './page-client.js';
import { startPageRefresh } from './refresh.js';
import { createPublisher, pairingEvents } from './lcars-events.js';
import { LIST, MESSAGES_URL, pairingState, resumePairing, waitForPairing, waitForState } from './pair.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The extension's page-side code, unchanged, behind a chrome.* shim, plus the
// standalone-only message events and thread queries, and the tap on the
// page's own client log.
const PAGE_SCRIPTS = ['src/page-shim.js', 'messages-dom.js', 'policy.js', 'content.js', 'message-events.js', 'client-log.js'].map((f) =>
  fs.readFileSync(path.join(root, f), 'utf8'),
);

// Exit codes a service manager can tell apart.
const EXIT_ERROR = 1;
const EXIT_UNPAIRED = 2; // needs a person: `pair --headed`

const USAGE = `usage: messages-control [command] [options]

Commands (default: run)
  run              watch Messages and act on new threads as they arrive
  pair             pair this browser profile with the phone, then exit
                   (--headed: sign in with the Google account in the window;
                   without it only the saved Google session is tried)
  scan             one scan now; --include-seen treats the top threads as new
  sweep            "Process all messages": load the whole list, label every
                   thread, archive old codes and notices (full mode), act on
                   spam and marketing unless dry run
  act-on-spam      "Act on existing spam": block/trash threads already
                   labelled spam (needs --live)
  check-pictures   open every pending picture thread and classify it
  diagnose         print what the page driver can see
  log [--limit N]  print the activity log (newest first)
  messages         new messages seen arriving, every sender (newest first;
                   --since 24h, --thread ID, --limit N, --json)
  clear-log        empty the activity log
  version          print the package version and the git commit
  status           pairing, last scan, actions in the last 24 h, service state
  init             write the config file (endpoint, model, key, mode)
  test-classifier  send sample texts to the LLM and print the verdicts
  install-service  write a systemd user unit; --enable starts it now
  uninstall-service
  digest           summary of the last day (--since 7d; --send sends it)
  review           threads the rules hold for a person (spam-ish, under the
                   threshold, in full mode)
  act ID ACTION    block, trash, archive or keep one thread (ID may be a
                   prefix; block/trash/archive need --live)
  send ID TEXT     send a text in one thread (--live); the path the opt-in
                   STOP reply to marketing uses
  send --to NUMBER TEXT
                   send a text to a phone number (--live), in its
                   conversation or a new one; both go through the running
                   watcher's API when it runs
  undo EVENT       undo a block or an archive by its event number (from
                   log); a trashed thread has no undo in Messages for web
  policy show      the rules in force (defaults, mode and config applied)
  policy test      replay the cached verdicts through the rules: what each
                   rule would do, without touching anything

Options
  --digest HH:MM   with install-service: schedule the daily digest in config.json
  --since 24h      for digest (h, d or m)
  --to NUMBER      for send: a phone number instead of a thread ID
  --send           for digest: send it through the notify channels
  --headed         show the browser window
  --live           act on spam and marketing; the default is a dry run
  --mode MODE      spam (default: new threads only) or full (labels the
                   history, archives old codes and notices)
  --state-dir DIR  browser profile and state (default ${STATE_DIR})
  --endpoint URL, --model NAME, --api-key KEY   for init (else it asks)

Config: ${CONFIG_FILE} (keys as in settings.js; the API key lives there,
owner-only) or MESSAGES_CONTROL_API_KEY in the environment.
While running, http://127.0.0.1:7373/ serves the dashboard, /api/* behind
api.token, and /healthz and /metrics (Prometheus): those two skip the token
only for a loopback caller that names a loopback Host.
"notify" in the config: { "telegram": { "token", "chatId" }, "command": "...",
"events": [...] } — actions, pairing approvals and digests go there.
Exit codes: ${EXIT_UNPAIRED} = not paired (run pair --headed).
To unpair, delete the profile directory under the state dir.`;

const COMMANDS = new Set([
  'run', 'pair', 'scan', 'sweep', 'act-on-spam', 'check-pictures', 'diagnose', 'log', 'clear-log',
  'status', 'init', 'test-classifier', 'install-service', 'uninstall-service', 'policy', 'digest', 'review', 'act', 'undo', 'send', 'version', 'messages',
]);

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    headed: { type: 'boolean', default: false },
    live: { type: 'boolean', default: false },
    'include-seen': { type: 'boolean', default: false },
    enable: { type: 'boolean', default: false },
    mode: { type: 'string' },
    'state-dir': { type: 'string', default: STATE_DIR },
    limit: { type: 'string', default: '50' },
    since: { type: 'string' },
    thread: { type: 'string' },
    to: { type: 'string' },
    json: { type: 'boolean', default: false },
    send: { type: 'boolean', default: false },
    digest: { type: 'string' },
    endpoint: { type: 'string' },
    model: { type: 'string' },
    'api-key': { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});
const command = positionals[0] ?? 'run';
// Set once a shutdown is under way: closing the browser makes in-flight
// page calls reject, and those rejections must not override the exit code.
let exiting = false;
const stateDir = flags['state-dir'];
const PID_FILE = path.join(stateDir, 'run.pid');

const stamp = (t = Date.now()) => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
function formatEntry(entry) {
  const parts = [entry.label, entry.name, entry.outcome, entry.reason].filter(Boolean);
  return `${stamp(entry.time)} ${parts.join(' · ')}`;
}

// Notifications never block or fail the thing they report on.
function notify(settings, event, message, opts) {
  sendNotification(settings, event, message, opts).catch((err) => console.warn('notify failed:', err.message));
}

const ACTED = /^(deleted|blocked & reported|archived)/;

function loadSettingsFromFlags() {
  const overrides = {};
  if (flags.live) overrides.dryRun = false;
  if (flags.mode) overrides.mode = flags.mode;
  return loadSettings(overrides);
}

async function init() {
  const current = { ...readConfig() };
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  // The key is typed without echo, so it doesn't end up on screen or in a
  // terminal scrollback.
  let muted = false;
  rl._writeToOutput = (s) => {
    if (!muted) process.stdout.write(s);
  };
  const ask = async (label, key, fallback) => {
    const flag = flags[key === 'apiKey' ? 'api-key' : key];
    if (flag) return flag;
    const def = current[key] ?? fallback;
    const secret = key === 'apiKey';
    process.stdout.write(`${label} [${secret && def ? 'kept' : def}]: `);
    muted = secret;
    const answer = (await rl.question('')).trim();
    muted = false;
    if (secret) process.stdout.write('\n');
    return answer || def;
  };
  try {
    current.endpoint = await ask('Chat completions endpoint', 'endpoint', DEFAULTS.endpoint);
    current.model = await ask('Model', 'model', DEFAULTS.model);
    current.apiKey = await ask('API key', 'apiKey', DEFAULTS.apiKey);
    current.mode = await ask('Mode (spam or full)', 'mode', DEFAULTS.mode);
    current.spamAction = await ask('Spam action (block = block & report, trash)', 'spamAction', DEFAULTS.spamAction);
  } finally {
    rl.close();
  }
  writeConfig(current);
  console.log(`Wrote ${CONFIG_FILE}. Testing the classifier…`);
  await testClassifier(loadSettings());
  console.log('Next: messages-control pair --headed, then messages-control run (dry run until --live).');
}

async function testClassifier(settings) {
  const backend = new Backend({ store: null, settings });
  const samples = [
    { name: '+1 (555) 010-0199', text: 'USPS: your package is held at the depot, confirm your address at http://usps-redeliver.example to receive it.' },
    { name: '22822', text: 'Old Navy: 40% off everything this weekend! Shop now: http://oldnavy.example/sale Reply STOP to opt out' },
    { name: '28777', text: 'Your Amazon order #114-2938471 of $42.10 has shipped and will arrive Thursday, Oct 16. Track: 1Z999AA10123456784' },
  ];
  for (const thread of samples) {
    const v = await backend.classify(thread);
    const kind = v.spam ? 'spam' : v.marketing ? 'marketing' : v.transactional ? 'transactional' : 'ok';
    console.log(`${kind} (${Math.round(v.score * 100)}%) · ${v.reason}${v.extract ? ` · ${JSON.stringify(v.extract)}` : ''}`);
  }
}

// policy.js is a plain script (it also runs in the page): load it the way
// the page does and take the global it sets.
function loadPolicy() {
  vm.runInThisContext(fs.readFileSync(path.join(root, 'policy.js'), 'utf8'), { filename: 'policy.js' });
  return globalThis.MessagesPolicy;
}

function policyCommand(settings, store, sub) {
  const policy = loadPolicy();
  const inForce = policy.rules(settings);
  if (sub === 'show') {
    console.log(`mode ${settings.mode}, ${settings.dryRun ? 'dry run' : 'live'}, threshold ${settings.threshold}, spamAction ${settings.spamAction}`);
    for (const r of inForce) console.log(`  ${r.name}: ${JSON.stringify(r.match)} → ${r.action}${r.hours ? ` ${r.hours}h` : ''}`);
    console.log(settings.policies?.length ? '(from "policies" in the config)' : '(defaults; set "policies" in the config to replace them)');
    return;
  }
  if (sub !== 'test') throw new Error(`policy ${sub}? (show or test)`);
  // Replay: every cached verdict, as if its thread had just arrived (isNew)
  // and as it stands (existing), against the live rules, dry run off.
  const { verdicts = {} } = store.get('verdicts');
  const live = { ...settings, dryRun: false };
  const tally = new Map();
  const bump = (k) => tally.set(k, (tally.get(k) ?? 0) + 1);
  for (const v of Object.values(verdicts)) {
    const thread = { msgTime: v.msgTime, recent: false };
    const asNew = policy.decide(v, { isNew: true, settings: live, thread });
    const asOld = policy.decide(v, { isNew: false, settings: live, thread });
    bump(`${v.label.padEnd(9)} new → ${asNew.rule ?? '-'}: ${asNew.outcome.replace(/…$/, '')}`);
    if (asOld.archive || asOld.outcome !== asNew.outcome) bump(`${v.label.padEnd(9)} old → ${asOld.rule ?? '-'}: ${asOld.outcome}`);
  }
  console.log(`${Object.keys(verdicts).length} cached verdicts through ${inForce.length} rules (mode ${settings.mode}):`);
  for (const [k, n] of [...tally].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${k}`);
}

function review(settings, store, db) {
  const held = heldForReview(db, store, loadPolicy(), settings);
  if (!held.length) return console.log(`Nothing held for review (mode ${settings.mode}; the spam-review rule is on in full mode).`);
  for (const r of held) {
    console.log(`${r.id}  ${(r.name ?? '?').padEnd(18)} ${r.label} ${Math.round((r.score ?? 0) * 100)}%  ${r.decision.rule}: ${(r.reason ?? '').slice(0, 80)}`);
  }
  console.log(`\n${held.length} held. Decide one: messages-control act <id> block|trash|archive|keep [--live]`);
}

function serviceUnitPath() {
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'systemd', 'user', 'messages-control.service');
}

function clearDigestScheduleMeta() {
  const dbPath = path.join(stateDir, 'state.db');
  if (!fs.existsSync(dbPath)) return;
  const db = new Db(dbPath);
  try {
    db.setMeta('digestSchedule', null);
  } finally {
    db.close();
  }
}

function removeLegacyDigestUnits(unitDir) {
  try {
    execFileSync('systemctl', ['--user', 'disable', '--now', 'messages-control-digest.timer'], { stdio: 'ignore' });
  } catch {}
  for (const name of ['messages-control-digest.service', 'messages-control-digest.timer']) {
    const f = path.join(unitDir, name);
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}

function installService() {
  const args = ['run'];
  if (flags.live) args.push('--live');
  if (flags.mode) args.push('--mode', flags.mode);
  if (stateDir !== STATE_DIR) args.push('--state-dir', stateDir);
  const unit = `[Unit]
Description=Messages Control (spam filter for Google Messages)
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${process.execPath} ${path.join(root, 'bin', 'messages-control.js')} ${args.join(' ')}
EnvironmentFile=-${path.dirname(CONFIG_FILE)}/env
Restart=on-failure
RestartSec=30
# Not paired: a person has to run \`messages-control pair --headed\`; don't spin.
RestartPreventExitStatus=${EXIT_UNPAIRED}

[Install]
WantedBy=default.target
`;
  const file = serviceUnitPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, unit);
  console.log(`Wrote ${file}`);
  if (flags.digest) {
    const parsed = parseDigestScheduleConfig({ time: flags.digest });
    if (!parsed) throw new Error('--digest wants HH:MM');
    const config = readConfig();
    writeConfig({ ...config, digest: { ...(config.digest ?? {}), time: parsed.time } });
    console.log(`Scheduled daily digest at ${parsed.time} in ${CONFIG_FILE}`);
    removeLegacyDigestUnits(path.dirname(file));
  }
  if (flags.enable) {
    execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
    execFileSync('systemctl', ['--user', 'enable', 'messages-control'], { stdio: 'inherit' });
    execFileSync('systemctl', ['--user', 'restart', 'messages-control'], { stdio: 'inherit' });
    console.log('Started. Logs: journalctl --user -fu messages-control');
  } else {
    console.log('Start it: systemctl --user daemon-reload && systemctl --user enable messages-control && systemctl --user restart messages-control');
  }
  console.log('To keep it running while logged out: loginctl enable-linger (WSL: sudo loginctl enable-linger $USER)');
}

function uninstallService() {
  const file = serviceUnitPath();
  try {
    execFileSync('systemctl', ['--user', 'disable', '--now', 'messages-control'], { stdio: 'ignore' });
  } catch {}
  if (fs.existsSync(file)) fs.unlinkSync(file);
  removeLegacyDigestUnits(path.dirname(file));
  clearDigestScheduleMeta();
  console.log(`Removed ${file} (and any legacy digest timer)`);
}

function runningPid() {
  try {
    const pid = Number(fs.readFileSync(PID_FILE, 'utf8'));
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

// The running watcher holds the browser profile; its API sends for us.
async function sendViaWatcher(settings, msg) {
  const { bind, port, token } = settings.api ?? {};
  if (!(port > 0) || !token) {
    console.error('The watcher is running without its API (api.port, api.token); stop it to send directly.');
    process.exit(EXIT_ERROR);
  }
  const host = bind === '0.0.0.0' || !bind ? '127.0.0.1' : bind === '::' ? '[::1]' : bind.includes(':') ? `[${bind}]` : bind;
  const res = await fetch(`http://${host}:${port}/api/send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ thread: msg.thread, to: msg.to, text: msg.text }),
  }).catch((err) => ({ ok: false, json: async () => ({ error: `watcher API unreachable: ${err.message}` }) }));
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) {
    console.error(body.error ?? `watcher API answered ${res.status}`);
    process.exit(EXIT_ERROR);
  }
  console.log(formatEntry(body.row));
}

function printMessages(db, { since, thread, limit, json }) {
  const rows = db.messages({ since: since ? Date.now() - parseSince(since) : 0, thread: thread || null, limit });
  if (json) return console.log(JSON.stringify(rows, null, 2));
  for (const m of rows) console.log(`#${String(m.id).padEnd(5)} ${stamp(m.time)} ${m.direction === 'out' ? '→' : '←'} ${m.name ?? m.threadId}: ${m.text ?? ''}`);
  if (!rows.length) console.log('(no messages recorded; the watcher records them while it runs)');
}

function printLog(db, limit) {
  const rows = db.events({ limit }).map((r) => ({ ...r }));
  for (const entry of rows) console.log(`#${String(entry.id).padEnd(5)} ${formatEntry(entry)}${entry.rule ? ` [${entry.rule}]` : ''}`);
  if (!rows.length) console.log('(log is empty)');
}

async function status(settings, store, db) {
  const { lastScan, baselined = false } = store.get(['lastScan', 'baselined']);
  const c = db.counts(Date.now() - 86400000);
  const pid = runningPid();
  console.log(`config:    ${CONFIG_FILE} (mode ${settings.mode}, ${settings.dryRun ? 'dry run' : 'live'}, spam → ${settings.spamAction}, model ${settings.model})`);
  console.log(`state:     ${stateDir}`);
  console.log(`running:   ${pid ? `yes (pid ${pid})` : 'no'}`);
  let service = 'not installed';
  if (fs.existsSync(serviceUnitPath())) {
    try {
      service = execFileSync('systemctl', ['--user', 'is-active', 'messages-control'], { encoding: 'utf8' }).trim();
    } catch (err) {
      service = String(err.stdout ?? '').trim() || 'unknown';
    }
  }
  console.log(`service:   ${service}`);
  if (settings.api?.port > 0) console.log(`api:       http://${settings.api.bind}:${settings.api.port}/ (healthz, metrics, dashboard; token ${settings.api.token ? 'in the config' : 'is generated on the first run'})`);
  console.log(`baseline:  ${baselined ? 'done (existing threads marked as not new)' : 'not yet (the first run does it)'}`);
  console.log(`last scan: ${lastScan ? `${stamp(lastScan.time)} — ${lastScan.summary}` : 'never'}`);
  console.log(
    `last 24 h: ${c.blocked} blocked, ${c.deleted} deleted, ${c.archived} archived, ` +
      `${c.dryRun} would-be actions (dry run), ${c.errors} errors, ${c.total} log entries`,
  );
  if (!fs.existsSync(path.join(stateDir, 'profile'))) {
    console.log('pairing:   no browser profile yet — run: messages-control pair --headed');
    return;
  }
  if (pid) {
    console.log('pairing:   profile in use by the running watcher (it exits with code 2 if unpaired)');
    return;
  }
  const { launchBrowser } = await import('./browser.js');
  const { context, page } = await launchBrowser({ profileDir: path.join(stateDir, 'profile'), headed: false });
  try {
    await page.goto(MESSAGES_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
    const state = await waitForState(page, 30000).catch(() => 'unknown');
    console.log(`pairing:   ${state === 'paired' ? 'paired' : state === 'unpaired' ? 'NOT paired — run: messages-control pair --headed' : 'could not tell'}`);
  } finally {
    await context.close().catch(() => {});
  }
}

async function main() {
  if (flags.help || !COMMANDS.has(command) || (command === 'act' && !(positionals[1] && /^(block|trash|archive|keep)$/.test(positionals[2] ?? ''))) || (command === 'undo' && !/^#?\d+$/.test(positionals[1] ?? '')) || (command === 'send' && !(flags.to ? positionals[1] : positionals[1] && positionals[2]))) {
    console.log(USAGE);
    process.exit(flags.help ? 0 : 2);
  }
  if (command === 'version') return console.log(versionText(root));
  if (command === 'init') return init();
  if (command === 'install-service') return installService();
  if (command === 'uninstall-service') return uninstallService();

  const settings = loadSettingsFromFlags();
  if (command === 'test-classifier') return testClassifier(settings);

  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const store = new Store(path.join(stateDir, 'state.json'));
  const db = new Db(path.join(stateDir, 'state.db'));
  // First run with a database: carry over the page's recent log.
  if (db.counts(0).total === 0) for (const e of [...(store.get('log').log ?? [])].reverse()) db.recordEvent(e);
  if (command === 'log') return printLog(db, Number(flags.limit) || 50);
  if (command === 'messages') return printMessages(db, { since: flags.since, thread: flags.thread, limit: Number(flags.limit) || 50, json: flags.json });
  if (command === 'clear-log') {
    // Clears the page's recent log and the last scan; the events table is
    // the audit trail and stays.
    store.set({ log: [] });
    store.remove('lastScan');
    store.flush();
    return console.log('Recent log cleared (the events table in state.db is kept).');
  }
  if (command === 'status') return status(settings, store, db);
  if (command === 'digest') {
    const text = digestText(db, { since: Date.now() - parseSince(flags.since) });
    console.log(text);
    if (flags.send) {
      const sent = await sendNotification(settings, 'digest', text);
      const delivered = sent.filter(Boolean).length;
      if (!sent.length) {
        console.log('no notify channel configured');
      } else if (delivered === sent.length) {
        console.log(`sent via ${delivered} channel(s)`);
      } else {
        console.error(`digest delivery failed (${delivered}/${sent.length} channel(s) succeeded)`);
        db.close();
        process.exit(EXIT_ERROR);
      }
    }
    db.close();
    return;
  }
  if (command === 'policy') return policyCommand(settings, store, positionals[1] ?? 'show');
  if (command === 'review') return review(settings, store, db);

  // send: one profile, so with the watcher running it goes through its API.
  let sendMsg = null;
  if (command === 'send') {
    if (!flags.live) {
      console.error('Sending needs --live.');
      process.exit(EXIT_ERROR);
    }
    const { sendRequest } = await import('./api.js');
    sendMsg = sendRequest({ thread: flags.to ? null : positionals[1], to: flags.to, text: positionals.slice(flags.to ? 1 : 2).join(' ') });
    if (sendMsg.error) {
      console.error(sendMsg.error);
      process.exit(EXIT_ERROR);
    }
    if (runningPid()) return sendViaWatcher(settings, sendMsg);
  }

  const running = runningPid();
  if (running) {
    // One browser per profile: a second one corrupts the profile.
    console.error(`The watcher is already running (pid ${running}); stop it first.`);
    process.exit(EXIT_ERROR);
  }

  // Only the watcher: pairing and one-off commands never open it. A port the
  // API needs or something else holds leaves it closed, and the watcher runs.
  const debugFile = path.join(stateDir, 'debug-port');
  const { launchBrowser, readDebugPort, usableDebugPort } = await import('./browser.js');
  const debugPort = command === 'run' ? await usableDebugPort(readDebugPort(debugFile), { apiPort: settings.api?.port, log: console.warn }) : null;
  const { context, page } = await launchBrowser({
    profileDir: path.join(stateDir, 'profile'),
    headed: flags.headed,
    remoteDisplay: command === 'run' && Boolean(settings.api?.pairingOrigin),
    debugPort,
  });
  if (debugPort) {
    const open = await fetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false);
    console.warn(open ? `DEBUG: the browser's DevTools protocol is open on 127.0.0.1:${debugPort}; anything that reaches it controls the signed-in session. Remove ${debugFile} and restart to close it.` : `DEBUG: DevTools was asked for on port ${debugPort} but did not open.`);
  }
  // Events for LCARS (src/lcars-events.js): only the watcher publishes, and
  // only with LCARS_HOOK_URL and LCARS_HOOK_SECRET in its environment.
  const lcarsEvents = createPublisher({ env: command === 'run' ? process.env : {} });
  const pairingEvent = pairingEvents(db, lcarsEvents);
  let apiServer = null;
  let digestScheduler = null;
  const shutdown = async (code = 0) => {
    if (exiting) return;
    exiting = true;
    digestScheduler?.stop();
    lcarsEvents.stop();
    apiServer?.close();
    store.flush();
    db.close();
    if (command === 'run') fs.rmSync(PID_FILE, { force: true });
    await context.close().catch(() => {});
    process.exit(code);
  };
  let failing = false;
  const fatal = async (message, code) => {
    if (exiting || failing) return; // our own shutdown closes the browser too
    failing = true;
    console.error(message);
    return shutdown(code);
  };
  process.on('SIGINT', () => shutdown());
  process.on('SIGTERM', () => shutdown());

  // New messages, as recorded, for the API's stream. Message text is kept
  // only messageRetentionDays (0: not recorded at all).
  const messageEvents = new EventEmitter();
  messageEvents.setMaxListeners(0);
  const pruneMessages = () => {
    if (!(settings.messageRetentionDays > 0)) return;
    try {
      db.pruneMessages(Date.now() - settings.messageRetentionDays * 86400000);
    } catch (err) {
      console.warn('messages not pruned:', err.message);
    }
  };
  pruneMessages();
  setInterval(pruneMessages, 3600000).unref();
  const backend = new Backend({
    store,
    settings,
    context,
    page,
    onLog: (entry) => {
      try {
        const id = db.recordEvent(entry);
        if (/^held for review/.test(entry.outcome ?? '')) lcarsEvents.note('review-queued', id);
      } catch (err) {
        console.warn('event not recorded:', err.message);
      }
      console.log(formatEntry(entry));
      if (ACTED.test(entry.outcome ?? '')) notify(settings, 'action', formatEntry(entry));
    },
    onMessage: (event) => {
      if (!(settings.messageRetentionDays > 0) || !event.threadId) return;
      let row;
      try {
        row = db.recordMessage(event);
      } catch (err) {
        console.warn('message not recorded:', err.message);
        throw err;
      }
      messageEvents.emit('message', row);
      if (row.direction === 'in') lcarsEvents.note('text-received', row.id);
      // How the text was found. One the first look at a reloaded page finds
      // was not pushed to the page before it: the record of a missed push,
      // with what the page's connection looked like while it was missing.
      const by = event.found === 'load' ? (beforeLoad ? 'reload' : 'start') : 'push';
      found[by]++;
      if (by === 'reload') console.warn(`Text found only by reloading (${event.direction === 'out' ? 'sent from the phone or another browser' : 'incoming'}): the page had been loaded ${Math.round(beforeLoad.ageSeconds / 60)} min; before the reload: ${beforeLoad.client}.`);
    },
    onClientLog: (entry) => clientMonitor.record(entry),
    onFailing: (message) => console.error(message),
    onRecovered: () => console.log('LLM endpoint answering again'),
  });
  // Typing into the compose box: the page only sends on trusted input
  // events, so this happens here with a real keyboard and mouse.
  async function typeAndSend(text) {
    try {
      const box = page.getByRole('textbox', { name: /message/i }).first();
      await box.click({ timeout: 5000 });
      await page.keyboard.type(text);
      const send = page.locator('[data-e2e-send-text-button]:visible').first();
      await send.click({ timeout: 5000 });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message.split('\n')[0] };
    }
  }
  // Starting a conversation: type the number into the picker's input and
  // pick the "Send to <number>" row it offers (messages-dom.js sendToNumber).
  async function startChat(to) {
    try {
      const digits = (s) => String(s ?? '').replace(/\D/g, '');
      const want = digits(to).replace(/^1(?=\d{10}$)/, '');
      const input = page
        .locator('input[data-e2e-contact-input]:visible, [data-e2e-contact-input] input:visible, input[placeholder*="phone number" i]:visible, [data-e2e-contact-input]:visible')
        .first();
      const readInput = () => input.inputValue().catch(() => null);
      const typeNumber = async (value, delay) => {
        await input.click({ timeout: 5000 });
        if (await readInput()) {
          await page.keyboard.press('ControlOrMeta+a');
          await page.keyboard.press('Backspace');
        }
        await input.pressSequentially(value, { delay });
      };
      await typeNumber(to, 20);
      const initial = await readInput();
      if (initial != null && !digits(initial).endsWith(want)) {
        const plain = to.trim().startsWith('+') ? `+${digits(to)}` : want;
        await page.waitForTimeout(100);
        await typeNumber(plain, 40);
      }
      const row = page
        .locator('[data-e2e-send-to-button]:visible')
        .or(page.getByRole('button', { name: /^send to\b/i }))
        .or(page.getByRole('option', { name: /^send to\b/i }))
        .first();
      // Only the row for this number: a contact suggested in its place would
      // be the wrong recipient. Wait for the picker to catch up to the final
      // digit rather than reading a stale row from an earlier keystroke.
      const deadline = Date.now() + 8000;
      let offered = '';
      while (Date.now() < deadline) {
        const left = Math.max(200, deadline - Date.now());
        const text = await row.innerText({ timeout: Math.min(1000, left) }).catch(() => null);
        if (text != null) {
          offered = digits(text);
          if (offered.endsWith(want)) break;
        }
        await page.waitForTimeout(100);
      }
      if (!offered.endsWith(want)) {
        const typed = await readInput();
        const detail = typed != null ? ` (input had "${typed}")` : '';
        return { ok: false, error: `the picker offered "${offered}", not ${to}${detail}` };
      }
      await row.click({ timeout: 8000 });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message.split('\n')[0] };
    }
  }
  const pageCalls = { sendText: (msg) => typeAndSend(String(msg.text ?? '')), startChat: (msg) => startChat(String(msg.to ?? '')) };
  await page.exposeFunction('__mcSend', (msg) => (pageCalls[msg.type] ?? ((m) => backend.handle(m)))(msg));
  await page.exposeFunction('__mcStorage', (op, arg) => {
    // A scan that failed after one that did not: published once, not again
    // for each failed scan that follows.
    const ended = op === 'set' ? arg?.scanOutcome : null;
    const failedBefore = ended ? store.get('scanOutcome').scanOutcome?.ok === false : false;
    const res = store[op](arg) ?? {};
    if (ended?.ok === false && !failedBefore && Number.isSafeInteger(ended.time)) lcarsEvents.publish('scan-failed', `scan-failed.${ended.time}`);
    // Keep the queryable copy of the verdicts current.
    if (op === 'set' && arg?.verdicts) {
      try {
        db.syncVerdicts(arg.verdicts);
      } catch (err) {
        console.warn('verdicts not mirrored:', err.message);
      }
    }
    return res;
  });

  const deliver = (msg) => page.evaluate((m) => globalThis.__mcDeliver(m), msg);
  const injected = () => page.evaluate(() => !!globalThis.__mcInjected).catch(() => false);
  async function inject() {
    // Attached, not visible: an empty list has no height.
    await page.waitForSelector(LIST, { state: 'attached', timeout: 60000 });
    // The list element comes before its rows; an empty inbox never gets any.
    // ("Start chat" links to /conversations/new and is there from the start.)
    await page
      .locator('a[href*="/web/conversations/"]:not([href*="/conversations/new"])')
      .first()
      .waitFor({ timeout: 60000 })
      .catch(() => {});
    for (const src of PAGE_SCRIPTS) await page.evaluate(src);
    await dismissPrompts();
  }
  // Rows can still be filling in after a cold start; a one-off command run
  // on an empty list would just report "no conversations".
  async function waitForRows(timeout = 60000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await page.evaluate(() => globalThis.MessagesDom.listThreads().length).catch(() => 0)) return true;
      await page.waitForTimeout(1000);
    }
    return false;
  }
  // Messages asks about notifications and the like after pairing; those
  // dialogs sit over the list.
  async function dismissPrompts() {
    const btn = page.getByRole('button', { name: /^(no thanks|not now|skip|got it|dismiss)$/i }).first();
    if (await btn.isVisible().catch(() => false)) await btn.click().catch(() => {});
  }
  let pairingStage = null;
  let refresh = null;
  const clientMonitor = createClientMonitor();
  // The page before its last reload (null until the first), and how each
  // recorded text was found.
  let beforeLoad = null;
  const found = { push: 0, reload: 0, start: 0 };
  let left = false;
  const leaving = () => {
    beforeLoad = { ageSeconds: refresh.status().ageSeconds, client: clientMonitor.describe() };
    left = true;
  };
  function onStage(stage) {
    if (stage === pairingStage) return;
    pairingStage = stage;
    console.log('Pairing stage:', stage);
  }
  async function ensurePaired() {
    if ((await waitForState(page)) === 'paired') return pairingEvent(false);
    pairingEvent(true);
    try {
      await requestPairing();
    } finally {
      pairingStage = null;
    }
    if ((await pairingState(page).catch(() => null)) === 'paired') pairingEvent(false);
  }
  async function requestPairing() {
    const onApproval = (photo, message) => {
      if (command !== 'run') console.log(message);
      return notify(settings, 'pairing-approval', message, { photo });
    };
    // A service with a display must keep observing the same challenge while
    // the owner signs in, even if they connect after the headless retry window.
    const interactive = command === 'run' && flags.headed;
    const timeout = (command === 'pair' ? 30 : 10) * 60000;
    for (let round = 0; ; round++) {
      const resumed = await resumePairing(page, { stateDir, timeout, interactive, onApproval, onStage });
      if (resumed) {
        console.log('Paired again.');
        return;
      }
      if (command !== 'run' || flags.headed) break;
      const delay = Math.min(60, 5 * 2 ** round);
      console.log(`Pairing stopped at ${pairingStage}. Retrying in ${delay} min.`);
      onStage('backoff');
      await page.waitForTimeout(delay * 60000);
      await page.goto(MESSAGES_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
      if ((await waitForState(page).catch(() => null)) === 'paired') return;
    }
    if (!flags.headed) {
      await fatal('Not paired with the phone. Run: messages-control pair --headed', EXIT_UNPAIRED);
      return;
    }
    console.log('This browser profile is not paired with the phone.');
    await waitForPairing(page);
    console.log('Paired.');
  }

  // Messages sometimes replaces the first navigation on the spot (ERR_ABORTED);
  // waitForState sees where it ended up.
  await page.goto(MESSAGES_URL, { waitUntil: 'domcontentloaded' }).catch((err) => {
    if (!/ERR_ABORTED/.test(err.message)) throw err;
  });
  // Pairing can wait indefinitely for the phone. Keep the API available throughout.
  const apiConf = { ...settings.api };
  if (command === 'run' && apiConf.port > 0) {
    if (!apiConf.token) {
      apiConf.token = randomBytes(24).toString('base64url');
      const config = readConfig();
      writeConfig({ ...config, api: { ...(config.api ?? {}), token: apiConf.token } });
      console.log(`API token written to ${CONFIG_FILE} (api.token).`);
    }
    const health = async () => {
      const alive = await Promise.race([page.evaluate(() => 1).then(() => true), new Promise((r) => setTimeout(() => r(false), 10000))]).catch(() => false);
      // null while the page is still deciding (a reload in progress): unknown, not unpaired.
      const pairingSeen = alive ? await pairingState(page).catch(() => null) : null;
      const paired = pairingSeen === 'paired';
      // page: how old the loaded list is; a stale one is not a working watcher.
      const pageAge = refresh ? { ...refresh.status(), client: clientMonitor.status(), found: { ...found } } : null;
      return { ok: paired && await injected() && !pageAge?.stale, alive, paired, unpaired: pairingSeen === 'unpaired', pairing: pairingStage !== null, pairingStage, page: pageAge, pid: process.pid, uptimeSeconds: Math.floor(process.uptime()) };
    };
    try {
      const { startApi } = await import('./api.js');
      apiServer = await startApi({ settings, bind: apiConf.bind, port: apiConf.port, token: apiConf.token, hosts: apiConf.hosts ?? [], db, store, backend, health, deliver, refreshPage: () => refresh?.refreshNow() ?? null, messageEvents, policy: loadPolicy(), commit: sourceRevision(root), notify: sendNotification, lcarsEvents });
    } catch (err) {
      console.warn(`API not started (${err.message}); healthz and the dashboard are off.`);
    }
  }
  await ensurePaired();
  if (command === 'pair') return shutdown();

  await inject();
  let undoMsg = null;
  if (command === 'undo') {
    const target = undoTarget(db, store, String(positionals[1]).replace('#', ''));
    if (target.error === 'not_found') throw new Error(`no event #${positionals[1]} (see \`log\`)`);
    if (target.error === 'not_undoable') throw new Error(`event #${target.event.id} was "${target.event.outcome}": only blocks and archives can be undone (Messages for web has no trash view)`);
    if (target.error === 'no_name') throw new Error(`event #${target.event.id} has no sender name to look up`);
    undoMsg = target.msg;
  }
  const oneOff = {
    diagnose: { type: 'diagnose' },
    undo: undoMsg,
    act: { type: 'act', id: positionals[1], action: positionals[2], live: flags.live },
    send: sendMsg && { type: 'sendMessage', ...sendMsg },
    scan: { type: 'scanNow', includeSeen: flags['include-seen'] },
    sweep: { type: 'scanNow', processAll: true },
    'act-on-spam': { type: 'scanNow', trashSpam: true },
    'check-pictures': { type: 'scanNow', checkPictures: true },
  };
  if (oneOff[command]) {
    if (!(await waitForRows())) console.warn('No conversation rows appeared; the inbox may be empty.');
    const res = await deliver(oneOff[command]);
    if (command === 'diagnose') console.log(JSON.stringify(res?.report ?? res, null, 2));
    else if (command === 'act' || command === 'undo' || command === 'send') {
      if (!res?.ok) {
        console.error(res?.error ?? 'no answer from the page');
        return shutdown(EXIT_ERROR);
      }
      console.log(formatEntry(res.row));
    } else console.log(res?.summary ?? res);
    return shutdown();
  }

  // run: content.js does the watching. After a reload the page starts over
  // without it, and the phone can unpair us; both are mended here.
  fs.writeFileSync(PID_FILE, String(process.pid));
  digestScheduler = startDigestScheduler({ db, settings, notify: sendNotification });
  console.log(`Watching Messages (mode ${settings.mode}, ${settings.dryRun ? 'dry run' : 'LIVE'}; spam → ${settings.spamAction}, marketing → trash).`);
  let mending = false;
  // `loaded`: called for a page load, which fires before Messages has drawn
  // the conversation list or the pairing screen. Wait for one of them so the
  // watcher is back right away, not at the next 30 s turn.
  async function mend({ loaded = false } = {}) {
    if (mending || exiting) return;
    mending = true;
    try {
      await Promise.race([
        page.evaluate(() => 1),
        new Promise((_, reject) => setTimeout(() => reject(new Error('page not answering: browser hung or closed')), 20000)),
      ]);
      const state = loaded ? await waitForState(page, 30000) : await pairingState(page);
      if (state === 'unpaired') {
        await ensurePaired();
        await inject();
      } else if (state === 'paired') {
        // Also when a recovery ended in an error and the page paired anyway:
        // the loss must not stay open.
        pairingEvent(false);
        if (!(await injected())) await inject();
      }
    } catch (err) {
      // A dead browser or crashed page answers nothing useful again: exit so
      // the service manager restarts a fresh one.
      if (/closed|crashed|Target page, context or browser/i.test(err.message)) {
        await fatal(`The browser is gone (${err.message.split('\n')[0]}).`, EXIT_ERROR);
        return;
      }
      console.warn('recovery failed:', err.message);
    } finally {
      mending = false;
    }
  }
  page.on('load', () => mend({ loaded: true }));
  // A pairing revoked elsewhere (the phone, another device) doesn't move a
  // page that is already open, and Google's push of new texts can stop
  // without a sign: only a load shows either. Reload once the page is older
  // than reloadMinutes, waiting for scans and API reads; content.js is
  // re-injected on load.
  refresh = startPageRefresh({
    every: Math.max(1, Number(settings.reloadMinutes) || 180) * 60000,
    // The page's own account of its connection (client-log.js): reload
    // when it stays down, rather than waiting out the timer.
    reason: () => clientMonitor.reloadReason(),
    isHeld: () => exiting || mending,
    // Another browser has the session: the periodic reload would take it
    // back before the monitor's own wait is over.
    defer: () => clientMonitor.yielding(),
    // Recording: message-events.js is writing down what the list shows.
    isBusy: () => page.evaluate(() => !!(globalThis.MessagesControlScanning || globalThis.MessagesControlReading || globalThis.MessagesControlRecording)).catch(() => true),
    // The clock starts over as soon as the new document is there, before
    // its load event: note the page being left first.
    reload: () => {
      leaving();
      return page.reload({ waitUntil: 'domcontentloaded' });
    },
    // The reloaded list is in the message log once the watcher is back on
    // the page, has looked at the list, and the list has stopped changing
    // (Messages shows its cached rows first, then what the phone sent). An
    // empty inbox takes inject()'s whole wait for a first row.
    settle: () =>
      page
        .waitForFunction(() => globalThis.__mcInjected && globalThis.MessagesControlChecks > 0 && !globalThis.MessagesControlRecording && Date.now() - (globalThis.MessagesControlListChanged ?? 0) > 2000, null, { timeout: 150000, polling: 250 })
        .then(() => true, () => false),
  });
  page.on('load', () => {
    // A load nobody here asked for (pairing recovery, a navigation).
    if (!left) leaving();
    left = false;
    refresh.loaded();
    clientMonitor.reset();
  });
  page.on('crash', () => fatal('The browser page crashed.', EXIT_ERROR));
  context.on('close', () => fatal('The browser closed.', EXIT_ERROR));
  setInterval(mend, 30000);
  await new Promise(() => {});
}

main().catch((err) => {
  if (exiting) return;
  console.error(err.stack ?? String(err));
  process.exit(EXIT_ERROR);
});
