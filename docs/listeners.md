# Listeners

A listener is a JSON or JS file in `~/.fourtheye/listeners`. The daemon picks up new, changed and deleted files without a restart.

## Fields

| Field | What it does |
|---|---|
| `source` / `sources` | Where events come from. Several sources merge into one listener |
| `when` | A plain rule: `eq`, `in`, `contains`, `startsWith`, `endsWith`, `regex`, `gt`/`lt`, `exists`, combined with `any`, `all`, `not` |
| `agent` | A model decides whether the event matters (`claude -p` by default, any command via `agent.command` or `FOURTHEYE_AGENT_CMD`) |
| `filter`, `transform` | Functions, in `.js` listeners |
| `batch` | Deliver signals together: `{ "window": "30m", "max": 25 }` |
| `until` | Stop at a date, or a duration after the listener was added (`7d`) |
| `do` | One action or a list |
| `limit` | Most deliveries allowed: `{ "perHour": 60, "perDay": 500 }`. Default 60 an hour |
| `alertAfter` | How long a source may fail before you hear about it (default 5 minutes) |
| `expectEvery` | Alert when no event arrives for this long, for streams that die without an error |
| `tenant` | Who the listener belongs to |

The cheap checks run first: the `when` rule, then the model, and only then the action. A rule that drops most events keeps the model bill small.

## Sources

| Type | For |
|---|---|
| `poll` | Pages and APIs that never push: job boards, prices, notices. It asks only whether something changed (ETag, Last-Modified), polls faster while a source changes and slower while it is quiet, and spaces requests per host. JSON lists, RSS/Atom, or a whole page. `auth: "github"` sends your GitHub token |
| `websocket` | WSS streams, with subscribe messages sent on connect |
| `sse` | Server-sent event streams, resumed with Last-Event-ID |
| `imap` | New email as it arrives (IMAP IDLE). The password comes from an environment variable (`passwordEnv`) or a command such as the macOS Keychain (`passwordCommand`), never the file |
| `github` | Your GitHub notifications, on any repo, as often as GitHub allows |
| `webhook` | Services that can call a URL: `POST /hooks/<id>`, with an optional shared secret |
| `command` | Any program; each line it prints is an event. Kafka through `kcat`, database changes through `pg_recvlogical` or Debezium, `tail -F` |
| `custom` | A source written as code: an async generator, inline or in a module |

A list sorted by date can show you old items as new: when newer entries leave a "newest 30" window, older ones slide back in. Add a rule on the item's own date, such as `"data.created_at": { "gt": "2026-12-10T00:00:00Z" }`.

When two sources report the same thing, such as an issue email and the issue in the API, `dedupe: { "from": "data.subject", "match": "regex" }` gives both the same key, so it is acted on once.

## Actions

`channel` (into an open Claude Code session), `command` (the payload on stdin, for example `claude -p`), `webhook`, `notify` (macOS), `log` and `tidegate` (start a [Tidegate](https://github.com/akshit9162/tidegate) agent run). Text fields take `{{data.subject}}` templates.

## Safety

An always-on agent costs whatever the world sends it, and an agent whose own actions cause new events can wake itself forever.

- When a listener reaches its `limit`, it pauses and alerts you instead of acting again. Resume it with `fourtheye resume <id>` once you know it isn't looping.
- An action with `"approve": true` waits for you. You get a notification; `fourtheye approvals` lists what is waiting, and `fourtheye approve <id>` or `fourtheye deny <id>` decides.
- A source that keeps failing raises an alert, and another when it recovers.
- On a first start, what a source already holds (the jobs already posted, the mail already in the inbox) is recorded and not acted on. Set `emitInitial: true` to act on it too.
