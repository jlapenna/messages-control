import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { channels, notify, wanted } from '../src/notify.js';

const telegram = { notify: { telegram: { token: 't0k', chatId: '42' } } };

test('channels come from notify.telegram and notify.command', () => {
  assert.deepEqual(channels({}), []);
  assert.deepEqual(channels(telegram).map((c) => c.kind), ['telegram']);
  assert.deepEqual(channels({ notify: { command: 'x' } }).map((c) => c.kind), ['command']);
  assert.deepEqual(channels({ ...telegram, notify: { ...telegram.notify, command: 'y' } }).map((c) => c.kind), ['telegram', 'command']);
});

test('slack needs a token and a channel', () => {
  assert.deepEqual(channels({ notify: { slack: { token: 'x' } } }), []);
  assert.deepEqual(channels({ notify: { slack: { token: 'x', channel: 'C1' } } }).map((c) => c.kind), ['slack']);
});

test('slack text goes to chat.postMessage with the bot token', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => (calls.push({ url, init }), new Response('{"ok":true,"ts":"1.2"}'));
  const res = await notify({ notify: { slack: { token: 'xoxb-1', channel: 'C1' } } }, 'pairing-approval', 'tap the emoji', { fetchImpl });
  assert.deepEqual(res, [true]);
  assert.equal(calls[0].url, 'https://slack.com/api/chat.postMessage');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer xoxb-1');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.channel, 'C1');
  assert.equal(body.text, '*Messages Control \u2014 pairing-approval*\ntap the emoji');
});

test('a slack ok:false answer is a failed notification, not a thrown error', async () => {
  const fetchImpl = async () => new Response('{"ok":false,"error":"not_in_channel"}');
  const warn = console.warn;
  console.warn = () => {};
  try {
    const res = await notify({ notify: { slack: { token: 'xoxb-1', channel: 'C1' } } }, 'digest', 'today', { fetchImpl });
    assert.deepEqual(res, [false]);
  } finally {
    console.warn = warn;
  }
});

test('events can be limited', () => {
  assert.equal(wanted({}, 'action'), true);
  assert.equal(wanted({ notify: { events: ['digest'] } }, 'action'), false);
  assert.equal(wanted({ notify: { events: ['digest'] } }, 'digest'), true);
});

test('operational faults are never notifications, even when listed', () => {
  for (const event of ['unpaired', 'llm-failing', 'crash', 'browser-closed']) {
    assert.equal(wanted({}, event), false);
    assert.equal(wanted({ notify: { events: [event] } }, event), false);
  }
});

test('telegram text goes to sendMessage as JSON', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => (calls.push({ url, init }), new Response('{"ok":true}'));
  const res = await notify(telegram, 'action', 'blocked +1', { fetchImpl });
  assert.deepEqual(res, [true]);
  assert.equal(calls[0].url, 'https://api.telegram.org/bott0k/sendMessage');
  assert.deepEqual(JSON.parse(calls[0].init.body), { chat_id: '42', text: 'blocked +1', disable_web_page_preview: true });
});

test('a photo goes to sendPhoto as multipart with a caption', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mc-n-')), 'emoji.png');
  fs.writeFileSync(file, 'png');
  const calls = [];
  const fetchImpl = async (url, init) => (calls.push({ url, init }), new Response('{"ok":true}'));
  await notify(telegram, 'pairing-approval', 'tap 590', { photo: file, fetchImpl });
  assert.equal(calls[0].url, 'https://api.telegram.org/bott0k/sendPhoto');
  assert.ok(calls[0].init.body instanceof FormData);
  assert.equal(calls[0].init.body.get('caption'), 'tap 590');
  assert.equal(calls[0].init.body.get('photo').name, 'emoji.png');
});

test('a failing channel is reported, not thrown, and the event filter is honoured', async () => {
  const fetchImpl = async () => new Response('nope', { status: 500 });
  assert.deepEqual(await notify(telegram, 'action', 'x', { fetchImpl }), [false]);
  assert.deepEqual(await notify({ ...telegram, notify: { ...telegram.notify, events: [] } }, 'action', 'x', { fetchImpl }), []);
});

test('command channel awaits completion and passes MC_EVENT, MC_MESSAGE and MC_PHOTO', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-cmd-'));
  const out = path.join(dir, 'receipt.json');
  const script = path.join(dir, 'write.mjs');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';
setTimeout(() => {
  fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({
    event: process.env.MC_EVENT,
    message: process.env.MC_MESSAGE,
    photo: process.env.MC_PHOTO,
  }));
}, 80);
`,
  );
  const res = await notify({ notify: { command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}` } }, 'digest', 'daily summary', { photo: '/tmp/p.png' });
  assert.deepEqual(res, [true]);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), {
    event: 'digest',
    message: 'daily summary',
    photo: '/tmp/p.png',
  });
});

test('command channel reports non-zero exit and timeout as false without throwing', async () => {
  const failed = await notify({ notify: { command: 'echo boom >&2; exit 2' } }, 'digest', 'x');
  assert.deepEqual(failed, [false]);
  const timedOut = await notify({ notify: { command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 10000)"` } }, 'digest', 'x', { commandTimeoutMs: 100 });
  assert.deepEqual(timedOut, [false]);
});
