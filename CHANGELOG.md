# Changelog

## 0.1.2 (2026-12-16)

- **Security:** the local API refuses requests from web pages. Before this, with no `FOURTHEYE_TOKEN` set,
  a page open in a browser on the same machine could add a listener, and a listener can run commands.
  Upgrade and restart the daemon. Webhook deliveries to `/hooks` are not affected.
- A `poll` source without `items` fires every time the page changes. A page that went back to an earlier
  state (up, down, up, down) used to be taken for a repeat and dropped.
- New MCP tool `test_listener` (and `POST /test`): try a listener and see what it would send, before
  adding it. It saves nothing, runs no action, and says why a listener would send nothing.
- A failed action is retried instead of lost, with one alert, and keeps its place across a restart.
  Only the action that failed runs again. `command` actions are not retried unless they set `retry`,
  because they may have done part of their work. `webhook` and `tidegate` send an `Idempotency-Key`.
- `mcp-events` follows `notifications/events/list_changed`: it reads the event type again and sends the
  headers the new schema asks for.
- Sources restart with jitter, so a server restart doesn't bring every listener back at once.

## 0.1.1 (2026-12-12)

- `mcp-events` webhook mode keeps its signing secret across restarts, in the listener's state file,
  which is now readable only by you. A server signs each retry with the secret it had when it queued the
  delivery, so an event sent while the daemon was down was refused after a restart and lost when the
  server keeps no replay. Found testing against the Resource Events reference server.
- `mcp-events` webhook mode saves its cursor before handing an event to the listener. A stop during
  that hand-off used to save the previous position, so a restart resubscribed one event behind.

## 0.1.0 (2026-12-12, first npm release)

- New source `mcp-events`: subscribes to events from any MCP server that offers the Events extension
  (`io.modelcontextprotocol/events`), by push or poll, over Streamable HTTP or stdio. It resumes from
  the server's cursor after a restart and tells the agent when the server skipped events.
- `mcp-events` webhook mode: the server POSTs events to the daemon's `/hooks/<id>` through a public
  https URL (a tunnel). Checks Standard Webhooks signatures, answers the verification challenge,
  and renews the subscription before it expires.

- Listeners watch job boards, APIs, feeds, websockets, SSE streams, email (IMAP IDLE), GitHub
  notifications, webhooks and any command, and wake an agent when something matches.
- An agent adds and removes its own listeners over MCP (seven tools) or a local HTTP API.
- Events can arrive in an open Claude Code session as they happen, and wait for the next session when none is open.
- A listener pauses and alerts you when it reaches its rate limit, so a looping agent stops.
- Actions marked `approve: true` wait for you to approve or deny them.
- `fourtheye recent` shows each recent event and what happened to it.
- The same issue seen by email and by the API is acted on once.
