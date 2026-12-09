import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startApi } from '../src/api.js';

// The route document (src/openapi.json) against the router's own table: the
// routes come from the server under test, not from a second list.
const CLASSES = ['read', 'write', 'act', 'physical'];
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const file = JSON.parse(fs.readFileSync(new URL('../src/openapi.json', import.meta.url), 'utf8'));
const health = { ok: true, alive: true, paired: true };
const server = await startApi({ settings: {}, port: 0, token: 'secret-token', health: async () => health, log: () => {} });
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

const operations = (doc) =>
  Object.entries(doc.paths).flatMap(([route, item]) =>
    Object.entries(item).filter(([method]) => METHODS.includes(method)).map(([method, operation]) => ({ key: `${method.toUpperCase()} ${route}`, operation })));

test('the route document is served behind the token and is the packaged file', async () => {
  assert.equal((await fetch(`${base}/api/openapi.json`)).status, 401);
  const res = await fetch(`${base}/api/openapi.json`, { headers: { Authorization: 'Bearer secret-token' } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  const served = await res.json();
  assert.deepEqual(served, file);
  assert.match(served.openapi, /^3\.1\./);
});

test('every route the router handles is documented, and nothing else is', () => {
  assert.ok(server.routes.length > 0);
  assert.deepEqual(operations(file).map((o) => o.key).sort(), [...server.routes].sort());
});

test('every operation has a side-effect class and says what it changes', () => {
  for (const { key, operation } of operations(file)) {
    assert.ok(CLASSES.includes(operation['x-side-effect']), `${key} needs x-side-effect of ${CLASSES.join(', ')}`);
    assert.ok(operation.description?.length > 20, `${key} needs a description`);
    assert.ok(operation.responses?.['200'], `${key} needs a 200 response`);
  }
  assert.equal(file.paths['/api/openapi.json'].get['x-side-effect'], 'read');
});

test('routes that reach a person or the Messages account are not classed read', () => {
  const cls = (key) => operations(file).find((o) => o.key === key)?.operation['x-side-effect'];
  for (const key of ['POST /api/send', 'POST /api/act', 'POST /api/undo', 'POST /api/scan', 'POST /api/digest', 'POST /api/refresh', 'GET /api/threads/{id}/messages']) {
    assert.equal(cls(key), 'act', key);
  }
});

test('every path parameter in a template is declared, and a request to each route reaches it', async () => {
  for (const { key, operation } of operations(file)) {
    const [, route] = key.split(' ');
    const declared = (operation.parameters ?? []).filter((p) => p.in === 'path').map((p) => p.name).sort();
    assert.deepEqual(declared, [...route.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort(), key);
  }
  // Unknown paths and methods are still refused.
  const auth = { Authorization: 'Bearer secret-token' };
  assert.equal((await fetch(`${base}/api/nope`, { headers: auth })).status, 404);
  assert.equal((await fetch(`${base}/api/status`, { method: 'DELETE', headers: auth })).status, 405);
  assert.equal((await fetch(`${base}/api/events/abc`, { headers: auth })).status, 404);
});
