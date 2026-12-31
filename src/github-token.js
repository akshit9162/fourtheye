/** The GitHub token for API calls: $GITHUB_TOKEN, else `gh auth token`. Cached. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
let cached;

export async function githubToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  cached ??= run('gh', ['auth', 'token']).then(({ stdout }) => stdout.trim()).catch(() => {
    cached = undefined; // so signing in later works without a restart
    throw new Error('no GitHub token: run "gh auth login", or set GITHUB_TOKEN where fourtheye runs');
  });
  return cached;
}
