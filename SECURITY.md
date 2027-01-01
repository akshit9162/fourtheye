# Security

Report a vulnerability through [GitHub's private reporting](https://github.com/akshit9162/fourtheye/security/advisories/new),
not a public issue.

fourtheye runs commands that listener files name, and the HTTP API on `127.0.0.1:7457` can add listeners. So the API
needs a token: `$FOURTHEYE_TOKEN`, or the one `fourtheye run` makes in `~/.fourtheye/token`, which only your account can read.
Any program you run as yourself can read it too.

Only `/hooks/<listener id>` is open without it, for services that send webhooks. Give a public address that path alone,
and give the listener a secret (`secretEnv`).

With `FOURTHEYE_SHARE=1`, apps elsewhere can sign in over OAuth to hear the events you offer. Each one waits until you
approve its code with the `fourtheye` command, gets a token for `/mcp` and nothing else, and can be ended with
`fourtheye disconnect`. Approve a code only if you opened the page that shows it.

A listener an agent asks for through the MCP server waits for your OK too. That stops a model that was talked into
something. It doesn't stop a program running as you, which could write the listener file itself.
