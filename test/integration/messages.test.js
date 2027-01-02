// End to end: the real `run` watcher, a real headless Chromium and the page
// driver against the mock page. A text arriving on the phone becomes a
// message event (API query and stream), including one that arrived while
// the watcher was down, a conversation reads back with its channel, and a
// text goes out to a thread or a phone number, from the API and the CLI.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CLI, createWatcherHarness, sleep, until } from './watcher-harness.mjs';

let h;
before(async () => {
  h = await createWatcherHarness();
});
after(async () => {
  await h?.close();
});

// Reads server-sent "message" events until one matches.
async function nextEvent(res, match) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error('stream ended');
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = block.split('\n').find((l) => l.startsWith('data: '));
        if (/^event: message$/m.test(block) && data) {
          const m = JSON.parse(data.slice(6));
          if (match(m)) return m;
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

test('the history is the baseline: nothing already listed is an event', async () => {
  assert.deepEqual(await (await h.api('/api/messages')).json(), []);
});

test('a reply from a saved contact arrives on the stream and in the query', async () => {
  const ac = new AbortController();
  const res = await h.api('/api/messages/stream', { signal: ac.signal });
  assert.equal(res.status, 200);
  const got = nextEvent(res, (m) => m.threadId === 't-rcs');
  h.mock.arrive('t-rcs', 'Her phone is 555.010.0142, or 555.010.0187.');
  const m = await Promise.race([got, sleep(30000).then(() => null)]);
  ac.abort();
  assert.ok(m, `no stream event (watcher output: ${h.watcher.output().slice(-800)})`);
  assert.equal(m.name, 'Alex Rivera');
  assert.equal(m.direction, 'in');
  assert.equal(m.text, 'Her phone is 555.010.0142, or 555.010.0187.');
  const rows = await (await h.api('/api/messages?thread=t-rcs')).json();
  assert.deepEqual(rows.map((r) => r.text), [m.text]);
});

test('a message sent from the phone is an outgoing event', async () => {
  h.mock.arrive('t-friend', 'see you at 6', { outgoing: true });
  const rows = await until(async () => {
    const r = await (await h.api('/api/messages?thread=t-friend')).json();
    return r.length ? r : null;
  }, 20000, 'the outgoing message');
  assert.deepEqual(rows.map((r) => [r.direction, r.text]), [['out', 'see you at 6']]);
});

test('a conversation reads back with its messages, channel and labels', async () => {
  const res = await h.api('/api/threads/t-rcs/messages');
  assert.equal(res.status, 200);
  const thread = await res.json();
  assert.equal(thread.channel, 'rcs');
  assert.deepEqual(thread.messages.map((x) => [x.direction, x.sender, x.text]), [
    ['out', 'You', 'Could you reply with their cell numbers?'],
    ['in', 'Alex Rivera', 'Her phone is 555.010.0142, or 555.010.0187.'],
  ]);
  assert.equal(thread.messages[0].status, 'delivered');
  assert.equal(thread.messages[0].time, new Date(2026, 9, 15, 14, 39).getTime());
  assert.equal(thread.messages[1].encrypted, true);
  const sms = await (await h.api('/api/threads/t-friend/messages')).json();
  assert.equal(sms.channel, 'sms');
  const list = await (await h.api('/api/threads?q=alex')).json();
  assert.deepEqual(list.map((t) => t.id), ['t-rcs']);
  assert.equal((await h.api('/api/threads/t-missing/messages')).status, 404);
});

test('a message that arrives while the watcher is down is recorded when it is back', async () => {
  await h.stopWatcher();
  h.mock.arrive('t-rcs', 'Can you send to Jordan’s phone please?');
  await h.startWatcher();
  const rows = await until(async () => {
    const r = await (await h.api('/api/messages?thread=t-rcs')).json();
    return r.length === 2 ? r : null;
  }, 30000, 'the missed message');
  assert.equal(rows[0].text, 'Can you send to Jordan’s phone please?');
});

test('a text sent to a thread goes out and comes back as an outgoing message', async () => {
  const res = await h.post('/api/send', { thread: 't-friend', text: 'running 5 late' });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.deepEqual([body.sent.id, body.sent.started, body.row.label], ['t-friend', false, 'sent']);
  assert.ok(h.mock.actions().some((a) => a.action === 'send' && a.id === 't-friend' && a.text === 'running 5 late'));
  await h.outgoing('t-friend', 'running 5 late');
  assert.equal((await h.post('/api/send', { thread: 't-nope', text: 'hi' })).status, 404);
  // A number the list shows as a thread's name is that thread, without "Start chat".
  const byNumber = await (await h.post('/api/send', { to: '+1 555.010.0300', text: 'same thread' })).json();
  assert.deepEqual([byNumber.sent?.id, byNumber.sent?.started], ['t-friend', false], JSON.stringify(byNumber));
});

test('late history, pending and failed bubbles never confirm a send or trigger a retry', async () => {
  const thread = h.mock.state().threads.find((t) => t.id === 't-friend');
  for (const result of [{ at: 'October 30, 2020 at 1:00 PM', status: 'Delivered' }, { status: 'Sending' }, { status: 'Failed' }]) {
    const text = `test ${result.status}`;
    thread.sendResult = result;
    const res = await h.post('/api/send', { thread: thread.id, text });
    delete thread.sendResult;
    assert.equal(res.status, 409);
    assert.equal((await res.json()).ok, false);
    assert.equal(h.mock.actions().filter((a) => a.action === 'send' && a.text === text).length, 1);
    const events = await (await h.api('/api/events')).json();
    assert.ok(!events.some((e) => e.label === 'sent' && e.outcome.includes(text)));
  }
});

test('sends that arrive together go out one at a time, each to its own thread', async () => {
  const [a, b] = await Promise.all([
    h.post('/api/send', { thread: 't-friend', text: 'first of two' }).then((r) => r.json()),
    h.post('/api/send', { thread: 't-rcs', text: 'second of two' }).then((r) => r.json()),
  ]);
  assert.deepEqual([a.ok, a.sent?.id, b.ok, b.sent?.id], [true, 't-friend', true, 't-rcs'], JSON.stringify([a, b]));
  // Either may reach the page first; each must land in its own thread.
  const sends = h.mock.actions().filter((x) => x.action === 'send' && /of two$/.test(x.text)).map((x) => [x.id, x.text]).sort();
  assert.deepEqual(sends, [['t-friend', 'first of two'], ['t-rcs', 'second of two']]);
});

test('a text to a new number starts a conversation', async () => {
  const res = await h.post('/api/send', { to: '+1 555-010-0163', text: 'This is the new number' });
  const body = await res.json();
  assert.equal(res.status, 200, `${JSON.stringify(body)} (watcher output: ${h.watcher.output().slice(-800)})`);
  assert.deepEqual([body.sent.id, body.sent.started], ['t-new-5550100163', true]);
  await h.outgoing('t-new-5550100163', 'This is the new number');
  const list = await (await h.api('/api/threads?limit=3')).json();
  assert.equal(list[0].id, 't-new-5550100163', 'listed at the top once written to');
});

test('a conversation that holds no message yet is not a message', async () => {
  // Opened elsewhere: listed with only its banner until a text arrives.
  const started = await fetch(`${h.mock.base}/__actions`, { method: 'POST', body: JSON.stringify({ action: 'start', to: '+1 555-010-0177' }) });
  const { id } = await started.json();
  await until(async () => ((await (await h.api('/api/threads?limit=3')).json()).some((t) => t.id === id) ? true : null), 20000, 'the new conversation listed');
  await sleep(1500); // past the watcher's check of the list
  h.mock.arrive(id, 'Who is this?');
  await until(async () => ((await (await h.api(`/api/messages?thread=${id}`)).json()).length ? true : null), 20000, 'the first message');
  await sleep(1000);
  const rows = await (await h.api(`/api/messages?thread=${id}`)).json();
  assert.deepEqual(rows.map((r) => [r.direction, r.text]), [['in', 'Who is this?']]);
  // A known conversation previews its banner while an MMS downloads; the
  // picture that replaces it is the message.
  h.mock.arrive(id, 'Texting with +1 555-010-0177 (SMS/MMS)');
  await sleep(1500);
  h.mock.arrive(id, 'Photo');
  const after = await until(async () => {
    const r = await (await h.api(`/api/messages?thread=${id}`)).json();
    return r.length >= 2 ? r : null;
  }, 20000, 'the picture');
  await sleep(1000);
  assert.deepEqual((await (await h.api(`/api/messages?thread=${id}`)).json()).map((r) => r.text), ['Photo', 'Who is this?'], JSON.stringify(after));
});

test('a saved contact\'s number lands in their conversation, and the CLI sends through the running watcher', async () => {
  const run = (args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [CLI, ...args, '--state-dir', path.join(h.work, 'state')], { env: h.env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (c) => (out += c));
      p.stderr.on('data', (c) => (out += c));
      p.on('exit', (code) => resolve({ code, out }));
    });
  const dry = await run(['send', '--to', '555.010.0142', 'not sent']);
  assert.notEqual(dry.code, 0);
  assert.match(dry.out, /--live/);
  const sent = await run(['send', '--to', '555.010.0142', 'Got', 'it,', 'thanks', '--live']);
  assert.equal(sent.code, 0, sent.out);
  assert.match(sent.out, /sent · Alex Rivera · sent "Got it, thanks"/);
  await h.outgoing('t-rcs', 'Got it, thanks');
  assert.ok(!h.mock.actions().some((a) => a.text === 'not sent'));
});

test("the page's own connection log reaches the status, from before the watcher arrived", async () => {
  const client = async () => (await (await h.api('/api/status')).json()).page.client;
  const first = await until(async () => ((await client()).tapped ? client() : null), 20000, 'the client log tapped');
  assert.equal(first.connected, true, JSON.stringify(first));
  assert.deepEqual(first.events, { listen: 1, bound: 1 }, 'lines logged while the page loaded are replayed');
  h.mock.clientLogs('Tachyon bind error occurred: 14');
  const down = await until(async () => ((await client()).connected === false ? client() : null), 20000, 'the connection reported down');
  assert.equal(down.last, 'error');
  h.mock.clientLogs('ReceiveMessages request id: r2, instanceId: 0');
  await until(async () => ((await client()).connected ? true : null), 20000, 'the connection reported back');
  // The phone ends an idle page's session: the watcher reloads it (not
  // within ten minutes of a load, so here it only reports the reason).
  h.mock.clientLogs('session:INACTIVE_LACK_OF_ACTIVITY');
  const ended = await until(async () => ((await client()).sessionEnded ? client() : null), 20000, 'the ended session reported');
  assert.equal(ended.session, 'INACTIVE_LACK_OF_ACTIVITY');
  h.mock.clientLogs('session:ACTIVE');
  await until(async () => ((await client()).sessionEnded === null && (await client()).session === 'ACTIVE' ? true : null), 20000, 'the session reported active again');
  const metrics = await (await h.api('/metrics')).text();
  assert.match(metrics, /^messages_control_page_client_events_total\{event="session_inactive_lack_of_activity"\} 1$/m);
  assert.match(metrics, /^messages_control_page_client_tapped 1$/m);
  assert.match(metrics, /^messages_control_page_client_connected 1$/m);
  assert.match(metrics, /^messages_control_page_client_events_total\{event="error"\} 1$/m);
});

test('a stalled sign-in reports its build and failed functional health without requesting approval', async () => {
  await h.stopWatcher();
  const commit = 'a'.repeat(40);
  await h.startWatcher({
    waitForBaseline: false,
    env: { ...h.env, MESSAGES_CONTROL_MESSAGES_URL: `${h.mock.url}welcome/`, MESSAGES_CONTROL_REVISION: commit },
  });
  const health = await (await h.api('/healthz')).json();
  assert.equal(health.commit, commit);
  assert.equal(health.pairing, true);
  await until(async () => (await (await h.api('/api/status')).json()).pairingStage === 'welcome', 15000, 'stalled welcome page');
  assert.doesNotMatch(h.watcher.output(), /Phone approval requested/);
  assert.equal(health.paired, false);
  assert.equal((await (await h.api('/api/status')).json()).ok, false);
  const metrics = await (await h.api('/metrics')).text();
  assert.match(metrics, /^messages_control_healthy 0$/m);
  assert.match(metrics, /^messages_control_paired 0$/m);
  assert.equal((await h.api('/api/scan', { method: 'POST', body: '{}' })).status, 503);
});
