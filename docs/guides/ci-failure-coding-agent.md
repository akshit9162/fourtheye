# Run Claude Code or Codex when CI fails

[fourtheye](../../README.md) watches a repository's GitHub Actions runs and starts your coding agent on each failure. It works on repositories you don't own, because it needs no webhook.

1. Sign in with `gh auth login`, or set `GITHUB_TOKEN`.
2. Save this as `~/.fourtheye/listeners/ci-failed.json`:

   ```json
   {
     "id": "ci-failed",
     "use": "github-failed-runs",
     "with": { "repo": "you/your-repo" },
     "when": { "data.head_branch": "main" },
     "do": { "type": "command", "run": "claude -p 'A CI run failed. Its details are on stdin. Find the cause and write a summary.'", "cwd": "/path/to/your-repo" }
   }
   ```

3. Install and run it:

   ```sh
   npm install -g fourtheye
   fourtheye run
   ```

For Codex, use `codex exec '...'` in `run`. It checks every two minutes, and less often while nothing changes. Failures from before you started it are ignored.

To act on review comments and mentions as well, see [the GitHub notifications example](../../README.md#try-it-wake-your-coding-agent-when-a-pr-needs-it).
