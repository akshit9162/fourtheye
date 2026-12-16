# Security

Report a vulnerability through [GitHub's private reporting](https://github.com/akshit9162/fourtheye/security/advisories/new),
not a public issue.

fourtheye runs commands that listener files name, and the HTTP API on `127.0.0.1:7457` can add listeners.
Without `FOURTHEYE_TOKEN`, the API refuses requests that come from a web page or name another host, but any program
on the machine can use it. Set `FOURTHEYE_TOKEN` if one of those is untrusted.
