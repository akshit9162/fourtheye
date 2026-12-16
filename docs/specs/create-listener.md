# Spec: agents create their own listeners

Status: draft for review. Nothing here is built.

## Goal

An agent says what it wants to hear about, in its own words, and ends up with a
listener that works and keeps working: "tell me when an RBI circular mentions
payment aggregators", "wake me when my CA emails about a notice", "tell me when a
dependency we use ships a security release". A person approves it once. When the
source changes and the listener breaks, the agent that asked for it is told and
fixes it.

The question this has to answer is whether listeners an agent writes keep working
for weeks. Everything below is either needed for that or needed to make it safe.

Reliability is the product. Watching a public page is already cheap (Firecrawl's
monitor, PageCrawl), and agent frameworks ship their own basic triggers (OpenClaw
has cron, webhooks and Gmail). What nobody does well is keep a listener working
when its source changes: on the Apify Store, the usual failure is a scraper that
keeps succeeding and returns nothing after the site changes. That failure is what
the health checks and repair loop below are built around.

## What exists today

- `add_listener` (MCP tool) takes a full listener file and starts it at once.
- Sources: `poll` (JSON lists, RSS/Atom, whole pages), `imap`, `github`,
  `webhook`, `websocket`, `sse`, `mcp-events`, `command`, and `custom` (code).
- `approve: true` actions wait for a person; `list_approvals` and
  `decide_approval` already exist.
- `limit`, `alertAfter` and `expectEvery` already exist.

So an agent can already write a listener. What it cannot do is see whether the
listener works before it goes live, and nothing stops a listener it wrote from
running code, reading credentials or acting before anyone looks.

## Principle: the agent is the model, the server is the harness

The server never calls a model to write or repair a listener. The agent that asks
for the listener already is one. The server's job is the parts a model cannot do
well on its own: running a draft safely, showing real output, holding it for
approval, enforcing limits, and saying when it broke. This keeps fourtheye free
of model keys and costs, and works the same under Claude Code, Codex, OpenClaw
or any MCP client. fourtheye is the listener layer these frameworks share, not a
replacement for any of them.

## The flow

1. The agent writes a draft listener: source, rule, what an event looks like.
   It should prefer a declarative source (`poll` with a selector or JSON path,
   `imap`, `mcp-events`) and write code (`custom`) only when no declarative
   source fits.
2. It calls `test_listener`. The server runs the source once, in the sandbox,
   saves nothing and runs no action, and returns the events the listener would
   have sent, plus what went wrong. The agent iterates until the sample is right.
3. It calls `add_listener`. A listener an agent adds starts `pending`, not
   running. A person sees one approval: what it watches, which hosts it may
   reach, which credentials it uses, its actions and limits, and the sample
   events from the last test.
4. Once approved, it runs as any listener does.
5. When it breaks, the agent hears about it (see Health) and goes back to step 2.
   A fix that changes only parsing goes live without a new approval. A fix that
   adds a host, a credential or an action needs one.

## MCP tools

### `test_listener` (new)

Built, except the sandbox: `custom` sources are refused until there is one.

Input: a listener, as `add_listener` takes it, and optional `seconds` (default
15, at most 60). A `poll` or `github` source is fetched once; the others are
watched for that long.

Output:

```json
{
  "ok": true,
  "seen": 40,
  "matched": 1,
  "events": [{ "key": "rbi-2026-12-12-pa", "data": { "title": "…", "url": "…" } }],
  "problems": [],
  "notes": [],
  "durationMs": 2100
}
```

`seen` is what the source returned and `matched` what passed the rule, so an
agent can tell "the source returned nothing" from "the rule dropped everything".
In the second case `dropped` shows one rejected event, so the agent can see which
field to match. `events` holds at most 5. `problems` holds plain sentences, and
`ok` is true when there are none: "found 0 items", "every item has the same key,
so only the first would ever be sent". `notes` holds what may be fine, such as a
stream that stayed quiet, or a hint such as the fields the answer did have.

Nothing it returns is persisted. No action runs, no cursor is saved, and the
`agent` filter is not run. A `webhook` source, or `mcp-events` in webhook mode,
is refused because nothing can be fetched from it. A `command` source does run
its command.

Still to come: `hosts`, the hosts a sandboxed source contacted, and a second
fetch to check that keys stay the same.

### `add_listener` (changed)

Adds `requestedBy` (the MCP client's name) and `purpose` (the agent's own
sentence). A listener added over MCP starts `pending` and shows up in
`list_approvals` as kind `listener`. A listener file a person drops into
`~/.fourtheye/listeners` still starts at once, as today.

### `update_listener` (new)

Replaces a listener's definition. The server compares the old and new versions:
if the hosts, credentials, actions and limits are unchanged, the update applies
at once; otherwise it goes back to `pending` with a diff in the approval.

### `listener_health` (new)

Per listener: state, last good event, last error, consecutive failures, days
healthy since approval, and the last `test_listener` result. This is what the
agent reads before repairing, and what the measurement below is built on.

## Health: telling the agent it broke

A listener counts as broken when any of these holds:

- the source has failed for longer than `alertAfter` (exists today);
- no event for longer than `expectEvery` (exists today);
- **new:** the source succeeds but returns zero items several times in a row
  when it used to return some. This is the usual way a page changes its layout:
  the fetch works and the selector finds nothing.

A broken listener sends one event of type `listener.broken` to whoever asked for
it: over the Claude Code channel when the session is open, through its `do`
action otherwise. The event carries the listener id, the reason, and the last
`test_listener` output, so the agent can start repairing without another call.
It is sent once per breakage, not once per failed check.

Not every change is a breakage. When a source can say itself that it changed, the
listener adapts without waking anyone. An MCP server that sends
`notifications/events/list_changed` is the first case: the listener reads the
event type again and sends the headers its new schema asks for. It only reports
broken when the change leaves it nothing to subscribe to.

A missed span is not a breakage either, but the agent still hears about it. When
a source reports that it skipped events, the listener sends one `gap` event with
the span it covers: the time of the last event before it and when the gap was
noticed. Current state cannot show what started and ended inside that span, so
the agent needs both times to read history for it.

## Delivery: an event counts as handled only once it is acted on

A listener records an event's key as seen only after its action has succeeded,
or the event has been durably queued for it. Recording it earlier loses events:
a receiver that marks a webhook delivery as seen and then turns it away with a
429 will treat the server's retry as a duplicate, and the event never arrives.
Recording it later repeats them, which is what a crash between acting and saving
does. The key makes the repeat harmless, so the order is: act or queue, then
save the key, then answer the sender.

Keys come from the source's own stable id (an MCP `eventId` within its
subscription), not from a per-delivery id, so an event delivered again as a new
message, for example replayed from a cursor, is still seen once.

fourtheye does this with an outbox in the listener's state file. The event's key
and one record per action are saved together, then each action runs, and its
record is removed when it succeeds. A failed action is retried on its own, so
the ones that worked are not repeated. Two kinds of loss remain:

- An event that arrives while the listener is paused at its limit is recorded as
  skipped and not delivered after `resume`. Holding them would hand a looping
  agent its own loop back, so this is deliberate.
- The key is recorded before the `when` rule and the model run. If the model call
  fails, the event shows as an error in `recent` and is not tried again. Batched
  events waiting for their window are lost if the process is killed.

## Sandbox for `custom` sources an agent wrote

A `custom` source in a listener added over MCP runs in its own Node child
process, started with the permission model:

```text
node --permission --allow-fs-read=<that listener's folder>
```

with no `--allow-fs-write`, `--allow-child-process`, `--allow-worker` or
`--allow-addons`. It talks to the daemon over stdin/stdout only: events out,
cursor and `ok`/`fail` calls through the daemon. Credentials it was approved to
use arrive as environment variables of that child, and no others.

**The gap:** Node 24, which fourtheye supports, has no permission for network
access, so the sandbox cannot stop the code reaching a host it did not declare.
The approval shows the hosts the agent declared, and `test_listener` records the
hosts actually contacted during the test (through a wrapped `fetch`), but code
that opens a raw socket gets around that. This has to be written plainly in the
approval screen and the docs. Real egress control needs the OS (a network
namespace on Linux, a firewall rule per process on macOS) and is out of scope
for the first version.

Listeners a person wrote by hand keep running in-process, as today.

## New listener fields

These go in `src/listener.js` and the table in `docs/listeners.md`, per
AGENTS.md:

| Field | Meaning |
|---|---|
| `purpose` | The agent's own sentence for what the listener is for |
| `requestedBy` | Which MCP client added it |
| `hosts` | Hosts the source may contact; shown at approval |
| `credentials` | Names of the environment variables or `passwordCommand`s it may use; never values |
| `emptyAfter` | How many successful checks in a row with zero items count as broken (default 3) |

## Measurement

Kept locally in `~/.fourtheye/state/created.json`, one record per listener an
agent created:

- `testsToFirstPass`: how many `test_listener` calls before the first one with
  events and no problems;
- `approvedAt`, and whether the person approved it unchanged;
- `breakages`: each `listener.broken` with its reason, and how long until a fix
  passed `test_listener`;
- `healthyDays`: days since approval without an open breakage.

`fourtheye stats` prints the two numbers the trial is about: the share of
listeners that passed their first test, and the share still healthy 7 days after
approval. People in the trial send that output; it holds ids and counts, never
event contents or URLs.

The trial also has to answer who would pay. Half the people in it should be
building agents for a company and half running agents for themselves; each says
which when they join, outside the tool. A hosted service only adds up if the
first group comes back: typically under 3% of an open-source tool's users pay,
so plans for individuals alone would need hundreds of thousands of free users.

## Which sources a listener may use

A listener reads only what its owner may read. Allowed: public pages and feeds,
the owner's own accounts (email, GitHub, their own services) with credentials
they approve, and official APIs. Not allowed: logging in to someone else's
system, solving captchas, or scraping a site whose terms forbid automated
access. GSTN, for example, prohibits scraping the GST portal and points to GST
Suvidha Providers and its official APIs instead.

The approval shows the hosts a listener contacts so a person can catch this. The
docs and the tool descriptions the MCP server gives agents say it
plainly, so an agent proposes an official API or a feed before a login page.

## Sharing a fix

Many people will watch the same sources. When one listener for a source breaks
and is repaired, the same repair should reach every other listener on that
source. The first version does not share anything, but it keeps the part of a
listener that could be shared separate from the part that is personal:

- **Template:** the source type, URL pattern, parsing (selector or JSON path),
  how new items are told apart (the key), and the event shape. No credentials,
  no personal values.
- **Settings:** the owner's values for the template's parameters (a search
  term, a mailbox, a threshold), their rule, actions and limits.

`test_listener` and `update_listener` work on both together. A repair that
touches only the template is the kind that could later be shared.

## Open source and the hosted service

Everything in this spec is open source under Apache-2.0, as fourtheye is. This is
decided now so the licence never has to change later.

A hosted service, if there is one, would sell what one machine cannot do:

- listeners that keep running when the owner's laptop sleeps;
- a shared template library, where one repair fixes every listener on that
  source;
- approvals, an audit log and limits for a team.

Private sources stay on the owner's machine. A hosted service would reach them
through a small local connector that only makes outbound connections, so
credentials never leave the machine. None of this is in the first version; it is
here so the open-source design does not close it off.

## Out of scope for the first version

- A hosted service. Everything runs on the user's machine; that is the point for
  logged-in and private sources.
- Driving a browser. Captchas and one-time codes are not solved, ever (see
  Which sources a listener may use).
- Sharing templates between users (see Sharing a fix).
- The hosted service and the local connector.
- Network egress enforcement (see Sandbox).

## Open questions

1. Should a `pending` listener expire if nobody approves it within a day?
2. When the person edits a listener before approving it, should the agent be
   told what changed?
3. Is three empty checks right for `emptyAfter`, or should it depend on how
   often the source usually has new items?
4. Should `test_listener` be allowed to use credentials before approval? Testing
   a logged-in source needs them, but that means using a credential nobody has
   approved yet. The first version could ask for approval of the credential
   alone before the test.
5. Where is the line between template and settings for a `custom` source that
   is code? A selector is easy to share; a function mixes both.
