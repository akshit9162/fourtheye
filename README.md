# lookout

Listeners for AI agents. An agent says what it wants to hear about, from any source, and lookout turns those outside events into signals that start the agent.

Most agent platforms only offer an hourly cron job or a webhook plugin written for each integration. With lookout, an agent can add a listener while it runs: every new email, a batch across all your mailboxes, or one sender's mail for the next week only.

## What a listener is

A JSON or JS file in `~/.lookout/listeners`. The daemon picks up new, changed and deleted files without a restart.

```json
{
  "id": "acmecorp-this-week",
  "source": { "type": "imap", "host": "imap.gmail.com", "user": "you@gmail.com", "passwordEnv": "GMAIL_APP_PASSWORD" },
  "when": { "data.from": { "endsWith": "@acmecorp.com" } },
  "until": "7d",
  "do": { "type": "tidegate", "project": "inbox-agent", "agent": "handle" }
}
```

| Field | What it does |
|---|---|
| `source` / `sources` | Where events come from. Several sources merge into one listener |
| `when` | A plain rule: `eq`, `in`, `contains`, `startsWith`, `endsWith`, `regex`, `gt`/`lt`, `exists`, combined with `any`, `all`, `not` |
| `agent` | A model decides whether the event matters (`claude -p` by default, any command via `LOOKOUT_AGENT_CMD`) |
| `filter`, `transform` | Functions, in `.js` listeners |
| `batch` | Deliver signals together: `{ "window": "30m", "max": 25 }` |
| `until` | Stop at a date, or a duration after the listener was added (`7d`) |
| `do` | One action or a list |
| `tenant` | Who the listener belongs to |
| `alertAfter` | How long a source may fail before you hear about it (default 5 minutes) |
| `expectEvery` | Alert when no event arrives for this long, for streams that die without an error |

## Sources

| Type | For |
|---|---|
| `poll` | Pages and APIs that never push: job boards, prices, notices. It asks only whether something changed (ETag, Last-Modified), polls faster while a source changes and slower while it is quiet, and spaces requests per host. JSON lists, RSS/Atom, or a whole page |
| `websocket` | WSS streams, with subscribe messages sent on connect |
| `sse` | Server-sent event streams, resumed with Last-Event-ID |
| `imap` | New email as it arrives (IMAP IDLE). Needs `npm install imapflow` |
| `github` | Your GitHub notifications, on any repo, as often as GitHub allows |
| `webhook` | Services that can call a URL: `POST /hooks/<id>`, with an optional shared secret |
| `command` | Any program; each line it prints is an event. Kafka through `kcat`, database changes through `pg_recvlogical` or Debezium, `tail -F` |
| `custom` | A source written as code: an async generator, inline or in a module |

## Actions

`tidegate` (start an agent run), `command` (the payload on stdin, for example `claude -p`), `webhook`, `notify` (macOS) and `log`. Text fields take `{{data.subject}}` templates.

## Use it

```sh
node src/cli.js run                         # run every listener
node src/cli.js try listeners/examples/jobs-greenhouse.json 30   # try one, printing instead of acting
node src/cli.js status                      # health and counts per listener
node src/cli.js add my-listener.json        # add or replace while running
node src/cli.js rm my-listener
```

Agents can manage their own listeners over HTTP on `127.0.0.1:7457`: `GET /listeners`, `POST /listeners`, `DELETE /listeners/<id>`. Set `LOOKOUT_TOKEN` to require a bearer token.

On a first start, what a source already holds (the jobs already posted, the mail already in the inbox) is recorded and not acted on. Set `emitInitial: true` to act on it too.

Examples for each case are in [listeners/examples](listeners/examples).

## Tests

```sh
npm test
```

Node 22 or newer. No dependencies, except `imapflow` for email.

## License

Apache 2.0
