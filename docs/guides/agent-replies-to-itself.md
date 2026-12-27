# Stop an AI agent from replying to its own GitHub comments

An agent posts a comment. The comment comes back as an event, and the agent runs again. Left alone, this repeats until something runs out.

Ignoring the agent's account is the usual fix, and it fails when the agent posts with your account: your own comments are ignored too. Compare what was written instead of who wrote it. Record the id of each comment the agent posts, and drop an event only when it announces one of those.

[fourtheye](../../README.md) does this for Claude Code with one hook in `.claude/settings.json`:

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "Bash|mcp__.*", "hooks": [{ "type": "command", "command": "fourtheye wrote --hook" }] }
    ]
  }
}
```

From any other agent, record the link yourself:

```sh
fourtheye wrote "$(gh pr comment 7 --body 'Fixed in abc123')"
```

The event is dropped before a model is asked, so it costs nothing. Every listener also has a `limit`, 60 an hour unless you change it, which stops a loop that this check misses.

**Limits.** It covers comments, not pushes, labels or `gh pr review`. [Own writes](../listeners.md#own-writes) has the details. If you'd rather build it yourself, [writes.js](../../src/writes.js) is short.
