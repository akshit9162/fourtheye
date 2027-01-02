# Events straight into a Claude Code session

Give an action `"type": "channel"` and its events arrive in an open Claude Code session as they happen, and Claude acts on them without you typing anything. Events that come while no session is open wait (up to 100) for the next one.

Add the server to the project's `.mcp.json` with `--channel`, then start Claude Code with the development flag (channels are a research preview, and custom ones need it):

```json
{ "mcpServers": { "fourtheye": { "command": "fourtheye", "args": ["mcp", "--channel"] } } }
```

```sh
claude --dangerously-load-development-channels server:fourtheye
```

Claude Code can also [subscribe to a listener as an MCP event](listeners.md#let-an-mcp-client-subscribe), which needs no development flag.

Channels need an interactive session; `claude -p` ignores the flag.

A session keeps the fourtheye version it started with. If the daemon refuses its event stream, for example after an upgrade that began asking for a token, the session gets one `<channel source="fourtheye" problem="refused">` message saying so. Reconnect fourtheye with `/mcp`, or restart the session.

The same operations are on a local HTTP API at `127.0.0.1:7457`, for agents that don't speak MCP. Send the token in `~/.fourtheye/token` as a bearer token, or choose your own with `FOURTHEYE_TOKEN`.
