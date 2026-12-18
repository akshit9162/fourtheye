/**
 * Capture: a stray thought becomes a git worktree with an agent's first attempt
 * at it, started in the background so the person never leaves what they were
 * doing. The list of worktrees is the to-do list. The person hears back only
 * when an attempt fails.
 *
 *   fourtheye capture -C ~/code/app "quit button has too much right padding"
 *   { "type": "capture", "repo": "~/code/app", "text": "{{data.title}}" }   (an action)
 *
 * The agent runs `claude -p` by default; FOURTHEYE_CAPTURE_CMD swaps in any
 * command, which gets the prompt in $CAPTURE_PROMPT. It never commits or pushes.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const captureRoot = () => process.env.FOURTHEYE_CAPTURE_ROOT ?? path.join(homedir(), '.fourtheye', 'captures');

const DEFAULT_CMD = 'claude -p "$CAPTURE_PROMPT" --permission-mode acceptEdits --allowedTools ' +
  ['git diff:*', 'git status:*', 'npm test:*', 'npm run test:*', 'pytest:*', 'python3 -m pytest:*', 'cargo test:*', 'go test:*']
    .map((t) => `"Bash(${t})"`).join(' ');

export function slug(note, now = new Date()) {
  const words = note.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '');
  return `${words || 'note'}-${now.toISOString().slice(11, 19).replace(/:/g, '')}`;
}

export function capturePrompt(note, repoName) {
  return [
    `You are in a throwaway git worktree of ${repoName}. A note from the person, captured mid-focus: "${note}".`,
    'Take a first attempt: find the cause, make the smallest fix, and run the relevant tests.',
    'Then review your own diff: simplify, remove leftovers and dead code, and list any shortcut you took.',
    'Do not commit, push, or touch anything outside this worktree. If the note is unclear or too big, write what you found and a plan instead of guessing.',
    'End by writing CAPTURE.md with three lines: status (fixed / partial / plan-only), what changed, how to check it.',
  ].join('\n');
}

/** Make the worktree and start the agent in the background. Returns where it lives. */
export function startCapture({ note, repo, now = new Date() }) {
  if (!note?.trim()) throw new Error('capture needs a note');
  const top = execFileSync('git', ['-C', repo, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const name = path.basename(top);
  const s = slug(note, now);
  const dir = path.join(captureRoot(), `${name}-${s}`);
  mkdirSync(captureRoot(), { recursive: true });
  execFileSync('git', ['-C', top, 'worktree', 'add', '-q', '-b', `capture/${s}`, dir, 'HEAD']);
  const exclude = execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'], { encoding: 'utf8' }).trim();
  mkdirSync(path.dirname(exclude), { recursive: true });
  const old = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (!old.includes('.capture.')) writeFileSync(exclude, `${old}.capture.*\nCAPTURE.md\n`);
  writeFileSync(path.join(dir, '.capture.note'), `${note}\nrepo: ${top}\n`);

  const title = `capture failed: ${name}`.replace(/"/g, '');
  const script = [
    `(${process.env.FOURTHEYE_CAPTURE_CMD ?? DEFAULT_CMD}) > .capture.log 2>&1`,
    'if [ $? -eq 0 ]; then echo done > .capture.done; else echo failed > .capture.done;',
    process.platform === 'darwin' && !process.env.FOURTHEYE_NO_NOTIFY
      ? `osascript -e "display notification \\"$(head -c 80 .capture.note | tr -d '\\"')\\" with title \\"${title}\\"" >/dev/null 2>&1;`
      : '',
    'fi',
  ].join('\n');
  const child = spawn('/bin/sh', ['-c', script], {
    cwd: dir,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, CAPTURE_PROMPT: capturePrompt(note, name) },
  });
  child.unref();
  return { dir, branch: `capture/${s}` };
}

/** Every capture: running, done or failed, with its note. */
export function listCaptures() {
  const root = captureRoot();
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const dir = path.join(root, d.name);
      const read = (f) => (existsSync(path.join(dir, f)) ? readFileSync(path.join(dir, f), 'utf8') : '');
      return {
        name: d.name,
        dir,
        status: read('.capture.done').trim() || 'running',
        note: read('.capture.note').split('\n')[0],
        summary: read('CAPTURE.md').trim().split('\n').slice(-3).join(' | '),
      };
    });
}
