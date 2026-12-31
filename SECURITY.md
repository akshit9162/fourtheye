# Security

Report a vulnerability through [GitHub's private reporting](https://github.com/akshit9162/fourtheye/security/advisories/new),
not a public issue.

fourtheye runs commands that listener files name, and the HTTP API on `127.0.0.1:7457` can add listeners. So the API
needs a token: `$FOURTHEYE_TOKEN`, or the one `fourtheye run` makes in `~/.fourtheye/token`, which only your account can read.
Any program you run as yourself can read it too.

Only `/hooks/<listener id>` is open without it, for services that send webhooks. Give a public address that path alone,
and give the listener a secret (`secretEnv`).
