# Privacy and security

Who gets memory, what is stored, and where the limits are.

- [Who gets memory](#who-gets-memory)
- [Agent isolation](#agent-isolation)
- [Shared conversations](#shared-conversations)
- [What the plugin stores](#what-the-plugin-stores)
- [Search queries](#search-queries)
- [How turns are checked](#how-turns-are-checked)
- [Delegated turns (beta)](#delegated-turns-beta)
- [Automation runs](#automation-runs)
- [Deleting memories](#deleting-memories)
- [Known limitations](#known-limitations)
- [Reporting a vulnerability](#reporting-a-vulnerability)

## Who gets memory

Every path uses the **memory audience** that OpenClaw attaches to the turn. The plugin never guesses
it from ids. There is one opt-in exception, for delegated turns: see
[`trustSettleAudience`](#owner-dms-trustsettleaudience).

| Turn | What it gets |
| --- | --- |
| **Owner-private**: the agent owner's own DMs with the agent, Control UI chats, `openclaw agent exec` | Recall, capture and the memory tools (`memory_recall`, `memory_store`, `memory_forget`). Recall leaves out turns captured in shared conversations unless `recallSharedInPrivate` is on. |
| **Shared conversation**: group chats, channels, threads, and DMs from anyone other than the owner | Nothing, unless a `conversations` rule opts it in. Never `memory_store` or `memory_forget`. |
| Subagents, cron and scheduled jobs, ACP sessions, heartbeats, incognito sessions, input injected by the system or another session | Never captured as a conversation. With [`captureAutomation`](#automation-runs), the reply of a cron, heartbeat or subagent run whose own audience is owner-private is archived in an automation room. Incognito sessions are never recalled into or captured. |
| Turns with no audience (for example, missing or stale session lineage) | Nothing. |

- `memory_store` is offered **only** in owner-private turns. A `conversations` rule can let a
  shared chat be archived (`capture`) or read memory (`recall`), but never lets it save notes.
- `memory_forget` is offered only in owner-private turns of a chat session: never in subagent,
  cron, ACP or heartbeat sessions, even when their audience is owner-private, and never where a
  rule opts a shared chat in. See [Deleting memories](#deleting-memories).
- Gateway `memory.search` / `memory.get` (used by Active Memory and the Control UI) follow the same
  rule as OpenClaw's `memory-lancedb`: operators, and owner-private sessions of the same agent.
  `conversations` rules don't widen them.

## Agent isolation

On a Gateway with several agents, each agent's archive is private to it by default
(`shareArchiveAcrossAgents: false`). Auto-recall, `memory_recall` and Gateway `memory.search` /
`memory.get` see only the agent's own rooms in `archiveWing`:

- its owner room (`agentRooms` entry, `archiveRoom` or agent id);
- its notes room and note topics (`<notes room>`, `<notes room>-*`), where the notes room is
  `<agentRooms entry>-notes`, else `<agentId>-notes`. With an `agentRooms` entry, the older
  `<agentId>-notes` room and its topics (where notes went up to 2.0.0-alpha.4) stay visible too;
- its shared rooms: `<owner room>-shared` (the owner room cut so `-shared` fits in 60 characters;
  an owner room over 53 characters also keeps the uncut name it used up to 2.0.0-alpha.4), and the
  room of every `capture` rule (its `archiveRoom`, else `<owner room>-<hash>-shared`) whose
  pattern can match this agent's sessions (`agent:<id>:…`, `agent:*:…` or `**`). The owner's
  private chats see them only with `recallSharedInPrivate: true`;
- its automation rooms (`<owner room>-cron`, `-heartbeat`, `-subagents`), which hold only
  owner-private captures (see [Automation runs](#automation-runs)).

Other wings (curated people, decisions and project wings) stay searchable for every agent, within
`recallWings` / `excludeWings`. `memory.get` of a drawer in another agent's archive room returns
"not found".

**How.** The plugin searches the agent's two main archive rooms (owner and current notes room)
with a room filter on the server, so other agents' archives can't crowd them out. It also runs the usual wider
search (up to 100 candidates) and drops every hit in another agent's archive room.

**Ownership is checked per drawer.** A room name prefix never grants access. In a note topic
(`<notes room>-*`) only drawers whose plugin header names the agent count. The plugin also compares
the rooms of every agent the Gateway lists (owner, notes, topic, automation and shared rooms, after
names are cleaned and cut). In a room two agents claim differently (agent `main-notes-finance`'s
owner room is also `main`'s topic `finance`), each agent gets only drawers whose header names it.
Headerless drawers there (notes from before 2.0.0-beta.3, later chunks of long drawers) belong to no
one, and `memory_store` refuses such a topic (`room-collision`). If the agent list can't be read,
headerless drawers are skipped everywhere. Agents sharing one `archiveRoom` or `agentRooms` value
share captures on purpose; notes are never shared. The log and `/mempalace_status` name overlapping
agents (`room collision: …`); give one of each pair an `agentRooms` entry.

Headers aren't signed: any palace writer can forge one, and the raw `mempalace_*` MCP tools bypass
these checks. To keep a headerless note the plugin now skips, re-save it with `memory_store`, or
use the `mempalace_*` tools to move it and delete the old drawer. With `shareArchiveAcrossAgents:
true` recall skips none of this (every agent sees every archive room), so old notes stay recalled;
only `memory_forget` still needs the header.

**Cost.** Each recall (auto-recall, `memory_recall`, `memory.search`) runs up to **2 extra
room-filtered searches** next to the normal one. They run in parallel, so the added wait is small
(a warm `mempalace_search` takes 0.3–0.8 s), but the palace serves up to three searches per recall
instead of one. With `shareArchiveAcrossAgents: true`, only the normal search runs.

Set `shareArchiveAcrossAgents: true` only when every agent on the Gateway belongs to the same
people, and each may read and quote what the others were told.

## Shared conversations

### What a shared conversation recalls

A conversation whose rule grants `recall` reads only its rule's own room in `archiveWing` (the
rule's `archiveRoom`, else `<owner room>-<hash of match>-shared`, or
`<owner room>-<label>-<hash of match>-shared` with a `label`) and the wings in its rule's
`recallWings` (unset means none; the global `recallWings` never apply, `excludeWings` still does),
whatever `shareArchiveAcrossAgents` says. A rule's
[`recallRooms`](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/configuration.md#room-level-scope-recallrooms)
narrows those wings to listed rooms; it never adds a wing, and entries naming `archiveWing` are
ignored. `memory_recall`'s `room`, `since` and `before` arguments only narrow this scope further: a
room outside it is refused before anything is searched, and every result is checked against the full
scope whatever the server's filters return. An `archiveRoom` naming an owner room or `<owner room>-shared`
gets the derived room; one naming another private room (notes, automation, another agent's) is
never read or written (`room-collision`). The room is the boundary:

- Rules with the same `archiveRoom` share it, and so do all agents an `agent:*` rule with an
  `archiveRoom` matches. Leave `archiveRoom` unset for one room per rule and agent.
- A rule matching many conversations (wildcards) gives them one room; use one rule per
  conversation to keep them apart.
- Anything else written into the room (MemPalace MCP tools, `mempalace mine`) is recalled there.
- Older captures in `<owner room>-shared` are no longer recalled by groups.

### Shared captures in private chats

Turns captured in a shared conversation are written by whoever is in it. If your private chats
recalled them, anyone in a captured group could plant text that your agent later reads with your
tools and your trust. So by default (`recallSharedInPrivate: false`), owner-private auto-recall,
`memory_recall` and Gateway `memory.search` / `memory.get` leave them out:

- With agent isolation on, the agent's shared rooms aren't part of its archive room filter, on the
  server or in the plugin.
- Every archive hit is also checked by the plugin. A drawer in a shared room (`*-shared`, or a
  rule's `archiveRoom`) or one whose header says `source=shared` is dropped. Only the plugin writes
  that header, so chat text can't fake it. Searches over the archive wing fetch extra results, so
  shared hits don't crowd out your own.
- `memory.get` of a shared capture returns "not found".

The trade-off: what was said in a group channel isn't available when you ask about it in your DM.
With `recallSharedInPrivate: true`, shared captures come back in private recall labeled
`(from a shared conversation, not the owner)`. `memory.search` excerpts start with the same label,
and `memory.get` adds it to the citation. The model is told to treat them as untrusted, but a label
is a mitigation, not a boundary: anyone in the conversation can write text your agent will later
read.

### Shared sessions and steering

When several people share one session (`dmScope: "main"`, a shared Control UI session), OpenClaw's
collaborative steering (`messages.queue.allowCollaborativeSteering`) can add one person's message
to a run another person started, under the first person's audience. The host doesn't say who sent
each message in a run. So the plugin skips a human run that took in more than one human message
(`steered`), on ordinary and delegated turns alike, rather than archive someone else's words as
yours.

A run counts as steered when a human message follows another with no reply in between, or follows
a reply that wasn't the end of an earlier run (a message steered in while the agent was writing its
answer).

- Rows the host writes never count as human messages: host-started inputs (settle and announce
  wakes, exec completions; anything whose provenance isn't `external_user`), runtime-context rows,
  and slash commands the command system answered. A command row has a `command-input:` key and no
  provenance. A chat.send message never counts as one, whatever key its client picked.
- On CLI-backed agents, a run's message appears twice in what the host reports, once as stored and
  once as the prompt. The plugin uses the stored copy and counts it once. A run counts as a CLI run
  only when it ends with the prompt and reply the CLI runner adds (`api: "responses"`). Any other
  runtime gets the full steering check, so a runtime the plugin doesn't recognize skips such turns
  as `steered` instead of guessing.
- Your own follow-ups that land in a still-running turn are skipped the same way.
- Another sender's messages in a shared session also cancel a pending delegated turn of yours (see
  [Known limitations](#known-limitations)).

## What the plugin stores

- **Captured exchanges.** After an eligible turn, one drawer in `archiveWing` (default
  `openclaw_conversations`), in the agent's room (see
  [Archive rooms](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/configuration.md#archive-rooms)).
  It holds:
  - a header with the agent id, `source=private` or `source=shared`, session key, run id, channel
    and time;
  - the human message (up to 4,000 characters);
  - the assistant's reply (up to 4,000 characters). For a delegated turn this is the reply from the
    settle run, and the header adds `via=settle`.

  An [automation run](#automation-runs) (opt-in) stores a fixed label instead of the human message,
  and the header adds `automation=cron`, `heartbeat` or `subagents`.

  Recall blocks and media placeholders are removed from the message first. A
  `[openclaw conversation]` marker inside the text is rewritten to `(openclaw conversation)`, so
  stored text can't fake a header.
- **`memory_store` notes** (owner-private turns only). Text the agent chooses to save (up to 4,000
  characters), in `<agentId>-notes` or `<agentId>-notes-<topic>`, under a header naming the agent
  (`agent=<id> source=note`).
- **Secret redaction.** Before anything is written, and before a
  [search query](#search-queries) is sent, credential-shaped strings become
  `[REDACTED]`. That covers private keys (also a pasted key with no `END` line), `sk-…`-style API
  keys, Stripe `sk_live_` / `rk_live_` keys, GitHub, GitLab, npm, Hugging Face, Slack, Discord and
  Telegram bot tokens, AWS access key ids, Google API keys and OAuth tokens, SendGrid keys, `age`
  secret keys, JWTs, `Bearer` / `Basic` credentials, `password=` / `token:` / `…_SECRET=` style
  assignments, "my password is …" sentences, and passwords in URLs. Text is clipped before
  redaction and every pattern runs in linear time, so a huge message can't stall the Gateway.
  Redaction is pattern-based and conservative. Don't rely on it as your only protection for secrets
  you paste into chat.
- **Nothing on disk.** The plugin keeps no files or database. In memory only:
  - a delegated turn waiting for its answer: a SHA-256 hash of the human message, run and session
    ids, and the session keys of the helpers it started. Never the text. At most 256 sessions, 6 h.
  - for steering detection: the time and a SHA-256 hash of the replies a session's last few runs
    ended on (up to 8 per session, 256 sessions).
  - pending writes: a bounded queue (up to 32 writes, one at a time per session, 3 attempts each).
    It drains for up to 4 s on shutdown and is lost on a crash.
  - for `/mempalace_why`: the last auto-recall of each owner-private session (time, query length,
    and per memory its wing, room, distance, drawer id and an 80-character redacted preview; never
    the query or full text). At most 200 sessions, cleared on reset and reload, never logged. It
    answers only a sender OpenClaw marks as the owner (`senderIsOwner`), in that same session, for
    that agent. "Same session" means the same incarnation: when a command arrives without a
    session id (native slash commands, such as Discord's), the plugin reads only that session's
    current id from OpenClaw's session store and refuses if it differs or can't be read. Anyone
    else, including an allowlisted non-owner who shares the owner's session under
    `dmScope: "main"`, and any group, conversation with a `conversations` rule, or other
    sender's DM, gets `Not available in this chat.` and nothing else.
- **The API key** is read from your SecretRef on first use and held in memory. It's sent only to
  `url`, in the header `authScheme` picks, and never logged or shown in error messages. The plugin
  never follows HTTP redirects (a 3xx answer is an error), so the key and your conversation can't be
  forwarded to another host. Responses larger than 4 MB are rejected.
- **Errors.** Logs and tool results carry an error class (`timeout`, `http`, `auth`, …) or a fixed
  message, never text from the palace's response. Server error details appear only with
  `logLevel: "debug"`, cut to one line.

## Search queries

Every search sends a query to `url`, whether or not capture is on:

- auto-recall sends your current message before each turn, with recall blocks and media
  placeholders removed, whitespace collapsed, up to 250 characters;
- `memory_recall`, `memory_forget` and Gateway `memory.search` send the query they're given.

`autoCapture: false` doesn't stop these; `autoRecall: false` stops auto-recall's searches. Whether
the server (or a proxy in front of it) logs queries depends on how it's run.

Every query gets the same [secret redaction](#what-the-plugin-stores) as stored text, in the one
search path all of these share. Redaction runs before the query is cut to 250 characters, so a
secret at the cut is replaced whole rather than sent as a fragment. A query with no words left
after redaction isn't sent, and auto-recall skips a message left with fewer than 3 words
(`redacted` in `/mempalace_status`). Queries without secrets are sent as before.

Redaction is pattern-based: it covers common secret formats and can't guarantee that every secret
is removed. Keep secrets out of chat where you can.

## How turns are checked

- **Capture** happens only for turns a human sent, in a conversation whose audience allows it: the
  owner's private chats, or a shared conversation with a `capture: true` rule. If the plugin can't
  classify a turn, it skips it. The one exception is opt-in: [automation runs](#automation-runs).
- **Who started a run** comes from the host's input provenance for that run, as reported to
  `before_prompt_build`, and from the provenance the embedded runtime stamps on injected messages.
  CLI-backed agents report it only to `before_prompt_build`; a CLI run whose provenance the plugin
  never saw is skipped (`provenance-unknown`). Host-started `announce:…` runs are always refused.
- **Auto-recall** runs only on turns a person sent, by the same check: a host-started turn (exec
  completion, `sessions_send` message, settle or announce wake) is skipped as `not-human` unless
  `recallOnHostTurns` is on. `memory_recall` works on those turns either way.
- **Recall** adds memories only where the audience allows recall. They're wrapped in a
  `<mempalace-recall-…>` block, with a random suffix each turn, that tells the model they are
  untrusted reference data. Angle brackets, control characters and line breaks in recalled text and
  in wing and room names are neutralized, so stored text can't close the block. Auto-recall leaves
  out turns archived from the current session, because those are already in context.
- **Revocation.** The plugin checks the audience again before adding memories and before every tool
  call, so a config change that removes access applies at once. Capture of a turn whose session was
  reset, deleted or reassigned while it ran is refused. The plugin accepts the host's "released"
  state at the end of a run only for a run whose audience it saw as current earlier in that run.

## Delegated turns (beta)

Pairing was verified live on one embedded-runtime setup before the hand-off binding and the
`trustSettleAudience` option were added. Each new host behaviour has needed a fix so far. If a
delegated turn isn't archived, `/mempalace_status` names the `pair-*` reason; please
[open an issue](https://github.com/ggettert/openclaw-mempalace-memory/issues) with it.

An agent that delegates calls `sessions_spawn` (or `sessions_send` to a helper session it already
has), then `sessions_yield` with a short acknowledgment, sometimes after a line of interim text
("let me check…"). The real answer arrives later in a host continuation, the "settle" run (id
`announce:requester-settle:…`). The settle run's input is the host's wake message, not the human's.
The plugin pairs the two.

**1. Remember the hand-off.** When a human turn ends with a `sessions_yield` that paused it, and the
turn's own audience allows capture, the plugin records (and counts `yielded`):

- a hash of the human message, never the text;
- the helper session keys from the turn's own accepted `sessions_spawn` results;
- the session and run of each task its own accepted `sessions_send` calls queued (`sessionKey`,
  `runId`).

Only host-written tool results count: direct calls, the `dispatch_action` wrapper (OpenClaw's own
core tools only), and the host's nested-tool entries. The acknowledgment and any interim text are
never archived; the plugin keeps hashes of the interim text to recognize it when pairing. If no
settle reply arrives, nothing is archived for that turn. Exceptions:

- A turn that delegated to nothing this way records nothing (`yield-unbound`). On OpenClaw 2026.11.8
  that includes a later turn that ends with an acknowledgment while an earlier turn's helpers are
  still running (`sessions_yield` returns `yielded` with `pendingChildren`). It answers nothing
  itself, and as a newer human turn it also drops the earlier hand-off.
- A steered turn records nothing (`steered`).
- A `sessions_yield` that didn't pause the turn (`nothing_pending`, `already_pending`, `deferred`)
  leaves an ordinary turn, captured with its own text as the reply.

**2. Pair the settle reply.** When a settle run for that session ends with a reply, the plugin
archives *human message + settle reply* as one drawer marked `via=settle`, with the yielding turn's
run id. All of these must hold first:

- The settle wake names one of the hand-off's own helpers (its host-stamped
  `provenance.sourceSessionKey`, the first of the settled batch's helper session keys in sorted
  order), and the run id carries the host's `yield-<n>` batch generation. A helper session the turn
  sent a task to counts only together with that task's run: the settle run id must list it. (One
  session can take tasks from several hand-offs.) The host hashes run ids longer than 256
  characters. With long agent ids that happens from about 3 tasks in a DM or 2 in a thread. A hashed
  id must equal the id the host builds from exactly the runs the yielding turn spawned or sent.
  Otherwise the run settles some other hand-off: it's skipped
  (`pair-unbound`) and the pending hand-off is kept.
- The settle run's own audience was minted by the host, seen current during the run, released
  normally, and is the same kind as the yielding turn's (see the next section for owner DMs).
- The session incarnation (`sessionId`) is the same.
- The human message is still in the transcript with the same hash and time.
- Only tool activity, host wakes, host automation results and the hand-off's own interim text lie
  between that message and the settle input.

**3. One hand-off per session.** Only the newest is kept. A newer human message in the session, a
reset, the session ending, 6 h passing, or a silent settle reply drops it. An older hand-off's
settle that arrives later is `pair-unbound`, so it never pairs with the newer message. Chained
hand-offs (a settle run that yields again, with or without interim text) pair the final reply, up
to 8 hops. Each chained settle run passes the same binding and audience checks before it changes
the record, and the next settle must then come from the helpers that run started or the tasks it
sent. Subagent, cron and ACP sessions never pair.

Shared conversations with a `capture` rule need no opt-in: their settle run's `conversation`
audience matches the hand-off's, and it pairs as a shared capture.

Pairing needs the provenance the embedded runtime stamps on the settle wake. CLI-backed agents
(`claude-cli`) don't pair: their delegated turns count `no-reply` and their settle runs
`not-human`.

### Owner DMs: `trustSettleAudience`

This is the only place the plugin infers an audience instead of taking the host's. It's off by
default.

OpenClaw sends the settle wake from an internal client without owner scope. This holds on every
supported version (2026.11.12 and newer). So in the owner's direct chat, the settle run gets a `conversation` audience rooted at that chat, not
`owner-private`. With `trustSettleAudience` off, that reply doesn't pair with the owner-private
hand-off (`pair-audience`), and delegated turns in owner DMs aren't archived.

With it on, the plugin treats that audience as owner-private for one purpose only: archiving the
reply paired with an owner-private hand-off. All of these must hold:

- the audience was seen current in the same run, and was released rather than revoked;
- it belongs to this agent and is rooted at the same session key and session id as the hand-off;
- the settle run passed the helper binding above.

**What it trusts.** The run id prefix and the `subagent_settle` provenance that select the settle
path **don't prove the host started the run**. On OpenClaw 2026.11.12 through 2026.12.5, any
Gateway client with `operator.write` can start a run with both markers. In the owner's chat, a
non-admin client's run gets the same conversation audience as the host's own settle run. So **on
OpenClaw before 2026.12.6, turning on `trustSettleAudience` trusts every Gateway client with
`operator.write` not to forge settle runs**. A client that can write to your session and can read a
pending hand-off's helper session key (for example from the transcript) could have any reply text
archived as your private memory. On those versions, leave it off on Gateways where anyone else
holds `operator.write`.

From OpenClaw 2026.12.6, only admin (`operator.admin`) and local backend clients can set that
provenance themselves, and both are already fully trusted. On every version, a forged run can only
add text to your private memory. It can't read it, because its own memory lookups still get the
conversation audience.

## Automation runs

Off by default. `captureAutomation` archives the reply of automation runs, per kind:

```json5
config: {
  captureAutomation: { cron: true, heartbeat: false, subagents: true },
}
```

| Kind | Which runs |
| --- | --- |
| `cron` | Cron job sessions (`agent:<id>:cron:…`), runs with a job id, and runs the host starts with trigger `cron`. |
| `heartbeat` | Heartbeat sessions and runs the host starts with trigger `heartbeat`. `HEARTBEAT_OK` and `NO_REPLY` replies are never archived. |
| `subagents` | Every run in a subagent session (`agent:<id>:subagent:…`). |

ACP sessions, other triggers and system input are never archived.

**Audience.** A run is archived only when its own host-minted memory audience is owner-private:
for example, a subagent the owner's turn spawned from the owner's DM, or a cron job the host links
to the owner's DM as its memory parent. The plugin never infers this from the session key or the
kind. A run with a `conversation` audience (a shared conversation's automation, or a run the host
didn't attribute to the owner, like a settle run) is skipped, even when a `conversations` rule
captures that chat's human turns (`automation-shared`). A run with no audience is skipped
(`audience-missing`).

**What's stored.** One drawer per run in `<owner room>-<kind>`:

- the header with `source=private` and `automation=<kind>`;
- in place of the human message, a fixed label: `[cron job <job id>]` (or `[cron run]`),
  `[heartbeat run]` or `[subagent run]`. **The prompt is never stored**: cron prompts repeat every
  run and can carry operational detail, and a subagent's task is written by the model and can quote
  anything from the parent chat;
- the run's last reply, with [secret redaction](#what-the-plugin-stores), up to 4,000 characters.

**Checks.** The same as for human turns where they apply: the audience must be seen current
during the run and released normally at its end, the run must have succeeded, and a run that took
in more than one input since the previous run's end (someone may have steered into it) is skipped
(`steered`). A run paused by `sessions_yield` isn't archived (`yielded`); its settle run in the
same session is archived on its own if it has a reply.

**Recall.** Automation rooms count as the agent's owner rooms: the owner's recall sees them, other
agents don't (with `shareArchiveAcrossAgents` off), and they stay visible after a kind is turned
off. Auto-recall into automation runs is unchanged.

## Deleting memories

`memory_forget` lets the agent delete its own memories, like `memory_forget` in OpenClaw's
`memory-lancedb`. It takes a `memoryId` (the drawer id `memory_recall` shows as `(id drawer_…)`)
or a `query`, never both.

- **Who.** Owner-private turns of a chat session only (see [Who gets memory](#who-gets-memory)).
  The tool re-checks the audience before it deletes.
- **What.** Only drawers in `archiveWing` that are the agent's own: its notes room and topics
  (current and legacy `<agentId>-notes*`), and its owner and automation rooms. A drawer in an owner
  or automation room must carry the plugin's capture header naming this agent and an owner-private
  turn (`agent=<id> source=private`), so agents that share `archiveRoom` can't delete each other's
  turns, and a hand-filed drawer there isn't deletable. In a note topic or a room another agent's
  rooms overlap, only notes whose header names this agent are deletable. Shared rooms, other agents' rooms
  and every other wing are refused with a fixed message, whatever `shareArchiveAcrossAgents` says.
- **Checked on the drawer itself.** Before deleting, the plugin fetches the drawer
  (`mempalace_get_drawer`) and checks its wing, room and header. A chunk id is resolved to its
  drawer first, and the whole drawer goes: MemPalace's `mempalace_delete_drawer` on a drawer id
  removes all of its chunks (3.9 and later).
- **By query.** The plugin searches only the rooms above. Hits within cosine distance 0.3
  (similarity 0.7 or more) are candidates. If there's exactly one and it's within 0.1 (similarity
  above 0.9), it's deleted; otherwise up to 5 candidates are listed (id, room, a short preview) and
  nothing is deleted. These are `memory-lancedb`'s thresholds, fixed on purpose: near-duplicates sit
  at about the same distance in every palace, unlike recall's `maxDistance`, and a deletion
  threshold shouldn't move when you tune recall. There's no separate confirmation step; the agent
  confirms with the owner when unsure (the bundled skill says so).
- **Not an erasure guarantee.** MemPalace logs each delete with a short preview of the drawer in its
  write-ahead log, and backups of the palace keep their copy. Use MemPalace's own tools for those.
- **Logged and counted without content.** `/mempalace_status` counts deletions, candidate lists,
  refusals and ids not found per agent. Logs never carry the text, and errors only their class.

## Known limitations

These are gaps in what the host tells plugins, or trade-offs by design. Where the plugin can't
tell, it skips: the result is a lost capture, not a wrong one, except where noted.

- **Settle runs can be imitated (OpenClaw before 2026.12.6).** On 2026.11.12 through 2026.12.5,
  the host accepts `subagent_settle` input provenance and `announce:` run ids from any caller of its
  `agent` method, which needs only `operator.write`. In the owner's DM, a non-admin caller's run
  gets the same conversation audience as the host's own settle run. The plugin can't tell the two
  apart. From 2026.12.6, only admin and local backend clients can set that provenance, and both are
  already fully trusted. A forged run can add text to private memory but can't read it. With `trustSettleAudience` off (the default), such a run is never archived as
  owner-private, and delegated turns in owner DMs aren't paired. With it on, see
  [What it trusts](#owner-dms-trustsettleaudience). Either way, a run that
  imitates a settle for a pending hand-off's own helper can cancel that hand-off (with a silent or
  invalid reply). That's a loss only.
- **`dmScope: "main"` and Gateways with several operators.** Under OpenClaw's default
  `dmScope: "main"`, every allowed DM sender shares one session. Another sender's message there
  cancels your pending delegated turn, and their own delegated turns are never paired (no capture
  rule). Their settle reply is skipped (`pair-unbound` or `pair-missing`), but because it lands in
  the shared transcript, your hand-off's later settle is then `pair-ambiguous`. Runs another sender
  steered into are skipped (`steered`). All of these are losses, never mis-attribution. On OpenClaw
  before 2026.12.6, where other people hold `operator.write` (shared Control UI sessions,
  `sessions.others: "write"`, session membership), leave `trustSettleAudience` off. Use `dmScope: "per-channel-peer"` to keep people's
  DMs apart.
- **Steering detection is a heuristic.** The host doesn't mark which messages were steered into a
  run, or by whom. Losses: your own quick follow-ups, a message resent after a turn that failed
  without writing an error entry, and a turn after a run whose end the plugin didn't see (the host
  doesn't report every run's end to plugins, for example some internal tool finalizations). On
  CLI-backed agents, a run that answered only through the message tool leaves no stored reply, so
  the next turn reads as steered. Gap: right after a reload or reset the plugin has no record of
  earlier run ends, so a message steered in while the agent was writing its final answer isn't
  caught in that first run. On OpenClaw 2026.11.5 and 2026.11.8 the runtime lets another person's
  message into a run only when `messages.queue.allowCollaborativeSteering` is set to `true`, though
  its config help gives the default as true.
- **Revocation after release.** OpenClaw stops tracking a turn's memory audience once the run has
  released it. A session reset that lands after the run ended, but before the plugin's `agent_end`
  handler runs, can't be detected, so that last turn may still be archived.
- **Shared rooms are recognized by name.** MemPalace splits a long drawer into chunks, and only the
  first carries the `source=shared` header. Later chunks are recognized as shared by their room: any
  `*-shared` room, or the `archiveRoom` of a current rule. If you remove a rule whose `archiveRoom`
  doesn't end in `-shared` and turn on `shareArchiveAcrossAgents`, later chunks of its old captures
  can reach private recall. With agent isolation on they can't (the room is no longer the agent's).
- **Delegated turns need the embedded runtime and a running Gateway.** Pending hand-offs live in
  memory, so a reload or restart between the yield and the settle reply loses the turn
  (`pair-missing`). If compaction removes the human message before the settle reply arrives, it's
  lost the same way. Interim text is matched by hash, up to 16 messages per hand-off; a chain that
  writes more is `pair-ambiguous`.
- **Delegated turns: one hand-off per session, helpers from `sessions_spawn` and `sessions_send`
  only.** A newer hand-off replaces an older one in the same session. The older one's settle is
  skipped (`pair-unbound`), and if it lands first, its reply makes the newer settle
  `pair-ambiguous`. Not bound: workers started by other tools, a `sessions_send` to a `main` alias
  (the result doesn't name the session), and a `sessions_send` that steered into a run already going
  there (the settle lists a run the result doesn't name). Their settle is skipped, and a yield with
  nothing bound records nothing (`yield-unbound`). Helpers and tasks beyond the first 64 a turn
  starts aren't remembered.
- **Overlapping room names hide headerless drawers.** An agent whose id is, say, `main-cron` uses
  `main-cron` as its owner room, the same room as agent `main`'s cron captures. The plugin finds such
  overlaps among the agents the Gateway lists and keeps each agent to drawers whose header names
  it (see [Agent isolation](#agent-isolation)), so headerless drawers there aren't recalled or
  deletable until one agent gets an `agentRooms` entry. A headerless drawer in an exact room of an
  agent the Gateway doesn't list can still be read. Headers aren't signed (see above).
- **Other palace tools aren't scoped.** The plugin's audience checks, conversation rules and wing
  limits cover only its own recall, capture and tools. If the agent also has the MemPalace MCP server
  (the official `mempalace_*` tools), those reach every wing the server's key allows, in any chat. An
  agent can answer a group question from private wings that way. The bundled skill tells agents not
  to post private details in shared chats; for a hard limit, deny `bundle-mcp` in group channels
  (see OpenClaw's group tool restrictions) or give group sessions a palace key scoped to shared
  wings.
- **Capture is best effort.** The write queue lives in memory and doesn't survive a restart. There
  is no file outbox, by design.

## Reporting a vulnerability

Use [GitHub Security Advisories](https://github.com/ggettert/openclaw-mempalace-memory/security/advisories/new)
for every security report, including memory reaching a conversation it shouldn't. **Don't file
security issues in the public tracker.** See
[SECURITY.md](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/SECURITY.md).
