import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { Db } from '../src/db.js';
import { Store } from '../src/store.js';
import { sendRequest, startApi } from '../src/api.js';
import { DEFAULTS } from '../settings.js';

vm.runInThisContext(fs.readFileSync(new URL('../policy.js', import.meta.url), 'utf8'), { filename: 'policy.js' });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-msg-api-'));
const db = new Db(path.join(dir, 'state.db'));
const store = new Store(path.join(dir, 'state.json'));
const messageEvents = new EventEmitter();
const delivered = [];
const longText = `${'Full message 📨\n'.repeat(100)}final searchable tail`;
const page = {
  threads: { ok: true, threads: [{ id: 'a', name: 'Alex', snippet: 'hi', timestamp: '2:51 PM', msgTime: 1, unread: true }] },
  sendMessage: { ok: true, sent: { id: 'a', name: 'Alex', started: false, text: 'on my way' }, row: { label: 'sent' } },
  readMessages: { ok: true, thread: { id: 'a', name: 'Alex', channel: 'rcs', messages: [{ direction: 'in', sender: 'Alex', text: longText, images: 0, time: 1, status: null, encrypted: true }] } },
};
const server = await startApi({
  settings: { ...DEFAULTS, apiKey: 'k' }, port: 0, token: 'secret-token', db, store,
  backend: { stats: { calls: 0, failures: 0, ms: 0 } },
  health: async () => ({ ok: true }),
  deliver: async (msg) => (delivered.push(msg), page[msg.type]),
  messageEvents,
  policy: globalThis.MessagesPolicy,
  log: () => {},
});
const base = `http://127.0.0.1:${server.address().port}`;
const auth = { Authorization: 'Bearer secret-token' };
after(() => {
  server.closeAllConnections();
  server.close();
  db.close();
});

// What the runner does when the page reports a new message.
const arrive = (m) => messageEvents.emit('message', db.recordMessage(m));

test('recorded messages are queryable and need the token', async () => {
  arrive({ threadId: 'a', name: 'Alex', direction: 'in', text: 'Her phone is 555.010.0142' });
  arrive({ threadId: 'b', name: 'Sam', direction: 'out', text: 'see you' });
  assert.equal((await fetch(`${base}/api/messages`)).status, 401);
  const all = await (await fetch(`${base}/api/messages`, { headers: auth })).json();
  assert.deepEqual(all.map((m) => m.text), ['see you', 'Her phone is 555.010.0142']);
  const mine = await (await fetch(`${base}/api/messages?thread=a&q=phone`, { headers: auth })).json();
  assert.deepEqual(mine.map((m) => m.id), [1]);
  const forward = await (await fetch(`${base}/api/messages?after=1`, { headers: auth })).json();
  assert.deepEqual(forward.map((m) => m.id), [2]);
});

// Reads server-sent events until n "message" events have arrived.
async function readEvents(res, n) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const events = [];
  while (events.length < n) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const fields = Object.fromEntries(block.split('\n').filter((l) => !l.startsWith(':') && l.includes(': ')).map((l) => [l.slice(0, l.indexOf(': ')), l.slice(l.indexOf(': ') + 2)]));
      if (fields.event === 'message') events.push({ id: Number(fields.id), ...JSON.parse(fields.data) });
    }
  }
  await reader.cancel();
  return events;
}

test('the stream replays after a cursor, then pushes new messages as they arrive', async () => {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/messages/stream?after=1&direction=in`, { headers: auth, signal: ac.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/event-stream/);
  const got = readEvents(res, 1);
  // Message 2 is outgoing (filtered out); this one arrives live.
  setTimeout(() => {
    arrive({ threadId: 'b', name: 'Sam', direction: 'out', text: 'filtered' });
    arrive({ threadId: 'c', name: 'Jordan', direction: 'in', text: 'got it, thanks' });
  }, 50);
  const events = await got;
  ac.abort();
  assert.deepEqual(events.map((e) => [e.id, e.name, e.text]), [[4, 'Jordan', 'got it, thanks']]);
});

test('a reconnecting client resumes from Last-Event-ID without losing messages', async () => {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/messages/stream`, { headers: { ...auth, 'Last-Event-ID': '2' }, signal: ac.signal });
  const events = await readEvents(res, 2);
  ac.abort();
  assert.deepEqual(events.map((e) => e.id), [3, 4]);
});

function seedMessages(count, build) {
  db.db.exec('begin');
  try {
    for (let i = 0; i < count; i++) db.recordMessage(build(i));
    db.db.exec('commit');
  } catch (err) {
    db.db.exec('rollback');
    throw err;
  }
}

test('a client far behind gets the whole backlog before live messages', { timeout: 10000 }, async () => {
  const last = db.messages({ limit: 1 })[0].id;
  seedMessages(2105, (i) => ({ threadId: 'bulk', name: 'Bulk', direction: 'in', text: `n${i}` }));
  const ac = new AbortController();
  const res = await fetch(`${base}/api/messages/stream?after=${last}&thread=bulk`, { headers: auth, signal: ac.signal });
  const got = readEvents(res, 2106);
  setTimeout(() => arrive({ threadId: 'bulk', name: 'Bulk', direction: 'in', text: 'live' }), 50);
  const events = await got;
  ac.abort();
  assert.equal(events.length, 2106);
  assert.deepEqual([events[0].text, events[1104].text, events.at(-2).text, events.at(-1).text], ['n0', 'n1104', 'n2104', 'live']);
  assert.ok(events.every((e, i) => !i || e.id > events[i - 1].id), 'in order, no repeats');
});

test('during a long replay to a slow client, other requests are answered and a live message arrives once, in order', { timeout: 20000 }, async () => {
  const last = db.messages({ limit: 1 })[0].id;
  const filler = 'x'.repeat(480);
  seedMessages(6000, (i) => ({ threadId: 'slow', name: 'Slow', direction: 'in', text: `${i} ${filler}` }));
  const ac = new AbortController();
  // Nothing is read from this stream for a while: the server must wait.
  const res = await fetch(`${base}/api/messages/stream?after=${last}&thread=slow`, { headers: auth, signal: ac.signal });
  const started = Date.now();
  const other = await fetch(`${base}/api/messages?limit=1`, { headers: auth });
  assert.equal(other.status, 200);
  assert.ok(Date.now() - started < 2000, 'other requests are answered during the replay');
  arrive({ threadId: 'slow', name: 'Slow', direction: 'in', text: 'live during replay' });
  const events = await readEvents(res, 6001);
  ac.abort();
  assert.equal(events.length, 6001);
  assert.equal(events.at(-1).text, 'live during replay');
  assert.ok(events.every((e, i) => !i || e.id > events[i - 1].id), 'in order, no repeats');
});

test('threads and one conversation are read live from the page', async () => {
  const list = await (await fetch(`${base}/api/threads?q=ale&limit=5`, { headers: auth })).json();
  assert.equal(list[0].name, 'Alex');
  assert.deepEqual(delivered.at(-1), { type: 'threads', q: 'ale', limit: 5 });
  const thread = await (await fetch(`${base}/api/threads/a/messages?limit=20`, { headers: auth })).json();
  assert.equal(thread.channel, 'rcs');
  assert.equal(thread.messages[0].encrypted, true);
  assert.equal(thread.messages[0].text, longText);
  assert.deepEqual(delivered.at(-1), { type: 'readMessages', id: 'a', limit: 20 });
  page.readMessages = { ok: false, error: 'thread zz is not in the loaded conversation list' };
  assert.equal((await fetch(`${base}/api/threads/zz/messages`, { headers: auth })).status, 404);
  page.readMessages = { ok: false, error: 'a scan is running; try again shortly' };
  assert.equal((await fetch(`${base}/api/threads/a/messages`, { headers: auth })).status, 409);
});

test('a send is checked, then handed to the page', async () => {
  const post = (body, headers = auth) => fetch(`${base}/api/send`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post({ thread: 'a', text: 'x' }, {})).status, 401);
  const before = delivered.length;
  for (const bad of [{ thread: 'a' }, { thread: 'a', text: '   ' }, { text: 'hi' }, { thread: 'a', to: '5550100142', text: 'hi' }, { to: 'Alex', text: 'hi' }, { to: '12345', text: 'hi' }, { thread: 'a', text: 'x'.repeat(2001) }, { thread: 'a', text: 'two\nlines' }]) {
    assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal(delivered.length, before, 'nothing invalid reaches the page');
  const res = await post({ thread: 'a', text: ' on my way ' });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).sent.id, 'a');
  assert.deepEqual(delivered.at(-1), { type: 'sendMessage', thread: 'a', to: null, text: 'on my way' });
  await post({ to: '+1 (555) 010-0142', text: 'hi' });
  assert.deepEqual(delivered.at(-1), { type: 'sendMessage', thread: null, to: '+1 (555) 010-0142', text: 'hi' });
  page.sendMessage = { ok: false, error: 'thread zz is not in the loaded conversation list' };
  assert.equal((await post({ thread: 'zz', text: 'hi' })).status, 404);
  page.sendMessage = { ok: false, error: 'Message did not show as sent' };
  assert.equal((await post({ thread: 'a', text: 'hi' })).status, 409);
});

test('sendRequest accepts the usual ways of writing a number', () => {
  for (const to of ['+15550100142', '555-010-0142', '(555) 010-0142', '555.010.0142', '+44 20 7946 0958']) assert.equal(sendRequest({ to, text: 'x' }).to, to);
  assert.match(sendRequest({ to: '555-010-0142; rm', text: 'x' }).error, /phone number/);
});

test('GET, live feed and replay preserve message text beyond 500 characters', { timeout: 10000 }, async () => {
  const res = await fetch(`${base}/api/messages/stream?thread=long-text`, { headers: auth });
  const live = readEvents(res, 1);
  arrive({ threadId: 'long-text', name: 'Long text', direction: 'in', text: longText });
  const [event] = await live;
  assert.equal(event.text, longText);
  const rows = await (await fetch(`${base}/api/messages?thread=long-text&q=final%20searchable%20tail`, { headers: auth })).json();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, longText);
  const replay = await fetch(`${base}/api/messages/stream?thread=long-text&after=${event.id - 1}`, { headers: auth });
  assert.equal((await readEvents(replay, 1))[0].text, longText);
});
