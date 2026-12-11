# Changelog

## Unreleased

- New source `mcp-events`: subscribes to events from any MCP server that offers the Events extension
  (`io.modelcontextprotocol/events`), by push or poll, over Streamable HTTP or stdio. It resumes from
  the server's cursor after a restart and tells the agent when the server skipped events.
- `mcp-events` webhook mode: the server POSTs events to the daemon's `/hooks/<id>` through a public
  https URL (a tunnel). Checks Standard Webhooks signatures, answers the verification challenge,
  and renews the subscription before it expires.

## 0.1.0 (2026-12-10)

- Listeners watch job boards, APIs, feeds, websockets, SSE streams, email (IMAP IDLE), GitHub
  notifications, webhooks and any command, and wake an agent when something matches.
- An agent adds and removes its own listeners over MCP (seven tools) or a local HTTP API.
- Events can arrive in an open Claude Code session as they happen, and wait for the next session when none is open.
- A listener pauses and alerts you when it reaches its rate limit, so a looping agent stops.
- Actions marked `approve: true` wait for you to approve or deny them.
- `fourtheye recent` shows each recent event and what happened to it.
- The same issue seen by email and by the API is acted on once.
