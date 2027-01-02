# Changelog

## 0.15.0 (2027-01-02)

- **Say whether a wake was useful,** on the page or with `fourtheye useful <wake>` and `fourtheye useless <wake>`. `replay` then says which of those a changed rule keeps and drops, so a noisy listener can be made stricter without losing the wakes you liked. Your agent sees the marks and can't set them.

## 0.14.0 (2027-01-02)

- **Fixed: a rule with `any`, `all` or `not` beside other fields ignored the other fields.** `{ "data.location": "Remote", "not": { "data.title": { "contains": "intern" } } }` matched every job that wasn't an internship, wherever it was. Every part now has to hold. If you have a rule like that, it wakes your agent less often from now on.
- **A rule that can't work is refused when you add it,** with the reason. An operator that doesn't exist, such as `matches`, was only noticed by `test_listener`. Added without a test, the listener failed on every event.
- **fourtheye tells you whether a ChatGPT or Gemini agent finished.** `recent` shows working, finished, failed or waiting for you, and you get an alert when it fails, waits for you or takes longer than `finish` (2 hours by default). Before, a run that died halfway counted as done. With `notice`, the next wake now goes on from before it. Claude routines can't be asked.
- **A Claude Code session whose event stream the daemon refuses now says so** with one channel message, instead of retrying in silence and never getting another event. A session that started before 0.8.2 began asking for a token got nothing from then on, with no sign of why.
- [A pilot](https://github.com/akshit9162/fourtheye/tree/main/bench/rules) of whether a model can write a good wake-up rule, with its answers and its limits.

## 0.13.0

- **`fourtheye open`** shows everything on a page in your browser: what listens, which agent started it, how often it woke one this week, what came of it, and what waits for your yes. You can allow, pause and stop from there. It points at listeners that may not be needed. The page is only on your computer.
- **`fourtheye pause <id>`** holds what a listener hears until you resume it. An agent can't resume what you paused.
- **Fixed: with `notice`, ChatGPT and Gemini agents were told not to follow it.** The notice was marked as untrusted text from outside, though fourtheye wrote it, so a careful agent could do nothing. It now comes as plain instructions. Events are still marked.
- **A notice says where to go on from.** `since` is how far the last wake that went through had got, so a run after a failed one can pick up what was left. `wake` is fourtheye's own id for it.
- **With `notice`, events within 30 seconds are one wake,** since each notice would say nearly the same. `"batch": false` turns that off.
- **Fixed: with `batch`, one urgent event in quiet hours woke the agent for its whole batch.** It now comes at once and alone, and the rest waits for the morning.
- **A removed listener's file is kept,** in `~/.fourtheye/state/removed`.

## 0.12.0 (2027-01-02)

- **Security: an agent could send your tokens anywhere without asking you.** `test_listener` and `replay_listener` run without your yes, and a definition could name an environment variable, or your GitHub token, and the address to send it to. Now an agent's test that would do that is refused, and the GitHub token only ever goes to `https://api.github.com`. This affects every earlier version whose MCP server you connected to an agent.
- **`fourtheye allow <agent>`** lets an agent that runs for days start and stop some listeners by itself while you are away: public things from the index, that only wake it, a few at a time, and that end by themselves. Everything else still waits for you. See [agents that run for days](docs/listeners.md#agents-that-run-for-days).
- **An agent's notification with its words in the wrong field is refused** with the right one, instead of showing you raw data.

## 0.11.0 (2027-01-02)

- **`fourtheye setup`** keeps fourtheye running (launchd on a Mac, systemd on Linux) and connects it to Claude Code, Codex and Gemini CLI. `--undo` takes back what it did.
- **Your agent can replay a listener before it asks for it,** with the new `replay_listener` tool: "this would have woken you 14 times last week".
- **`~/.fourtheye/env`** (`NAME=value`, one a line) holds the tokens and passwords your listeners read from the environment, which a background service doesn't get from your shell.

## 0.10.0 (2027-01-02)

- **`"recheck": "5m"`** waits after a match, looks again, and wakes the agent only if it is still so. See [what clears by itself](docs/listeners.md#what-clears-by-itself).
- **`fourtheye replay <id>`** lists when a listener would have woken your agent in the last week, and with `--wait 6h`, which had cleared by then. For this, each listener now keeps a week of its events on your computer, including what they said. `"history": false` turns that off.

## 0.9.0 (2027-01-01)

**Changes you may notice after upgrading:** the default limit is 20 wakes an hour, not 60. An agent that adds a listener over MCP now waits for your OK (`FOURTHEYE_TRUST_AGENTS=1` turns that off). Long text in MCP Events is cut unless the action says `"full": true`.

- **Any MCP server can wake your agent,** with or without events. A new `mcp` source asks one of its read-only tools every few minutes, or follows a resource, and hears what changed. See [any MCP server](docs/listeners.md#any-mcp-server).
- **`fourtheye login mcp <url>`** signs in to MCP servers that want it. Servers on older MCP versions, and servers written for ChatGPT, work now too.
- **ChatGPT and other apps elsewhere can subscribe to your events,** by signed webhook, once you turn sharing on and approve each app. Not tried with a live ChatGPT account yet. See [the guide](docs/guides/chatgpt-events.md).
- **Clients can filter events** by the fields you allow, and read a whole one with `read_event`.
- **`quiet` hours:** what comes at night is held for one wake in the morning, except what you say can't wait.
- **Faked senders don't match.** `data.verified` on email says whether the sender is genuine, and a rule on who it is from ignores a fake.
- **Events no longer get lost:** when fourtheye is killed while grouping or judging them, when a limit pauses the listener (they come as one wake after `resume`), when it was off longer than an MCP server retries, or when a listener has two webhook subscriptions.
- **"Some events were missed" always reaches the agent.** A `when` rule used to hide it.
- **An MCP event type that changes is subscribed to again** instead of stopping the listener, and removing a listener ends its subscription on the server.
- **Wake an agent without showing it the event.** With `"notice": true`, the agent is told that something came, not what it says, so a stranger's email or comment can't slip instructions into the wake. Works for every action and with your own words. See [wake without the content](docs/listeners.md#wake-without-the-content).
- **You see all of a listener before you approve it,** including every command in it, and an agent can't run a command by testing a listener either.
- **A mistake in a listener file you are editing no longer stops the listener.** It goes on as it was until the file is right again.
- **A command that is running survives a restart of fourtheye,** even if it prints. What it prints reaches the log when it ends.
- **`fourtheye recent` shows what the agent said,** or a link to the Claude session it started. Batched events now say what happened to them, not only "batched".

## 0.8.3 (2027-01-01)

- **`fourtheye add` replaces a listener whatever its file is called.** If the file wasn't named after the listener's id, the old version could keep running, and removing it left it running too.
- **Two files with the same id are reported** in `fourtheye status`. Before, they restarted each other on every change.
- **A webhook sent while fourtheye is starting is no longer refused.** Since 0.8.1 it could get a 404.
- fourtheye starts even when it can't close its home folder to other accounts, as on some mounted volumes, and warns you.
- A listener file with broken JSON is named in the error, and `fourtheye remove` and `fourtheye list` work too.

## 0.8.2 (2026-12-31)

- **Security:** the local API now always needs a token. Before this, with no `FOURTHEYE_TOKEN` set, publishing the port through a proxy that rewrites the Host header (nginx does by default) let anyone who reached it add a listener, which runs commands. Update if you published port 7457. Webhooks at `/hooks` work as before.
- `fourtheye run` makes the token in `~/.fourtheye/token`, and the `fourtheye` command and its MCP server use it by themselves. **If you call the API another way,** send it as `Authorization: Bearer <token>`.
- **`~/.fourtheye` is closed to other accounts on the computer.** The log quotes messages, and others could read it.
- **`fourtheye recent` says why an action failed.**
- Events sent into a Claude Code session are marked as information, not instructions.

## 0.8.1 (2026-12-31)

- **fourtheye no longer stops when a command doesn't read its input.** A `command` action, or a filter, that finished early could take the whole daemon down, and always did with a large event.
- **A new file is heard within seconds even if macOS doesn't report it,** which happens when it lands just after the listener starts. It could take a minute.
- **A listener file added just after fourtheye starts is always picked up.** It could be missed until the next change, for the same reason.
- **A second `fourtheye run` says one is already running** and stops before it starts any listener.
- **`fourtheye status` shows listener files it couldn't use**, and why.
- **`fourtheye find` puts job boards first** for "Wake me when Linear posts an engineering job". It now also matches "job" with "jobs", and the example values.
- **New:** `fourtheye --version` and `fourtheye help`. A mistyped command now says so.
- **A missing GitHub sign-in says what to do**, and signing in later works without a restart.

## 0.8.0 (2026-12-31)

- **New action `event`:** offers what a listener hears as an MCP Event, so Claude Code (in beta there) or any other MCP client can subscribe to it, over `fourtheye mcp` or `POST /mcp`. A client that was away catches up from the last 200.
- **An action no longer runs twice** when its listener is edited or restarted just as the action finishes.

## 0.7.0 (2026-12-31)

- **New source `notifications` (Mac):** what the apps you name notify you about, for apps with no webhook, feed or API. In the index as `app-notification`.
- **Calendars:** a repeating meeting moved past midnight UTC, or to another day, is told as moved, not as cancelled and added.

## 0.6.0 (2026-12-31)

- **New source `folder`:** a new file in a folder on this computer, including Drive, Dropbox, OneDrive and iCloud folders that sync to it. In the index as `new-file`.
- **When something doesn't happen:** `missing` runs the actions when nothing matched in time: no reply for 3 days, no payment by the 5th. It asks each source again when the deadline passes, counts what happened before you added the listener, and waits while a source is failing. For streams and webhooks, which can't be asked, it says when fourtheye wasn't listening.
- **`every` means every:** a quiet `poll` source used to slow down to every 30 minutes whatever you set. Now it does that only if you set `max`. It also obeys `Retry-After`.
- **Old items no longer fire** when fourtheye restarts before a new listener's first answer, or when you edit a listener to watch something else.
- **Email** events have `received`, the mailbox's own time, next to the sender's `date`.
- **Less work when idle:** a listener's state is written only when it changed.
- **A wrong Google Calendar link says which one to copy.** The public address sits just above the secret one, and used to give only "HTTP 404".

## 0.5.0 (2026-12-28)

- **New source `calendar`:** a set time before a meeting, or when one is added, moved or cancelled, from the private link of a Google, Outlook or iCloud calendar. In the index as `meeting-soon` and `calendar-changes`.
- **Web pages:** `"read": "page"` on a `poll` source compares the words on a page, not its HTML, and says what was added and removed. The `web-page` entry uses it; before, new markup around the same words could wake an agent.
- **Prices and stock:** index entries `product-price` and `back-in-stock`, for shops that publish either in the page.
- **First change no longer missed:** with `becomes` on a polled source, the first time the rule turned true was ignored, because the first reading wasn't recorded.
- **Broken sources stay broken:** a `poll` source whose answer couldn't be used failed once, then looked healthy until the answer changed.

## 0.4.0 (2026-12-27)

- **New source `outlook`:** new email in an Outlook.com, Hotmail or Microsoft 365 folder, with no webhook or
  public address. `fourtheye login outlook <application id>` signs in once and can't read the text of emails.
  Folders go by the name Outlook shows, and `--as` adds more accounts. The index has it as `outlook-email`.
- **Trackers:** index entries for Jira status changes, Bitbucket, Azure DevOps and Linear. A `webhook` source can read the event's type and delivery number from headers (`typeHeader`, `keyHeader`), so a delivery sent twice acts once, and `some` matches one entry of a list.
- **Cheaper, safer model filter:** the default `claude -p` filter now runs without tools and without loading your Claude Code setup. On one Mac with many plugins that took a decision from about 68,000 tokens to about 1,200. `agent.model` picks the model. It needs a Claude Code version with `--safe-mode`.
- **Email text fixed:** `body: true` on an `imap` source gave the raw message, often only its headers. It now gives what the person wrote, decoded, from the plain or HTML part. New mail is also noticed at once, not up to 15 seconds after the last one.
- **Guides:** six short how-tos in `docs/guides`, from Outlook, Gmail, Jira, CI and app errors to an agent.

## 0.3.0 (2026-12-27)

- **New action `agent`:** start a Claude routine, a ChatGPT workspace agent or Google's hosted Antigravity
  agent when an event matches. Tokens come from the environment and only go to that provider.
- **Signed webhooks:** `signatureHeader` on a `webhook` source checks an HMAC-SHA256 signature, as GitHub,
  Bitbucket and Shopify send.
- **Security fix:** a `webhook` source whose `secretEnv` variable wasn't set accepted requests that sent no
  secret. It now refuses everything until the variable is set.
- **Index:** `webhook`, for your own app, script or bot, and `signed-webhook`, for Jira, Bitbucket, Sentry,
  Shopify and GitHub. Asking for either used to find nothing, or an entry for something else.

## 0.2.0 (2026-12-27)

- **Listener index:** 29 ready-made sources in `listeners/index`. An agent searches them with the new
  MCP tool `find_listeners`, a person with `fourtheye find`. A listener names one with `use` and `with`
  instead of copying its source, so a fix to an entry reaches every listener that uses it.
  `npm run check-index` tries each entry against the live service.
- **Live streams:** the index has Bluesky, Wikipedia, cryptocurrency prices and earthquakes as they happen.
  `becomes` acts once when a rule turns true, not on every message while it stays true. `recent` keeps the
  events that matched when a busy stream sends many that don't.
- **`poll` keys:** `key` can be a list, so `["id", "impact"]` wakes the agent again when an incident gets worse.
  Without `items`, `key` is now the one value to watch, such as `rates.INR`; it used to be ignored there.
- **Fix:** Atom entries that carry their text in `<content>`, such as GitHub release notes, now have a `summary`.
- **Own writes:** an agent is no longer woken by its own GitHub comments and reviews. `fourtheye wrote`
  records what it wrote (`--hook` does it from a Claude Code PostToolUse hook), and an event announcing
  that same comment is dropped before a model is asked. It compares ids, not authors, so your comments
  still arrive when the agent posts with your account. New listener field `own`.
- **Fix:** an `mcp-events` listener with a `callbackUrl` and no `mode` now subscribes by webhook when
  the event type offers it. It held a push stream open and never used the callback. SEP-3415's client
  order prefers webhook over push once one is configured. `fourtheye try` still uses push or poll.
- **Fix:** a `webhook` action answered `410 Gone` is no longer retried; fourtheye retried it four more
  times. Standard Webhooks reads a 410 as "stop sending to this endpoint" and the MCP Events extension
  as "I decline this one delivery". Neither wants it sent again. Later events still go to the endpoint.
- **MCP tools:** each tool now carries MCP annotations (a title, and whether it only reads, can
  destroy, is idempotent or reaches outside), `decide_approval` describes its parameters, and the
  descriptions say what each call returns. `add_listener` now names every source and action; it left
  out `mcp-webhook`, `synthetic`, `custom`, `channel`, `redis` and `nats`.

## 0.1.3 (2026-12-25)

- **Fix:** stopping a command now stops everything it started. Commands run with `/bin/sh -c`, and a
  stop used to kill only the shell: both ends of a pipeline (`kcat … | jq`) kept running, and on Linux,
  where `/bin/sh` is dash, so did a plain command. This covers `command` sources and actions, the agent
  filter and stdio MCP servers.
- New source `mcp-webhook`: fourtheye receives MCP Events webhook deliveries for subscriptions another
  client made, checks each signature, and forwards the events through the listener's actions. With
  `FOURTHEYE_RECEIVER_DOC=1` it also serves `/.well-known/mcp-webhook-receiver.json`.
- The `webhook` action can sign each POST as Standard Webhooks (`secretEnv`) and send a bearer token
  (`bearerEnv`).
- New actions `redis` (Redis Streams `XADD`) and `nats` (with `Nats-Msg-Id`, so JetStream drops a retried
  duplicate), with no new dependency.
- Push streams: a stream that goes silent is reopened from its last cursor even when the server never
  announces its heartbeat interval; the interval is learned from the heartbeats.
- Rules `inFile` / `notInFile` read a list the woken agent keeps, so it can hold back events before a
  model is asked.
- A failed agent filter is asked again later instead of losing the event, and its errors show claude's
  stdout.
- Monitoring: synthetic journeys (failing and recovered events, re-check on demand) and real-user
  signals. `poll` sources can take their auth from the environment.
- Docs: a tutorial where an MCP Events server wakes an agent when a build fails, and a Glama listing.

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
