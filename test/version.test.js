import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sourceRevision, versionText } from '../src/version.js';

const SHA = 'c83570c0123456789abcdef0123456789abcdef0';

const pkgDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-v-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '1.2.3' }));
  return dir;
};

test('version prints the package version and the short commit', () => {
  const git = (cmd, args) => {
    assert.equal(cmd, 'git');
    assert.deepEqual(args.slice(2), ['rev-parse', 'HEAD']);
    return `${SHA}\n`;
  };
  assert.equal(versionText(pkgDir(), { env: {}, git }), 'messages-control 1.2.3 (c83570c)');
});

test('version omits the commit outside a git checkout', () => {
  const git = () => {
    throw new Error('not a git repository');
  };
  assert.equal(versionText(pkgDir(), { env: {}, git }), 'messages-control 1.2.3');
  assert.equal(sourceRevision(pkgDir(), { env: {}, git }), null);
});

test('an image names its commit in MESSAGES_CONTROL_REVISION, ahead of git', () => {
  const git = () => {
    throw new Error('git must not be asked');
  };
  assert.equal(sourceRevision(pkgDir(), { env: { MESSAGES_CONTROL_REVISION: SHA }, git }), SHA);
  assert.equal(versionText(pkgDir(), { env: { MESSAGES_CONTROL_REVISION: SHA }, git }), 'messages-control 1.2.3 (c83570c)');
});

test('a malformed MESSAGES_CONTROL_REVISION falls back to git', () => {
  const git = () => `${SHA}\n`;
  assert.equal(sourceRevision(pkgDir(), { env: { MESSAGES_CONTROL_REVISION: 'unknown' }, git }), SHA);
});
