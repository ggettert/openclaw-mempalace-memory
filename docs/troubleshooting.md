# Troubleshooting

When memory stops working, recall and capture are skipped quietly, so a chat never stalls. These
tools show you why.

- [`/mempalace_status`](#mempalace_status)
- [Skip reasons](#skip-reasons)
- [Log lines](#log-lines)
- [Common problems](#common-problems)
- [Slow or partial results](#slow-or-partial-results)

## `/mempalace_status`

A read-only chat command for owners. Gateway clients need `operator.read`. It doesn't contact the
palace; it reports what the plugin has seen since it loaded.

```text
mempalace-memory 2.1.2 (auto-recall on, auto-capture on)
conversation recall max age: 30 days
conversation rule rooms:
  conversations[0] → main: team-chat
  conversations[1] → main: main-christopher-57316fb7-shared
palace: last connect ok at 2026-11-23T18:00:01.112Z; last ok 2026-11-23T18:20:44.090Z; last error timeout at 2026-11-23T18:05:12.400Z; warm-up search ok 1
agent main: memory enabled
  recall: 41 injected, 9 no hits, last 2026-11-23T18:20:43.871Z; skipped: back-off 2, conversation-not-allowed 5, short-query 14, timeout 3
  recall distance: best injected <0.2 6, 0.2-0.3 11, 0.3-0.4 15, 0.4-0.5 7, 0.5-0.6 2; closest dropped 0.6-0.7 21, 0.7-0.8 12, none 17
  capture: 38 queued, 6 paired, 37 written, 1 already present, 0 dropped, 0 failed, last 2026-11-23T18:20:44.090Z; skipped: subagent 12, trigger:heartbeat 30, yielded 6
  forget: 2 deleted, 1 candidate lists, 1 refused, 0 not found, 0 failed
Counters reset when the plugin reloads.
```

**Header.** Version, and whether `autoRecall` / `autoCapture` are on. Turning either off isn't
counted per turn; the header shows it. With `captureAutomation`, the header ends with the kinds
that are on, for example `(auto-recall on, auto-capture on, automation capture: cron, subagents)`. If the live config is invalid, a
`config: INVALID, memory is off until fixed: …` line follows, with the reason.

**`conversation recall max age:`** Shown when `conversationRecallMaxAgeDays` is set: captures older
than this don't reach recall. The plugin doesn't count drawers the cut-off kept out; MemPalace
applies it.

**`conversation rule rooms:`** Shown when there are `conversations` rules: one line per rule (by its
index in `conversations`) with the archive room it captures to and recalls, for each agent it
applies to (agents the Gateway lists, `agentRooms` keys, and an agent the `match` names; at most 5,
the rest counted). `(room-collision, not archived)` marks a room the rule can't use, and
`no archive room (capture off)` a rule that doesn't capture (it recalls only its `recallWings`).
The `match` pattern itself isn't shown.

**`palace:`** The last connect, the last successful call and the last error, then the outcomes of
the start-up warm-up search once it has run (for example `warm-up search ok 1`, `no-palace 1`, or `timeout 1`).
Errors show their class only: `timeout`, `auth`, `http`, `protocol`, `tool`, `closed`, `config`, `no-palace` or `error`. A `tool`
error (the palace answered, but the tool reported an error) adds its
[reason code](#tool-error-reasons), for example `last error tool (storage) at …`, and a
`palace tool errors: storage 2, unknown 1` line counts tool errors per code since the plugin loaded. A refused
connection to a loopback `url` adds a fixed hint:
``last error http at 2026-12-01T22:30:00.000Z (is `mempalace serve` running?)``
(see [Common problems](#common-problems)).
While MemPalace answers `No palace found`, `last error no-palace at …` and a second line follow:
``palace: connected, but MemPalace reports no palace yet. Save a memory or run `mempalace init`. If you've already saved memories, check MemPalace's palace path.``
It goes away after the next successful write or search (see [Common problems](#common-problems)).

**`recall:`** Auto-recall only. `injected` counts turns that got memories, `no hits` turns where
nothing was close enough, then skips by [reason](#skip-reasons).

**`recall distance:`** Two histograms of cosine distance, for tuning `maxDistance`.

- Buckets: `<0.2`, `0.2-0.3`, `0.3-0.4`, `0.4-0.5`, `0.5-0.6`, `0.6-0.7`, `0.7-0.8`, `0.8-1.0`
  and `>=1.0` (lower bound included). Empty buckets are left out.
- `best injected`: per recall that added memories, the distance of the closest one.
- `closest dropped`: per completed recall, the closest in-scope hit that `maxDistance` cut. `none`
  means nothing in scope was within 0.2 past the cut-off.
- To see dropped hits, auto-recall asks the server for hits up to 0.2 past `maxDistance`, with 8
  more results per search, and throws them away unread. If a search comes back full with fewer
  in-range hits than it would otherwise return, the plugin repeats it without the margin, so this
  never changes what is recalled.
- Distances only, never queries, drawer ids or content.

**`capture:`** Auto-capture only. `queued` writes accepted, `paired` delegated turns paired with
their settle reply, `written` new drawers, `already present` drawers the palace already had,
`dropped` writes refused because the queue was full or stopping, `failed` writes that gave up
(after 3 attempts, or while stopping) and capture errors, then skips by reason.

**`forget:`** `memory_forget` calls, shown once the agent has used it. `deleted` drawers removed,
`candidate lists` queries that listed choices and deleted nothing, `refused` ids outside the agent's
own notes and captured turns (see
[Deleting memories](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#deleting-memories)),
`not found` unknown ids and queries with no candidate, `failed` palace errors. These are tool
outcomes, not skip reasons.

**`recall back-off:`** Shown only while the agent has recall failures since its last successful
search. It gives the state of the agent's recall breaker, the number of failures in a row and the
error class of the latest one (a reason code, never server text):

- `not yet, 2 failures in a row, last timeout`: below the threshold. Each turn still searches.
- `backing off 20s after 5 failures in a row, last timeout`: recall is paused for this agent, and
  turns skip as `back-off`, for about the time shown.
- `window over, next recall retries, after 5 failures in a row, last timeout`: the pause is over and
  the next search for this agent tries again.

See [Recall back-off](#recall-back-off) for how it works.

**Limits.** Counters live in memory, per agent: up to 64 agents and 40 reasons each. Anything
beyond that is grouped as `other`. They reset when the plugin reloads (any config edit). Gateway
`memory.status` carries the same counters in its health details, for operators and the agent's
owner-private sessions.

The command is named `mempalace_status`, not `mempalace`, so it doesn't shadow the official
MemPalace skill's `/mempalace` command. If the config is invalid when the plugin loads, the
command doesn't exist (see [Common problems](#common-problems)).

## Skip reasons

The first time an agent skips recall or capture for a reason, the plugin logs one `info` line.
Later skips for the same reason are only counted:

```text
mempalace-memory: capture skipped for agent main: audience-missing (further skips of this kind are counted, not logged)
```

Lines name the agent id and the reason only, never message content, session keys, URLs or keys.
At most 256 agent-and-reason pairs are logged; after that, new ones are only counted.
`logLevel: "warn"` or `"error"` hides these lines. Past 40 reasons for one agent, new ones are
counted under `other`.

### Who may use memory

| Reason | Where | Meaning |
| --- | --- | --- |
| `conversation-not-allowed` | both | A shared conversation that no `conversations` rule opts in for this kind of access. Also expected for turns the host starts in a chat, such as subagent settle and announce runs: the host gives them a `conversation` audience, even in your own DMs, so the plugin doesn't offer them `memory_recall` and doesn't auto-recall. |
| `audience-missing` | both | The turn had no memory audience (for example, missing or stale session lineage). |
| `audience-other-agent` | both | The turn's memory audience belongs to another agent. |
| `audience-stale` | both | The audience is no longer current. For capture, this covers a session that was reset, deleted or reassigned while the turn ran; such turns are not archived. |
| `audience-unavailable` | both | The host couldn't confirm the audience right now (a reset was pending). |
| `audience-<kind>` | both | The host gave the turn an audience kind the plugin doesn't grant memory to (anything other than owner-private or conversation). |
| `not-seen-live` | both | The run's memory audience was already released. For capture: the plugin never saw it current during the run, so it can't tell a normal end from a revocation. |
| `config-invalid` | both | The live config doesn't parse. Memory is off until it's fixed; the status header says why. |
| `memory-disabled` | both | `memory.search.enabled` is `false` for the agent. |
| `incognito` | both | An incognito session. Never recalled into, never captured. |
| `stopped` | both | The plugin instance was stopping (for example, during a config reload). |
| `no-tool-authority`, `tool-policy` | recall | The turn's tool policy doesn't allow `memory_recall`, although the turn's audience may recall. When the plugin itself withheld the tool (the audience may not recall, or memory is off for the agent), recall counts that audience reason or `memory-disabled` instead. |

### Recall

| Reason | Meaning |
| --- | --- |
| `not-human` | The host started the turn, not a person: an exec completion, a `sessions_send` message from another agent, a settle or announce wake (`announce:…` run id) or other system input. The host says so in the run's input provenance. Its text isn't what anyone asked, so it isn't searched. `memory_recall` still works on these turns; `recallOnHostTurns: true` turns auto-recall on for them. |
| `provenance-unknown` | The host didn't report who started the turn, and the runtime doesn't stamp it on messages either (CLI-backed agents). Skipped rather than guessed, as for capture. |
| `no-text` | The message has no text (for example, image only). |
| `short-query` | Fewer than 3 words (see [tune the recall cut-off](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/faq.md#how-do-i-tune-the-recall-cut-off)). |
| `redacted` | At least 3 words, but fewer than 3 once secrets were redacted from the search query, so nothing was sent (see [search queries](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#search-queries)). |
| `timeout`, `error` | This search failed, and only this turn skips. A timeout or a connection, auth or protocol error counts toward the agent's [recall back-off](#recall-back-off); the third in a row starts it. Errors the palace returns for one request (for example, a rejected wing name) don't count. |
| `back-off` | Recall failed several times in a row, so it is paused for this agent: 5 s at first, doubling up to 60 s while failures continue (see [Recall back-off](#recall-back-off)). |
| `scope-changed` | A conversation's rule changed while the palace answered: hits the live rule doesn't allow were dropped, or, when another rule (or none) now matches, the whole recall (`memory_recall` then returns `scope-changed`). |

### Recall back-off

Each agent has a recall breaker, so one slow or cold search doesn't leave the agent without memory
for a minute, while a palace that keeps failing isn't asked again on every turn.

- **What counts.** A search (auto-recall, `memory_recall`, `memory_forget` by query or
  `memory.search`) that times out or fails with a connection, HTTP, auth, protocol or
  config error (`timeout`, `http`, `auth`, `closed`, `protocol`, `config`). An error the palace
  returns for one request (`tool`, for example a rejected wing name) neither counts nor resets the
  count.
- **Below the threshold.** The first and second failure in a row skip only their own turn (counted
  as `timeout` or `error`). The next turn searches again.
- **Trip.** The third failure in a row pauses search for the agent for 5 s. Each further failure
  doubles the pause, up to 60 s: 5, 10, 20, 40, 60, 60 … s. Each pause has equal jitter: half of it
  is fixed and half is random, so it lasts between half and all of that step (for example 2.5–5 s for
  the first). While paused, auto-recall skips as `back-off`, `memory_recall` and `memory_forget` by
  query return `back-off`, `memory.search` fails with `back-off`, and `memory.status` reports
  `degraded`.
- **Retry.** When a pause ends, the next search for the agent goes to the palace. If it fails, the
  next, longer pause starts. If it succeeds, the breaker closes.
- **Reset.** Any successful search for the agent (auto-recall, `memory_recall`, `memory_forget` by
  query or `memory.search`) resets the count and the pause, including one that finds nothing. Only
  a search that reached the palace counts: a query that is empty or nothing but redacted secrets is
  answered locally with no results, and neither resets nor counts as a failure.
- **Shared.** All of those paths use the same breaker for an agent, so they pause and recover
  together. Other agents aren't affected. A failed `memory_forget` search counts toward the
  breaker like any other search, and also as a `forget` failure in the status. `memory.get`,
  captures, `memory_store` and `memory_forget` by id don't use it.
- **Visible.** The `recall back-off:` line in `/mempalace_status` and the log lines `recall failed 3
  times in a row …` (warn, once when it trips) and `recall recovered …` (info, once when it closes).
  The state lives in memory and resets when the plugin reloads.

### Capture: not a human turn

These are expected. Only turns a person sent are archived, unless `captureAutomation` turns on
cron, heartbeat or subagent runs; then those runs go through the [automation](#capture-automation-runs)
checks instead.

| Reason | Meaning |
| --- | --- |
| `subagent`, `automation`, `acp`, `heartbeat` | A subagent, cron or scheduled job, ACP or heartbeat session. |
| `trigger:<name>` | The run wasn't started by a user message, for example `trigger:heartbeat`. `trigger:missing` means the host didn't say. |
| `no-session-key` | The run has no session key. |
| `not-human` | The host started the run, not a person: a subagent settle or announce run (`announce:…` run id), a `sessions_send` message, an exec completion or other system input. The host says so in the run's input provenance. |
| `provenance-unknown` | CLI-backed agents only. The plugin never saw who started this run (its prompt-build hook didn't run, for example with `allowPromptInjection: false`), and the CLI runtime doesn't record it on the message. The turn is skipped rather than guessed. |
| `no-agent-id` | The run had no agent id. Counted under `agent unknown`. |

### Capture: nothing to archive

| Reason | Meaning |
| --- | --- |
| `failed-turn` | The run failed. |
| `no-messages` | The run reported no messages. |
| `no-user-text` | The human message has no text (for example, image only). |
| `no-reply` | The run wrote no assistant text: it only called tools, or a `sessions_yield` didn't pause it. Also delegated turns on CLI-backed agents, which can't pair. |
| `silent-reply` | The reply was a silent marker (`NO_REPLY`, `HEARTBEAT_OK`). |
| `room-collision` | A `memory_store` topic that overlaps another agent's room (refused; pick another topic or give one agent an `agentRooms` entry), or a shared-conversation turn whose room is an owner, notes, notes-topic or automation room of an agent the Gateway lists (a rule `archiveRoom` such as `ops` or `main-cron`, or a long name cut to 60 characters). Not archived, and the conversation recalls nothing from the archive wing. Rename the rule `archiveRoom` (or the cut names, see the `is cut to` warning). |
| `steered` | The run took in more than one human message (a second one with no reply in between, or one after a reply that didn't end an earlier run), so someone else may have steered into it. See [Shared sessions and steering](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#shared-sessions-and-steering). A steered turn that yields records no hand-off. |

### Capture: automation runs

With [`captureAutomation`](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#automation-runs)
on for a kind, its runs can also count the audience reasons above and `steered`, `no-reply`,
`silent-reply`, `room-collision` (the automation room is an owner, notes or shared room), and:

| Reason | Meaning |
| --- | --- |
| `automation-shared` | The run's audience is a shared conversation whose rule captures human turns. Automation runs are archived only with an owner-private audience. |
| `no-input` | The run reported no input message. |
| `yielded` | The run paused with `sessions_yield`. Not a loss: its settle run in the same session is archived on its own. |

### Capture: delegated turns

See [Delegated turns](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#delegated-turns-beta).

| Reason | Meaning |
| --- | --- |
| `yielded` | Not a loss. The turn handed off with `sessions_yield`; its answer will come from the settle run. `paired` counts the captures that followed. |
| `yield-unbound` | A turn (or chained settle run) paused by `sessions_yield` without an accepted `sessions_spawn` or `sessions_send` result to bind its settle to, for example workers started some other way. Nothing is recorded; the hand-off is lost. |
| `pair-missing` | A settle reply with no pending hand-off (plugin reload, or a newer human message replaced it), or whose human message is no longer in the transcript. |
| `pair-stale` | A different session incarnation (the session was reset in between). |
| `pair-expired` | More than 6 h since the hand-off. |
| `pair-ambiguous` | Other input or assistant text lies between the human message and the settle reply. |
| `pair-audience` | The settle run's audience is a different kind from the hand-off's. Includes an owner DM with `trustSettleAudience` off. |
| `pair-hops` | More than 8 chained hand-offs. |
| `pair-unbound` | A settle run for some other hand-off. Its wake doesn't name a helper that the pending hand-off's own `sessions_spawn` calls started (or a session its own `sessions_send` calls sent a task to, with that task's run listed in the settle run id), or its run id lacks the host's `yield-<n>` generation. Examples: an older hand-off's helpers finishing after a newer one, or another sender's under `dmScope: "main"`. The pending hand-off is kept. |

## Log lines

All lines start with `mempalace-memory:`. None carry message content, session keys, the URL or
keys.

| Line | Level | Meaning |
| --- | --- | --- |
| `registered (provider mempalace-memory, lazy connect)` | info | The plugin loaded with a valid config. |
| `connected` | info | The background warm-up reached the palace. |
| `warm-up failed, will retry lazily: …` | warn | The palace didn't answer at start. The first real call tries again. |
| `palace reports "No palace found" (new palace, or MemPalace can't open it)` | info | The start-up warm-up search got `No palace found`. See [Common problems](#common-problems). |
| `warm-up search failed, the first recall may be slow: …` | info | The start-up warm-up search (see [Slow or partial results](#slow-or-partial-results)) didn't finish. Nothing else changes: no back-off starts, and the first real search pays the server's cold start instead. |
| `disabled until configured (…)` | warn | The config is missing or invalid at load. The plugin does nothing else. |
| `live config is invalid; recall, capture and memory tools are off until it is fixed: …` | warn | A running instance read an invalid config. Repeats at most every 10 minutes per error. |
| `recall failed for agent <id>, will back off after 3 in a row: …` | info | The first failed search of a streak for this agent (timeout, connection, auth or protocol error). Only that turn skips. Further failures of the same streak go to debug. |
| `recall failed 3 times in a row for agent <id>, backing off <n>s (doubling up to 60s while it keeps failing): …` | warn | The agent's recall breaker tripped: recall, `memory_recall`, `memory_forget` by query and `memory.search` pause for this agent (see [Recall back-off](#recall-back-off)). Logged once per streak, not for each later failure. |
| `recall recovered for agent <id> after <n> failures in a row; back-off cleared` | info | A search succeeded after the breaker had tripped; recall is back to normal. |
| `recall failed for agent <id>: …` | warn | The palace rejected only this request (a tool error, such as a rejected wing name). The line ends with the error's reason code, for example `mempalace_search: tool error (storage)` (see [Tool error reasons](#tool-error-reasons)). It doesn't count toward the back-off. |
| `<key> is longer than 60 characters as a room name and is cut to "<room>"` | warn | A configured room name (`archiveRoom`, an `agentRooms` value or a rule `archiveRoom`) is over the room limit and is cut. Logged once per name. |
| `conversations[<i>].recallRooms[<j>] names a wing the rule's recallWings don't grant, so it recalls nothing; …` | warn | `recallRooms` only narrows `recallWings`. Add the wing to the rule's `recallWings`, or remove the entry. Logged once per entry. |
| `conversations[<i>].recallRooms[<j>] names the archive wing and is ignored; …` | warn | A conversation reads only its own room in `archiveWing`; `recallRooms` can't add others. Remove the entry. |
| `<n> pairs of agents have overlapping archive rooms: "<a>" and "<b>" (…)` | warn | Two agents claim a room differently (for example agent `main-notes-x` and `main`'s note topics, or two long ids cut to one name). There each agent recalls and forgets only drawers whose header names it. Give one agent of each pair an `agentRooms` entry. Names at most 3 pairs; also shown as `room collision:` in `/mempalace_status`. |
| `could not read the Gateway's agent list (…)` | warn | Room overlaps can't be checked, so headerless archive drawers are skipped until the agent list reads again. |
| `capture <job> dropped: …` | warn | A write gave up after 3 attempts, or while the plugin was stopping. |
| `capture queue full or stopped; dropped <job>` | warn | 32 writes were already pending, or the plugin was stopping. |
| `memory_store failed for agent <id>: …` | warn | A `memory_store` write failed. |
| `memory_forget failed for agent <id>: …` | warn | A `memory_forget` lookup, search or delete failed. Nothing was deleted unless the palace finished the delete before the error. |
| `stopped with <n> capture writes unfinished` | warn | Writes still pending after the 4 s drain on shutdown. |
| `service restarted after stop; resuming` | info | OpenClaw stopped and restarted the plugin's service during a reload. The plugin opens a new palace connection, runs the warm-up again and goes on. Counters are kept. |

With `logLevel: "debug"`, debug lines appear at `info`, prefixed `[debug]`, including the server's
error details cut to one line.

### Tool error reasons

When the palace answers a call with a tool-level error, the warn line and `/mempalace_status` show
`tool error (<code>)`. The code comes from a fixed list: the plugin matches the server's message
(cut to one line of 200 characters) against fixed words and shows only the code, never the text.
The tool result the model gets still says only `tool`. Tool errors never start the recall back-off.
To see the server's own message, set `logLevel: "debug"` and wait for the error to recur, or check
the server's log.

| Code | Matched words (first match wins, in this order) | What to check |
| --- | --- | --- |
| `timeout` | timed out, timeout, deadline exceeded | The server gave up on its own deadline. Look for slow searches or a busy server. |
| `rate-limited` | rate limit, too many requests, throttled, quota, 429 | A proxy or the server is limiting requests. Check its limits. |
| `not-found` | not found, does not exist, no such drawer/wing/room, unknown drawer/wing/room/tool | A drawer, wing or source the call named isn't there, or the server doesn't have the tool (an older MemPalace version). |
| `storage` | sqlite, chroma, database, disk, I/O, corrupt, integrity, locked, no space left, HNSW, vector or diverged index, collection | The palace's database or vector index: a locked or corrupt database, a full disk, an index that needs repair. Check the server log and `mempalace status`. |
| `invalid-argument` | invalid, must be, must not, is required, requires, expected, (not) supported, cannot be combined, out of range, malformed, too long/short/many/large | The server rejected an argument, for example a wing name. Often a version mismatch between plugin and server. |
| `internal` | internal, exception, traceback, unexpected | A server-side bug. Check the server log. |
| `unknown` | anything else, or no message | Turn on `logLevel: "debug"` to see the server's message. |

## Common problems

**No `registered` line, or `disabled until configured (…)`.**
The config is missing or invalid. The text in brackets says which key. Common causes: `hooks` put
inside `config`, a wing name with a character outside letters, digits, space, `_ . -`, or an
`http://` URL to a host that isn't loopback. Check `plugins.slots.memory` is `"mempalace-memory"`,
and if you use `plugins.allow`, that it lists `"mempalace-memory"`.

**`/mempalace_status` doesn't exist.** The plugin loaded with an invalid config and registered
only a placeholder. Fix the config; the plugin reloads on save.

**`config: INVALID` in the status.** An edit broke the config while the plugin ran. Memory is off
(it never falls back to the old config) until you fix the key named in the line.

**401 right after upgrading from 2.0.0-alpha.3 or earlier.** The key is now sent as
`Authorization: Bearer` by default. Older versions always sent `X-Api-Key`. If your server or
proxy reads `X-Api-Key`, set `authScheme: "x-api-key"`. The status shows `last error auth`, and
`memory_recall` returns `error: auth`.

**`last error auth`, or a 401 / 403.** See
[fix a 401 or 403](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/faq.md#how-do-i-fix-a-401-or-403).

**`palace: connected, but MemPalace reports no palace yet`.** MemPalace answered searches and status
with `No palace found`. It gives that answer in two cases, and the plugin can't tell which:

- **A new palace.** `mempalace serve` creates the palace on its first write. Save a memory (or let
  auto-capture write a turn), or run `mempalace init <dir>`. The line goes away after the next
  successful write or search.
- **A palace MemPalace can't open.** If you've already saved memories, MemPalace is likely pointed
  at the wrong palace path, or failed to open the palace. Check the palace path MemPalace uses and
  the `mempalace serve` output.

Meanwhile recall, `memory_recall`, `memory_forget` by query and `memory.search` find nothing (no
back-off starts), and `memory.status` reports `degraded` with the same advice, not `ready`.

**Plugin says it can't reach the palace on localhost.** The log shows
``warm-up failed, will retry lazily: network error (ECONNREFUSED) (is `mempalace serve` running?)``
and the status the same hint after `last error http`. Nothing listens at the `url`'s host and port:
the hub isn't running, or it runs on another port.

- Start it: `mempalace serve` (127.0.0.1:8765 by default; `--port` to change it).
- Check it answers: `curl http://127.0.0.1:8765/healthz` should print `ok`.
- Make the port in `url` match the hub's. Use `127.0.0.1` or `localhost`;
  `mempalace serve --host ::1` doesn't start on MemPalace 3.12.0.
- A `timeout` instead means something is listening but not answering in time. The hint is a fixed
  string with no host or port, and appears only for a refused connection to a loopback `url`.

**Local hub fails behind a proxy.** For example, the log shows `HTTP 502` and the status
`last error http`. The plugin uses Node's built-in
`fetch` and doesn't read proxy variables itself. If the Gateway's `fetch` goes through
`HTTP_PROXY` / `HTTPS_PROXY` (for example with `NODE_USE_ENV_PROXY=1`), calls to a loopback `url`
can be sent to the proxy, which can't reach your hub. Add `127.0.0.1,localhost` to `NO_PROXY`
(and `no_proxy`) in the Gateway's environment.

**Recall never adds anything.**

- `skipped: tool-policy` or `no-tool-authority`: the turn could recall, but its tool policy
  removed `memory_recall`. Allow it (for example with `tools.alsoAllow`). In 2.0.0-alpha.6 and
  earlier, `tool-policy` also counted turns whose audience can't recall (for example settle runs,
  now `conversation-not-allowed`); adding `memory_recall` to the tool policy doesn't change those.
- Lots of `short-query`: expected for short messages.
- `no hits` high and `closest dropped` buckets just above your cut-off: raise `maxDistance` in
  steps of 0.05.
- For one turn: `/mempalace_why` in the owner's private chat shows what was recalled, with
  distances, or the skip reason (for example `nothing recalled: skipped (short-query).`). Anyone
  else is refused.
- No recall line at all for the agent: check `hooks.allowPromptInjection` isn't `false`, and that
  `autoRecall` is on.

**Recall adds unrelated memories.** Run `/mempalace_why` to see their distances. Lower
`maxDistance`, and keep raw code mirrors in `excludeWings`. See [tune the recall cut-off](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/faq.md#how-do-i-tune-the-recall-cut-off).

**`memory_recall`, `memory_store` or `memory_forget` is missing.** They're offered only where the
turn's audience allows them. `memory_store` exists only in the owner's private chats, and
`memory_forget` only in the owner's private chat sessions (not subagent, cron, ACP or heartbeat
sessions). In a shared chat, `memory_recall` needs a rule with `recall: true`. Also check the tool
policy and `memory.search.enabled` for the agent.

**`memory_forget` says the memory "can't be forgotten here".** The drawer isn't one of the agent's
own notes or owner-private captured turns: a shared room, another agent's room or turn, a hand-filed
drawer in the owner room, or another wing. That's by design; delete it with the MemPalace tools if
you mean to.

**`memory_recall` says "Memory recall is unavailable right now."** The tool result names why:
`not-allowed` (access changed since the tool was offered), `wing-out-of-scope` (the `wing`
argument is invalid or outside `recallWings` / `excludeWings`, or a conversation's `recallRooms`
names no room in it), `room-out-of-scope` (the `room` argument can't hold anything this chat may
recall, for example an owner or another conversation's room in a group), `back-off` (recall failed
several times in a row and is paused, see [Recall back-off](#recall-back-off)), or an error class.
A malformed `room`, `since` or `before` gets its own message naming the argument
(`invalid-argument`), never the value.

**Nothing in a group chat.** Expected. Shared conversations need a `conversations` rule. Look for
`conversation-not-allowed` in the status.

**Claude CLI agents don't capture.** You need OpenClaw 2026.11.10 or newer (before that, the
status shows `audience-missing`). `provenance-unknown` means `hooks.allowPromptInjection` is off;
turn it back on.

**A delegated turn wasn't archived.** Look for a `pair-*` reason in the status and the
[delegated-turn table](#capture-delegated-turns). In your own DMs,
`pair-audience` is expected unless you turned on `trustSettleAudience` (read
[what it trusts](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#owner-dms-trustsettleaudience)
first).

**Captures fail against a local `mempalace serve`.** A hub started with `--read-only` hides the
tools that write. Restart it without the flag.

## Slow or partial results

- **Slow `get_drawer` on MemPalace 3.9.0.** An upstream bug (#2619) makes `mempalace_get_drawer`
  take 7–10 s for any drawer id. It's fixed in 3.11.0 (PR #2650); on 3.12.0 a get takes about
  10–20 ms. 3.12.1 is the supported minimum. `memory.get` has its own `getTimeoutMs` (default 3 s);
  on an older server, set it to `15000`. When it times out, the get fails with a "memory get unavailable" error (never "not found"), and recall
  doesn't back off. Auto-recall and `memory_recall` use search results only and never call
  `get_drawer`.
- **Slow writes.** `mempalace_add_drawer` takes about 10 s on 3.9.0 and about 8.5 s on 3.12.0 (the
  server checks for duplicates), and concurrent adds wait for each other on the server. So writes
  use a 30 s timeout. At shutdown the capture queue drains for 4 s (the host gives plugin services
  5 s on reload). A write still running then is abandoned by the plugin, but may still complete on
  the server.
- **Search latency.** A warm `mempalace_search` takes 0.3–0.8 s. The first search a server handles
  after a quiet period is much slower, because it loads its embedding model and vector index. So when
  the plugin starts, a background warm-up runs the MCP `initialize` handshake and then one search with
  a fixed query (`limit: 1`, its result dropped unread) and a deadline of 15 s, or `recallTimeoutMs`
  if longer. It only counts the outcome (`warm-up search` in `/mempalace_status`) and never logs
  the query or results. Its failure doesn't count toward the back-off. A recall that arrives while
  the warm-up is still running can still time out, but one timeout only skips that turn (see
  [Recall back-off](#recall-back-off)).
- **Fewer memories than `recallLimit`.** With `prefix*` patterns or more than 8 exact
  `recallWings`, the plugin runs one search over all wings (up to 100 candidates) and filters the
  results itself. If most close matches are out of scope, fewer come back.
- **Extra searches with agent isolation.** With `shareArchiveAcrossAgents: false` (the default),
  each recall runs up to 2 extra room-filtered searches in parallel: little added wait, up to 3×
  the search load on the palace.
- **Wing names with `-` became `_`.** MemPalace 3.12 stores new wing names with hyphens turned into
  underscores (`my-wing` becomes `my_wing`), and drawer ids follow. Wing matching in
  `recallWings` / `excludeWings` accepts either spelling.
