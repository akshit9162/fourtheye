# AGENTS.md

## Commands

```sh
npm install        # imapflow is optional; everything else is the Node standard library
npm test           # node --test test/*.test.js
node src/cli.js try listeners/examples/jobs-greenhouse.json 15   # see a listener work
```

## Rules

- No new runtime dependency. Sources, the HTTP API and the MCP server use the Node standard library.
- Secrets never go in listener files: `passwordEnv` or `passwordCommand`, `FOURTHEYE_TOKEN` from the environment.
- Every listener has a `limit` (default 60 an hour). Reaching it pauses the listener and alerts; never act past it.
- Every route but `/hooks` needs the API token. A Host header or a loopback address doesn't prove who is asking: a proxy can set both.
- `approve: true` actions wait for a person. Nothing in code may decide them.
- On first start a source records what it already holds and does not act on it, unless `emitInitial: true`.
- Channel `meta` keys carry identifiers only (listener, source, key, count), never event text.
- A new listener field goes in `src/listener.js` and in the table in `docs/listeners.md`.
