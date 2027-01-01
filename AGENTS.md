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
- Every listener has a `limit` (default 20 an hour). Reaching it pauses the listener and alerts; never act past it. What it can't act on is held, not dropped.
- Every route but `/hooks` needs the API token. With `FOURTHEYE_SHARE=1` the sign-in pages in `src/connections.js` are open too, and an app that signed in can use `/mcp` only. A Host header or a loopback address doesn't prove who is asking: a proxy can set both.
- `approve: true` actions wait for a person. Nothing in code may decide them. The same goes for listeners an agent asks for and apps that want to connect: no MCP tool may approve those. What a person allowed an agent in advance (`src/allow.js`) is the one exception, and only the person's own command line can allow it.
- An agent's test or replay runs without a yes, so it must never run code or send a secret (`runsCode`, `sendsSecret`).
- On first start a source records what it already holds and does not act on it, unless `emitInitial: true`.
- An event is saved before it counts as heard, and stays saved until something came of it. A crash at any moment must not lose one.
- Anything sent to an address someone else gave goes through `src/safe-post.js`.
- Channel `meta` keys carry identifiers only (listener, source, key, count), never event text.
- A new listener field goes in `src/listener.js` and in the table in `docs/listeners.md`.
