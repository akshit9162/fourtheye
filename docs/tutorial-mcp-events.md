# Tutorial: wake an agent when an MCP server says something happened

Most agents wait for someone to type. This tutorial sets up one that waits for an event instead: a CI build fails, an MCP server reports it through the [MCP Events extension](https://github.com/modelcontextprotocol/ext-events), and fourtheye wakes Claude Code to look at it. Builds that pass are ignored, and nothing runs without your approval.

![The tutorial's listener in `fourtheye try`: three builds arrive, the failed one matches](tutorial-mcp-events.gif)

It takes about ten minutes. You need Node 22 or later, and Claude Code if you want the last step to run a real agent.

## 1. Install fourtheye

```sh
git clone https://github.com/akshit9162/fourtheye && cd fourtheye && npm install
alias fourtheye="node $PWD/src/cli.js"
```

The example files used here are in the repository; the npm package will carry them from the next release.

## 2. The event source

[`listeners/examples/ci-events-server.js`](../listeners/examples/ci-events-server.js) is a small MCP server, about 60 lines, that speaks the Events extension over stdio. It has one event type, `build.finished`, and finishes a build every three seconds. Every third build fails.

Three parts of the extension are all it needs:

- **Discovery.** `server/discover` lists `io.modelcontextprotocol/events` under the server's extensions, which is how a client knows it can subscribe.
- **`events/list`.** Names the event type, says how it can be delivered (`push`), and describes its payload: a build number, a branch and a status.
- **Push delivery.** The client sends one `events/stream` request. The server answers with `notifications/events/active`, then one `notifications/events/event` per build, each with a cursor. A client that reconnects with its last cursor gets the builds it missed.

A real server, such as your CI system's MCP server, would do the same over Streamable HTTP. The listener below only changes in one line.

## 3. The listener

[`listeners/examples/ci-failed-build.json`](../listeners/examples/ci-failed-build.json):

```json
{
  "id": "ci-failed-build",
  "source": {
    "type": "mcp-events",
    "command": "node listeners/examples/ci-events-server.js",
    "event": "build.finished",
    "mode": "push"
  },
  "when": { "data.data.status": { "eq": "failed" } },
  "limit": { "perHour": 6 },
  "until": "1d",
  "do": {
    "type": "command",
    "run": "claude -p 'A CI build failed. The event is on stdin. Say in one line what you would check first.'",
    "approve": true
  }
}
```

Each part answers a question an always-on agent has to settle:

| Field | The question |
| --- | --- |
| `source` | Where do events come from? Here, the server's `build.finished` events, pushed over stdio. |
| `when` | Which events matter? Only failed builds. The rule runs before anything else, so passed builds cost nothing. |
| `limit` | How often may the agent be woken? At most six times an hour. Hitting the limit pauses the listener instead of letting it loop. |
| `until` | When does this stop on its own? After a day. Listeners that never expire are how forgotten agents keep running. |
| `do` | What happens? Claude Code gets the event on stdin. `approve: true` holds each run until you say yes. |

## 4. Try it without running anything

```sh
fourtheye try listeners/examples/ci-failed-build.json 11
```

`try` runs the listener on its own for 11 seconds and prints what it would act on, without running the action:

```
trying ci-failed-build for 11s (actions replaced by log; shows what the sources already hold)
[ci-failed-build] {"eventId":"build-3","name":"build.finished",...,"data":{"build":3,"branch":"main","status":"failed",...},"cursor":"3"}
```

Its summary shows three events and one signal: builds 1 and 2 passed and were dropped by the rule, and build 3 failed.

## 5. Run it for real

Start the daemon, then add the listener:

```sh
fourtheye run &
fourtheye add listeners/examples/ci-failed-build.json
```

When a build fails, the action waits for you:

```sh
fourtheye approvals          # the held run, with the event that caused it
fourtheye approve <id>       # Claude Code starts, with the event on stdin
```

`fourtheye status` shows each listener's counts, and `fourtheye recent ci-failed-build` shows what arrived and what happened to it. `fourtheye rm ci-failed-build` stops it.

## 6. Point it at a real server

Replace `command` with the server's URL and, if it needs one, the variable that holds its token:

```json
"source": {
  "type": "mcp-events",
  "url": "https://ci.example.com/mcp",
  "bearerEnv": "CI_MCP_TOKEN",
  "event": "build.finished"
}
```

Leave out `mode` and the listener uses push when the event type offers it, or webhook when you give a `callbackUrl` and the type offers that. Set `mode` to `poll`, or to `webhook` for delivery to fourtheye's `/hooks/<listener id>`, when it doesn't. The listener keeps the server's cursor, so after a restart the server replays what was missed, and a build reported twice is acted on once. See [MCP events](listeners.md#mcp-events) for every field.

## What to take from it

The Events extension tells a client that something happened. It deliberately leaves the rest to the client: whether the event matters, how often an agent may be woken, when a subscription ends, and whether a person approves what the agent does next. Those choices are what keep an always-on agent useful rather than noisy, and in this listener each of them is one line you can read.
