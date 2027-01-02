<img src="docs/images/logo.svg" alt="" width="160">

# fourtheye

[![test](https://github.com/akshit9162/fourtheye/actions/workflows/test.yml/badge.svg)](https://github.com/akshit9162/fourtheye/actions/workflows/test.yml) [![license](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE) ![dependencies](https://img.shields.io/badge/dependencies-none%20(imapflow%20optional)-brightgreen)

**Tell your agent what to watch for. It builds the listener, and wakes up when it happens.**

```sh
npm install -g fourtheye
fourtheye setup
```

`setup` keeps fourtheye running and connects it to Claude Code, Codex and Gemini CLI, whichever you have. Then open one and say what you want:

> When Stripe posts a design job, compare it with ~/cv.md and tell me if I should apply.

Your agent picks a listener, shows you what it would have caught and how often it would have woken you last week, and adds it
once you say yes. fourtheye keeps watching after the session closes, and no model runs until something matches.

It hears things that never send a webhook: an inbox, a calendar, a WhatsApp message on a Mac, a price, a web page, a new file, a reply that
never came. It takes webhooks too.

## Without an agent

See what a listener would have caught. Nothing runs and nothing is saved:

```sh
fourtheye try "$(npm root -g)/fourtheye/listeners/examples/jobs-greenhouse.json" 15
```

Or add one yourself. This one wakes Claude when a file lands in a folder:

```sh
mkdir -p ~/wake-test
fourtheye add '{
  "id": "first",
  "use": "new-file",
  "with": { "path": "~/wake-test" },
  "do": { "type": "command", "run": "claude -p --safe-mode --model haiku \"A file just arrived; the event is on stdin. Name it in one short sentence.\"" }
}'
echo hi > ~/wake-test/hello.txt
```

A few seconds later, `fourtheye recent` shows the file and what Claude said. (`--safe-mode` starts Claude without your plugins
and hooks, which is quicker.)

| | |
|---|---|
| Install | `npm install -g fourtheye`, then `fourtheye setup` (`--undo` takes it back) |
| Needs | Node 22+. No dependencies; `imapflow` only if you watch email |
| Status | Early (0.x). Runs on your machine as a daemon. No hosted version |
| Examples | [listeners/examples](listeners/examples): job boards, GitHub, email, Kafka, a custom source |

## Start a Claude routine when an email arrives

A [Claude routine](https://code.claude.com/docs/en/routines) runs on a schedule, once an hour at most, on GitHub events, or when an API call starts it.
Outlook can't call it directly, so people host a small relay in between. With fourtheye, this file replaces the relay:

```json
{
  "id": "outlook-junk",
  "use": "outlook-email",
  "with": { "folder": "junkemail" },
  "batch": { "window": "5m" },
  "do": { "type": "agent", "service": "claude", "agent": "trig_..." }
}
```

It checks the folder every 20 seconds and needs no public address. Setup: [Outlook](docs/listeners.md#outlook) and
[agents in the cloud](docs/listeners.md#start-an-agent-in-the-cloud). For Gmail, use the `email` entry; for Jira, Shopify and others that
sign their webhooks, `signed-webhook`, which does need a public address.

## Subscribe to a folder, an inbox or an app from Claude Code

A folder on your laptop can't send a webhook. This listener offers new files in it as an [MCP Event](docs/listeners.md#let-an-mcp-client-subscribe):

```json
{
  "id": "client-notes",
  "use": "new-file",
  "with": { "path": "~/Documents/client-notes" },
  "do": { "type": "event", "description": "A new note from a client" }
}
```

After `fourtheye setup`, start Claude Code with MCP events on (they're in beta there):

```sh
CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1 claude
```

Say "Subscribe to client-notes and tell me what each note says", and approve it. When a file lands, Claude wakes up and reads it.
Any other listener works the same way: email, a price, a calendar, a WhatsApp notification on a Mac.

## Guides

- [Start a Claude routine when an Outlook email arrives](docs/guides/outlook-email-claude-routine.md)
- [Run Claude Code when a Gmail email arrives](docs/guides/gmail-email-claude.md)
- [Wake ChatGPT from an email, a file or a price](docs/guides/chatgpt-events.md)
- [Start a Claude routine from a Jira issue](docs/guides/jira-issue-claude-routine.md)
- [Run Claude Code or Codex when CI fails](docs/guides/ci-failure-coding-agent.md)
- [Wake an AI agent when your app or bot reports an error](docs/guides/website-error-agent.md)
- [Stop an AI agent from replying to its own GitHub comments](docs/guides/agent-replies-to-itself.md)

## The problem

- **Agents only see the world when someone asks.** Between prompts, nothing reaches them.
- **Platform triggers are slow and fixed.** An hourly cron, or app triggers that poll every 15 minutes, set up by a person in advance.
- **The agent can't decide what to watch.** "Tell me when anyone from acme.com emails this week" needs a person to wire it.
- **Always-on costs money.** An agent woken by every event, or by its own actions, runs up a bill or loops forever.
- **The author doesn't tell you who acted.** An agent usually posts with your account. Ignore that account and you lose your own comments; don't, and the agent answers itself.

**Monitoring your own sites:** a `synthetic` source runs Playwright journeys on a schedule and fires once when one starts failing (with screenshot, trace and video) and once when it recovers; `POST /hooks/<id>` re-checks on demand after a fix. `rum/` adds real-user signals (errors, dead and rage clicks, poor Web Vitals) through a tiny collector. See [docs/monitoring.md](docs/monitoring.md).

## What it does

<table>
<tr>
<td width="33%" valign="top">

### Watches
- **16 source types**: poll, websocket, SSE, IMAP, Outlook, calendar, folder, Mac app notifications, GitHub, webhook, synthetic, [any MCP server](docs/listeners.md#any-mcp-server), [MCP events](docs/listeners.md#mcp-events), [MCP Events webhooks for other clients](docs/listeners.md#receiving-for-other-clients), command, custom
- New email in **seconds** over IMAP IDLE
- Polls ask **only whether something changed**, faster while a source is busy
- **Dedupe** across sources: an email and an API item about one issue act once

</td>
<td width="33%" valign="top">

### Decides
- **Drops the agent's own comments** when they come back as events, [without dropping yours](docs/listeners.md#own-writes)
- A plain **`when` rule** first, then optionally a **model** (`claude -p` or any command)
- **Batches** signals: `{ "window": "30m", "max": 25 }`
- **`quiet`** hours: one wake in the morning instead of ten at night
- **`recheck: "5m"`** looks again before waking anyone, and [drops what cleared by itself](docs/listeners.md#what-clears-by-itself)
- **`until`**: a listener can expire (`7d`)
- The agent **adds its own listeners** over MCP, once you say yes, or [by itself within limits you set](docs/listeners.md#agents-that-run-for-days)

</td>
<td width="33%" valign="top">

### Acts, within limits
- Starts a [Claude routine, ChatGPT workspace agent or Gemini agent](docs/listeners.md#start-an-agent-in-the-cloud)
- Or offers it as an **MCP Event** that Claude Code, [ChatGPT](docs/guides/chatgpt-events.md) or any app that supports them can subscribe to
- Or sends to an open **Claude Code session** (channel), a command, a webhook (signed as Standard Webhooks if you like), Redis Streams, NATS, a notification, or a [Tidegate](https://github.com/akshit9162/tidegate) run
- **Rate limit** per listener; reaching it pauses and alerts you, and what comes meanwhile is held
- **`notice: true`** tells the agent that something came, not what it says, so [a stranger's message can't instruct it](docs/listeners.md#wake-without-the-content)
- **`approve: true`** holds an action for you
- **Retries** a failed action, across restarts, without repeating the ones that worked
- **Recent events** with what happened to each

</td>
</tr>
</table>

## Wake your coding agent when a PR needs it

[github-pull-requests.json](listeners/examples/github-pull-requests.json) reads your
GitHub notifications (token from `GITHUB_TOKEN`, else `gh auth token`), groups 30 seconds of them, and
runs Claude Code on each pull request with failing CI or a new review comment.

```sh
mkdir -p ~/.fourtheye/listeners
cp "$(npm root -g)/fourtheye/listeners/examples/github-pull-requests.json" ~/.fourtheye/listeners/
fourtheye run                     # runs every listener in ~/.fourtheye/listeners
```

## Works with GitHub

The `github` source reads the [notifications API](https://docs.github.com/en/rest/activity/notifications)
for the signed-in user: review comments, CI results, mentions and assignments, on any repository,
including ones you don't own, where you can't add a webhook.

- **Token:** `GITHUB_TOKEN`, else `gh auth token`. It is sent only to `api.github.com`.
- **Rate limit:** it polls at the interval GitHub asks for (`X-Poll-Interval`, usually 60 seconds) and
  sends `If-Modified-Since`, so an unchanged answer (HTTP 304) does not count against your limit.
- **What each event carries:** repository, type, title, reason and the API URLs of the subject and its
  latest comment, so a filter or an agent can fetch the details it needs.

fourtheye is an independent open-source project. It is not made, endorsed or supported by GitHub.
Questions and bugs go to [issues](https://github.com/akshit9162/fourtheye/issues).

## A listener

A JSON or JS file in `~/.fourtheye/listeners`. The daemon picks up new, changed and deleted files without a restart.

```json
{
  "id": "acmecorp-this-week",
  "source": { "type": "imap", "host": "imap.gmail.com", "user": "you@gmail.com", "passwordEnv": "GMAIL_APP_PASSWORD" },
  "when": { "data.from": { "endsWith": "@acmecorp.com" } },
  "agent": { "prompt": "Act only if this email needs a reply today" },
  "until": "7d",
  "do": { "type": "command", "run": "claude -p 'Draft a reply to the email on stdin'" }
}
```

The cheap checks run first: the `when` rule, then the model, then the action. A rule that drops most
events keeps the model bill small. Every field, source and action: **[docs/listeners.md](docs/listeners.md)**.

## The listener index

[listeners/index](listeners/index) holds 42 ready-made sources: your calendar, new files, shop prices, back-in-stock, job boards, GitHub, Jira, Bitbucket, Azure DevOps, Linear, npm and PyPI releases,
security advisories, status pages, Hacker News, arXiv, YouTube, Bluesky, feeds, email, Outlook, webhooks and any web page, by the words on it, not its code. Four are live streams, heard as they happen:
Bluesky posts, Wikipedia edits, cryptocurrency prices and earthquakes.

```sh
$ fourtheye find outage at a service I use
status-page-incidents
    wakes you when a service you rely on reports an outage or incident, or one gets worse (any ...)
    { "use": "status-page-incidents", "with": { "host": "www.githubstatus.com" } }
```

A listener names an entry instead of copying it, so when a service changes and the entry is fixed, upgrading
fourtheye fixes every listener that uses it. `npm run check-index` tries each entry against the live service.
To add one, see [docs/listeners.md](docs/listeners.md#the-index).

## Let your agent manage listeners

```sh
claude mcp add fourtheye -- fourtheye mcp
```

`fourtheye setup` does this for you. The agent gets eleven tools: `find_listeners` (search the index for what you described), `test_listener` (see what a listener would send before adding it), `replay_listener` (how often it would have woken you last week), `add_listener`, `list_listeners`, `recent_events`, `remove_listener`,
`resume_listener`, `read_event`, `list_approvals` and `decide_approval`. A listener it adds waits until you say yes, in the app or with `fourtheye approve`. The same operations are on a local HTTP API
at `127.0.0.1:7457` (send the token in `~/.fourtheye/token` as a bearer token).

To have events arrive in an open Claude Code session as they happen:
**[docs/claude-code-channel.md](docs/claude-code-channel.md)**.

fourtheye is listed on [Glama](https://glama.ai/mcp/servers/akshit9162/fourtheye), where you can browse its tools and
their quality score before installing it.

[![fourtheye MCP server](https://glama.ai/mcp/servers/akshit9162/fourtheye/badges/score.svg)](https://glama.ai/mcp/servers/akshit9162/fourtheye)

## Used for real

fourtheye runs on my laptop as a launchd service and wakes [pr-steward](https://github.com/akshit9162/tidegate#used-for-real),
an agent that works on my open-source pull requests.

| Listener | Watches | Wakes |
|---|---|---|
| `github-pr-steward` | GitHub notifications on my pull requests | pr-steward's `watch` agent |
| `github-mentions` | Comments that mention me by name | a notification and pr-steward's `issue` agent |
| `upstream-issues` | New issues on three projects I contribute to, filtered by a model | a notification and pr-steward's `issue` agent |

Where this is thin:
- **One user.** Everything above is my own setup.
- **GitHub can't push to a non-admin.** The GitHub source polls the notifications API about once a
  minute; email is the push path.
- **Lists that show the newest 30 can show old items as new.** Two old issues reached pr-steward this
  way on 10 December; the fix is a rule on the item's own date.
- **Channels are a Claude Code research preview** and need a development flag and an interactive session.
- **Claude Code can subscribe to MCP events itself** ([beta, December 2026](https://claude.com/changelog/mcp-event-subscriptions-in-claude-code)). If that is
  all you need and a session is always open, use it. fourtheye is for listening with no session open, for sources
  that are not MCP servers, and for rules, limits and approvals before the agent wakes.

### Tested on

| | |
|---|---|
| OS | macOS 26.5 (launchd) |
| Runtime | Node 22 and 24 |
| Agent | Claude Code 2.x, channels with `--dangerously-load-development-channels`, and a Claude routine. ChatGPT (both ways), Gemini and Outlook are tested against stand-ins only |
| Tests | `npm test`, on every push |

## Commands

| Command | When | What it does |
|---|---|---|
| `fourtheye setup` | First | Keeps it running (launchd or systemd) and connects your agents |
| `fourtheye run` | Instead of setup's service | Runs every listener until you stop it |
| `fourtheye find [words]` | Deciding what to watch | Searches the listener index |
| `fourtheye try <file> [secs]` | Writing a listener | Runs one on its own, printing instead of acting |
| `fourtheye open` | Seeing what your agents listen to | [A page on your computer](docs/listeners.md#see-and-manage-all-of-it) to check, allow, pause and stop listeners |
| `fourtheye status` | Checking health | Counts, pauses and approvals per listener |
| `fourtheye replay <id>` | "Would it wake me too often?" | [Runs a listener's rule over the last week](docs/listeners.md#what-would-it-have-done-last-week), without waking anyone |
| `fourtheye recent [id]` | "Did it see that?" | Recent events and what happened to each |
| `fourtheye useful <wake>` | "It wakes me for nothing" | Say which wakes were [worth it](docs/listeners.md#was-it-worth-waking-for), or `useless`, and replay shows what a stricter rule would lose |
| `fourtheye add <file\|json>` / `rm <id>` | While the daemon runs | Add, replace or remove one |
| `fourtheye wrote <link>` | After your agent posts | Its own comment won't wake it (`--hook` for Claude Code) |
| `fourtheye login outlook <id>` | Once, for Outlook | Signs in to Microsoft |
| `fourtheye login mcp <url>` | Once, for an MCP server | Signs in to it in your browser |
| `fourtheye connections` / `disconnect <id>` | After sharing events | Apps that can hear them, and how to stop one |
| `fourtheye pause <id>` / `resume <id>` | Too noisy, or after a limit pause | Holds what it hears; `resume` sends that as one wake |
| `fourtheye approvals` / `approve <id>` / `deny <id>` | When notified | Decide held actions, listeners an agent asked for, and apps that want to connect |
| `fourtheye allow <agent>` / `disallow` | An agent works while you're away | [Lets it start some listeners itself](docs/listeners.md#agents-that-run-for-days) |
| `fourtheye mcp [--channel]` | Connecting an agent | The MCP server, optionally a Claude Code channel |

## Docs

| | |
|---|---|
| [docs/listeners.md](docs/listeners.md) | Every listener field, source and action, and the safety rules |
| [docs/tutorial-mcp-events.md](docs/tutorial-mcp-events.md) | Tutorial: an MCP Events server wakes an agent when a build fails |
| [docs/claude-code-channel.md](docs/claude-code-channel.md) | Events straight into a Claude Code session |
| [AGENTS.md](AGENTS.md) | Commands and rules for coding agents working on fourtheye |
| [CHANGELOG.md](CHANGELOG.md) | What changed |

## License

Apache 2.0
