// End to end: the real CLI, a real headless Chromium and the real page
// driver against a mock Messages page and a keyword classifier. No Google,
// no network beyond 127.0.0.1. Protects the contract that matters: what
// arrives in the inbox ends up blocked, trashed, archived or kept, and the
// log says so.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startMock } from './mock/server.mjs';
import { Db } from '../../src/db.js';

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(root, 'bin', 'messages-control.js');
const threads = JSON.parse(fs.readFileSync(path.join(root, 'test/integration/mock/threads.json'), 'utf8'));

let mock;
let work;
let env;
before(async () => {
  mock = await startMock({ threads });
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-e2e-'));
  const config = path.join(work, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ endpoint: mock.endpoint, apiKey: 'mock', model: 'mock', mode: 'full', dryRun: false, api: { port: 0 }, unsubscribeMarketing: true }));
  env = { ...process.env, MESSAGES_CONTROL_CONFIG: config, MESSAGES_CONTROL_MESSAGES_URL: mock.url };
});
after(async () => {
  await mock?.close();
});

const cliIn = async (stateDir, ...args) => {
  const { stdout, stderr } = await run(process.execPath, [CLI, ...args, '--state-dir', path.join(work, stateDir)], { env, timeout: 180000 });
  return stdout + stderr;
};
const cli = (...args) => cliIn('state', ...args);
const events = (stateDir = 'state') => {
  const db = new Db(path.join(work, stateDir, 'state.db'));
  try {
    return db.events({ limit: 500 }).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
};
const byId = (list, id) => list.filter((a) => a.id === id).map((a) => a.action);

test('a scan over a fresh inbox acts on each thread as the rules say', async () => {
  const out = await cli('scan', '--include-seen', '--live');
  assert.match(out, /\d+ threads listed, \d+ new/);
  const acts = mock.actions();
  assert.deepEqual(byId(acts, 't-scam'), ['block_report'], 'scam → blocked & reported');
  assert.deepEqual(byId(acts, 't-political'), ['block_report'], 'political → blocked & reported');
  assert.deepEqual(byId(acts, 't-marketing'), ['send', 'trash'], 'marketing → STOP reply, then trash');
  assert.equal(acts.find((a) => a.id === 't-marketing' && a.action === 'send')?.text, 'STOP');
  for (const kept of ['t-otp', 't-notice', 't-shipment', 't-friend', 't-contact']) assert.deepEqual(byId(acts, kept), [], `${kept} left alone`);
  const log = events();
  const outcome = (id) => log.find((e) => e.thread_id === id)?.outcome ?? '';
  assert.match(outcome('t-scam'), /^blocked & reported/);
  assert.match(outcome('t-marketing'), /^deleted, replied STOP/);
  assert.match(outcome('t-otp'), /^kept: one-time code, under 6 hours old/);
  assert.match(outcome('t-shipment'), /^kept$/);
  assert.equal(outcome('t-contact'), 'not checked: saved contact');
  assert.equal(log.find((e) => e.thread_id === 't-scam')?.rule, 'spam-block');
  // The contact never reached the classifier; the picture thread did, with its picture.
  const asked = mock.llm();
  assert.ok(!asked.some((q) => /YOU TOOOO/.test(q.text)));
  assert.equal(asked.find((q) => /Measure G/.test(q.text))?.pictures, 1);
  // An MMS still downloading opens to a banner and no message: it waits,
  // unjudged and still new.
  assert.deepEqual(byId(acts, 't-mms-loading'), []);
  assert.ok(!asked.some((q) => /010-0399/.test(q.text ?? '')));
  assert.equal(outcome('t-mms-loading'), 'waiting for the message to finish loading (1/3)');
  // Text shaped like the banner is a message, judged as text.
  assert.deepEqual(byId(acts, 't-fake-banner'), ['block_report']);
  // Your own message (an invitation to a new number) is never judged, so
  // its recipient is never blocked, whatever the text.
  assert.deepEqual(byId(acts, 't-own-invite'), []);
  assert.equal(outcome('t-own-invite'), 'not checked: your own message');
  assert.ok(!asked.some((q) => /Hi Gaye/.test(q.text ?? '')));
  // A sender who starts a text with "You:" is still judged: the page, not
  // the preview, says who sent it.
  assert.deepEqual(byId(acts, 't-fake-you'), ['block_report']);
});

test('a block can be undone through the Spam & blocked dialog', async () => {
  const blocked = events().find((e) => e.thread_id === 't-scam' && /^blocked/.test(e.outcome));
  assert.ok(blocked, 'the block event exists');
  const out = await cli('undo', String(blocked.id));
  assert.match(out, /unblocked|marked not spam/);
  assert.deepEqual(byId(mock.actions(), 't-scam').at(-1), 'unblock');
  assert.ok(mock.state().threads.find((t) => t.id === 't-scam' && !t.gone), 'the thread is back in the list');
  const undo = events().find((e) => e.thread_id === 't-scam' && e.rule === 'undo');
  assert.equal(undo.text, blocked.text, 'the result keeps the selected block preview after undo clears the verdict text');
});

test('act keeps a thread, and the next scan leaves it alone', async () => {
  const before = mock.actions().length;
  const out = await cli('act', 't-scam', 'keep');
  assert.match(out, /kept by you/);
  await cli('scan', '--include-seen', '--live');
  assert.equal(mock.actions().length, before, 'no new page actions after keep');
});

test('status describes the state', async () => {
  const out = await cli('status');
  assert.match(out, /mode full, live/);
  assert.match(out, /baseline:\s+done/);
});

test('a waiting MMS keeps its look count across scans and is judged on the third', async () => {
  // Look 1 was the first scan, look 2 the scan after "keep"; each is its own process.
  await cli('scan', '--live');
  const looks = events().filter((e) => e.thread_id === 't-mms-loading').map((e) => e.outcome);
  assert.ok(looks.includes('waiting for the message to finish loading (2/3)'), looks.join(' | '));
  assert.ok(!/waiting/.test(looks[0]), `third look judges it: ${looks[0]}`);
  const state = JSON.parse(fs.readFileSync(path.join(work, 'state', 'state.json'), 'utf8'));
  assert.deepEqual(state.newRetries ?? {}, {});
});

test('a harmless follow-up does not hide the pitch before it', async () => {
  // The first preview was judged spam, then a second message replaced the
  // preview before the block went through (the thread stays new).
  const file = path.join(work, 'state', 'state.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.verdicts['t-followup'] = { label: 'spam', byModel: true, score: 0.97, reason: 'scam', text: 'Claim now: your prize is waiting', time: Date.now(), version: 7 };
  fs.writeFileSync(file, JSON.stringify(data));
  const followUp = 'When would you be available for a quick call?';
  mock.reset([...threads, { id: 't-followup', name: '(555) 010-0777', snippet: followUp, timestamp: '3:20 PM', messages: [{ text: 'Claim now: your prize is waiting' }, { text: followUp }] }]);
  await cli('scan', '--live');
  assert.deepEqual(byId(mock.actions(), 't-followup'), ['block_report']);
  const asked = mock.llm().find((q) => q.text.includes(followUp));
  assert.match(asked?.text ?? '', /Claim now/, 'the earlier preview reached the classifier');
});

test('spam the page missed until after midnight is still judged as new; older unseen threads are not', async () => {
  // A watcher restarted after midnight sees yesterday's unseen text for the
  // first time: it is new mail. An unseen thread from weeks ago is history.
  mock.reset([
    { id: 't-late', name: '(555) 010-0888', snippet: 'Vote YES on Prop 9 and donate today!', timestamp: 'Yesterday', messages: [{ text: 'Vote YES on Prop 9 and donate today!' }] },
    ...threads,
    { id: 't-old', name: '(555) 010-0889', snippet: 'Vote YES on Prop 8 and donate!', timestamp: '9/25/24', messages: [{ text: 'Vote YES on Prop 8 and donate!' }] },
  ]);
  await cli('scan', '--live');
  assert.deepEqual(byId(mock.actions(), 't-late'), ['block_report']);
  assert.deepEqual(byId(mock.actions(), 't-old'), []);
});

test('your own message is checked once, not again after the page reloads', async () => {
  // Each CLI run is a fresh page, as after the runner's 20-minute reload.
  const own = () => events().filter((e) => e.thread_id === 't-own-invite').length;
  const before = own();
  assert.ok(before >= 1, 'the first scan checked it');
  await cli('scan', '--live');
  assert.equal(own(), before, 'the confirmation outlived the page');
  assert.deepEqual(byId(mock.actions(), 't-own-invite'), []);
});

test('sweep counts each deletion once whether the STOP reply succeeds or fails', async () => {
  const promo = threads.find((t) => t.id === 't-marketing');
  mock.reset([
    { ...promo, id: 't-promo' },
    { ...promo, id: 't-reply-failed', name: '22823', sendResult: { status: 'Failed' } },
  ]);
  await cliIn('backlog', 'scan'); // Establish the baseline before sweeping history.
  const summary = await cliIn('backlog', 'sweep');
  const log = events('backlog');
  assert.equal(log.find((e) => e.thread_id === 't-promo')?.outcome, 'deleted, replied STOP');
  assert.match(log.find((e) => e.thread_id === 't-reply-failed')?.outcome, /^deleted \(reply failed:/);
  assert.deepEqual(byId(mock.actions(), 't-promo'), ['send', 'trash']);
  assert.deepEqual(byId(mock.actions(), 't-reply-failed'), ['send', 'trash']);
  assert.match(summary, /acted on 2 of 2 spam and marketing threads/);
});
