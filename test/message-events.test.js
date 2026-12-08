import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

// message-events.js is a page script: run it against a stand-in list and
// stand-in chrome.* and drive its debounced check by hand.
const state = { threads: [], list: true, stored: {}, sent: [], answer: () => ({ ok: true }) };
let observed = null;
const timers = [];
const sandbox = {
  console: { warn: () => {} },
  Date,
  Promise,
  document: { querySelector: () => (state.list ? { isConnected: true } : null), body: {} },
  MutationObserver: class {
    constructor(fn) { observed = fn; }
    observe() {}
    disconnect() {}
  },
  setInterval: () => 0,
  setTimeout: (fn) => (timers.push(fn), timers.length),
  clearTimeout: () => {},
  chrome: {
    runtime: {
      sendMessage: async (msg) => (state.sent.push(msg.event), state.answer(msg.event)),
      onMessage: { addListener: () => {} },
    },
    storage: { local: { get: async (k) => ({ [k]: state.stored[k] }), set: async (items) => Object.assign(state.stored, structuredClone(items)) } },
  },
  MessagesDom: { listThreads: () => state.threads, loadAllThreads: async () => {}, readMessages: async () => ({}), sendText: async () => {}, sendToNumber: async () => ({}), waitFor: async () => true },
};
sandbox.globalThis = sandbox;
vm.runInNewContext(fs.readFileSync(new URL('../message-events.js', import.meta.url), 'utf8'), sandbox);

// The list changed: run the check the observer schedules.
async function change() {
  observed([]);
  await timers.at(-1)();
}
const thread = (id, snippet) => ({ id, name: id, snippet, unread: false, timestamp: 'Now', msgTime: 1, recent: true });

test('a list not loaded yet is not a completed check; a loaded empty one is', async () => {
  state.list = false;
  await change();
  assert.equal(sandbox.MessagesControlChecks ?? 0, 0);
  state.list = true;
  await change();
  assert.equal(sandbox.MessagesControlChecks, 1, 'an empty inbox has been looked at');
  assert.equal(sandbox.MessagesControlRecording, false);
});

test('a preview becomes known only once its event is recorded', async () => {
  state.threads = [thread('a', 'hello')];
  await change(); // the first look is history
  assert.deepEqual(state.sent, []);
  state.threads = [thread('a', 'are you there?')];
  state.answer = () => ({ ok: false, error: 'database is locked' });
  await change();
  assert.equal(state.sent.length, 1);
  assert.equal(state.stored.messageSnapshot.a, 'hello', 'a failed write leaves the preview unknown');
  assert.equal(sandbox.MessagesControlChecks, 0, 'and the check unfinished, so a refresh does not answer yet');
  state.answer = () => ({ ok: true });
  await change();
  assert.deepEqual(state.sent.map((e) => e.text), ['are you there?', 'are you there?'], 'the next check reports it again');
  assert.equal(state.stored.messageSnapshot.a, 'are you there?');
  assert.equal(sandbox.MessagesControlChecks, 1);
  await change();
  assert.equal(state.sent.length, 2, 'once recorded it is not reported again');
});

test('the event is sent before the preview is remembered', async () => {
  state.threads = [thread('a', 'one more')];
  let knownWhenSent;
  state.answer = () => ((knownWhenSent = state.stored.messageSnapshot.a), { ok: true });
  await change();
  assert.equal(knownWhenSent, 'are you there?', 'a reload during the write reports the text again, it does not lose it');
  assert.equal(state.stored.messageSnapshot.a, 'one more');
});
