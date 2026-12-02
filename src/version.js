import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const FULL_SHA = /^[0-9a-f]{40}$/;

// The full commit this code was built from. An image carries it in
// MESSAGES_CONTROL_REVISION (Dockerfile SOURCE_REVISION build argument), since
// it has no .git; a checkout asks git. null when neither knows.
export function sourceRevision(root, { env = process.env, git = execFileSync } = {}) {
  const baked = String(env.MESSAGES_CONTROL_REVISION ?? '').trim();
  if (FULL_SHA.test(baked)) return baked;
  try {
    const commit = String(git('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).trim();
    return FULL_SHA.test(commit) ? commit : null;
  } catch {
    // not a git checkout, or git is missing
    return null;
  }
}

// "messages-control 0.2.0 (c83570c)"; the commit is left out when neither
// the image nor a git checkout knows it.
export function versionText(root, { env = process.env, git = execFileSync } = {}) {
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const commit = sourceRevision(root, { env, git });
  return `messages-control ${version}${commit ? ` (${commit.slice(0, 7)})` : ''}`;
}
