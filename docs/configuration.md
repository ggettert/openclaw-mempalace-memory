# Configuration reference

Every option of `mempalace-memory`, with its default and what it accepts. For task-style examples,
see the [FAQ](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/faq.md).

- [Where the config lives](#where-the-config-lives)
- [Options](#options)
- [Names of wings and rooms](#names-of-wings-and-rooms)
- [Archive rooms](#archive-rooms)
- [Conversation rules](#conversation-rules)
- [`memory_recall` arguments](#memory_recall-arguments)
- [Settings outside `config`](#settings-outside-config)
- [When changes apply](#when-changes-apply)

## Where the config lives

Options go under `plugins.entries.mempalace-memory.config` in `~/.openclaw/openclaw.json` (JSON5):

```json5
{
  plugins: {
    slots: { memory: "mempalace-memory" },
    entries: {
      "mempalace-memory": {
        enabled: true,
        hooks: { allowConversationAccess: true },
        config: {
          url: "https://palace.example.com/mcp",
          apiKey: { source: "store", provider: "default", id: "MEMPALACE_API_KEY" },
        },
      },
    },
  },
}
```

- Unknown keys are rejected.
- `url` and `apiKey` aren't marked `required` in the manifest schema on purpose. A config without
  them turns the plugin off (it logs `disabled until configured (…)`) instead of failing Gateway
  config validation.
- The manifest schema (`openclaw.plugin.json`) and `src/config.ts` accept exactly the same values.
  A test checks this.

## Options

### Connection

| Key | Default | Accepts | What it does |
| --- | --- | --- | --- |
| `url` | none (required) | An absolute URL | MemPalace MCP endpoint, for example `https://palace.example.com/mcp`. Must be `https`. Plain `http` is allowed only for `localhost`, `127.0.0.1` and `[::1]`. Must not contain a user name or password. |
| `apiKey` | none | A SecretRef `{ source, provider, id }` with `source` one of `env`, `file`, `exec`, `store`; or a literal string | The server's token. Required unless `url` is loopback (`localhost`, `127.0.0.1`, `[::1]`). Without it, no auth header is sent. Prefer a SecretRef. Must be one line of printable ASCII; surrounding whitespace is trimmed. A key with inner spaces, line breaks or control characters is rejected, and the error never shows the key. |
| `authScheme` | `"bearer"` | `"bearer"` or `"x-api-key"` | How the key is sent. `bearer` sends `Authorization: Bearer <key>`, which is what the official `mempalace serve` expects. `x-api-key` sends `X-Api-Key: <key>`, for servers or proxies that expect that header. 2.0.0-alpha.3 and earlier always sent `X-Api-Key`. Ignored when there's no `apiKey`. |

The key is resolved on first use, not at load. After a 401 or 403 answer, the plugin resolves the
SecretRef again, so rotating the secret doesn't need a restart.

The server must offer MCP over streamable HTTP with the `mempalace_search`, `mempalace_get_drawer`,
`mempalace_add_drawer` and `mempalace_status` tools. The official `mempalace serve` does.

### Recall

| Key | Default | Accepts | What it does |
| --- | --- | --- | --- |
| `autoRecall` | `true` | boolean | Add relevant memories to each eligible prompt. |
| `recallOnHostTurns` | `false` | boolean | `false`: auto-recall runs only on turns a person sent. Turns the host starts (exec completions, `sessions_send` messages from other agents, settle and announce wakes, other system input) are skipped as `not-human`: their text isn't what anyone asked, so it pulls in loosely related memories. `true`: auto-recall runs on them too, which can help when another agent's `sessions_send` carries real task content. The `memory_recall` tool works on those turns either way. |
| `recallLimit` | `3` | integer 1–10 | Memories auto-recall adds per prompt. The `memory_recall` tool has its own `limit` argument (default 5, max 10); see [`memory_recall` arguments](#memory_recall-arguments). |
| `maxDistance` | `0.6` | number 0.05–2 | Cosine-distance cut-off. Lower is stricter. Sent to the server and checked again by the plugin. The right value depends on your palace; see [tune the recall cut-off](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/faq.md#how-do-i-tune-the-recall-cut-off). |
| `recallTimeoutMs` | `3000` | integer 200–30000 | Search timeout in ms, for auto-recall, `memory_recall` and Gateway `memory.search`. A timeout or connection error skips recall for that turn; three in a row start a [back-off](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/troubleshooting.md#recall-back-off) for that agent (5 s, doubling up to 60 s). |
| `getTimeoutMs` | `3000` | integer 200–60000 | Timeout in ms for Gateway `memory.get` only (`mempalace_get_drawer`). A timeout fails that one get and doesn't start the back-off. 3.12.1 is the supported minimum; on an older 3.9 or 3.10 server, set `15000` (see [slow `get_drawer`](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/troubleshooting.md#slow-or-partial-results)). |
| `conversationRecallMaxAgeDays` | unset (no limit) | integer 1–36500 | Recall captured conversations only from the last N days: auto-recall, `memory_recall` and Gateway `memory.search` send `since` (now minus N days) to MemPalace on searches of the plugin's capture rooms in `archiveWing`. Older captures stay in the palace, and Gateway `memory.get` still reads them by id. Notes (the agents' `memory_store` notes rooms and their topic rooms) and every other wing recall whatever their age. A `memory_recall` `since` with a `Z` or offset that is later than the cut-off applies instead. Needs a MemPalace server whose `mempalace_search` accepts `since`. See [keep old conversations out of recall](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/faq.md#how-do-i-keep-old-conversations-out-of-recall). |
| `recallWings` | unset (all wings) | Up to 50 wing names or `prefix*` | Only recall from these wings. With up to 8 exact names, the plugin runs one search per wing. Otherwise it runs one wider search (up to 100 candidates) and filters the results. |
| `excludeWings` | `["source-*"]` | Up to 50 wing names or `prefix*` | Never recall from these wings. Wins over `recallWings`. Setting it replaces the default, so keep `"source-*"` if you want it. |

### Capture and archive

| Key | Default | Accepts | What it does |
| --- | --- | --- | --- |
| `autoCapture` | `true` | boolean | Archive the last user/assistant exchange after each eligible successful turn. |
| `archiveWing` | `"openclaw_conversations"` | A wing name | Wing that auto-capture and `memory_store` write to. |
| `archiveRoom` | the agent id | A room name | Room for the owner's captured turns when `agentRooms` doesn't name one. See [Archive rooms](#archive-rooms). |
| `captureAutomation` | all off | Object with booleans `cron`, `heartbeat`, `subagents` | Also archive automation runs of these kinds: cron jobs, heartbeat runs, and runs in subagent sessions. Only runs whose own memory audience is owner-private are archived. The drawer holds a label for the run (for example `[cron job daily-report]`), never its prompt, and the run's reply, in `<owner room>-cron`, `-heartbeat` or `-subagents`. See [Automation runs](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#automation-runs). Needs `autoCapture`. |
| `agentRooms` | unset | Object of agent id → room name, up to 100 entries | Archive room per agent, and the base of its notes room (`<room>-notes`). Handy when agents have generated ids. Keys are matched like OpenClaw agent ids (trimmed, lower-cased). Two keys that normalize to the same agent must name the same room. |

### Who sees what

| Key | Default | Accepts | What it does |
| --- | --- | --- | --- |
| `shareArchiveAcrossAgents` | `false` | boolean | `false`: each agent recalls only its own rooms in `archiveWing`. Curated wings are unaffected. Costs up to 2 extra room-filtered searches per recall. `true`: every agent sees every agent's archived conversations and notes. |
| `recallSharedInPrivate` | `false` | boolean | `false`: the owner's private chats (auto-recall, `memory_recall`, Gateway `memory.search` / `memory.get`) never see turns captured in shared conversations. `true`: they do, labeled `(from a shared conversation, not the owner)`. |
| `conversations` | `[]` | Up to 50 rules | Opt group chats, channels, threads and other people's DMs into recall and/or capture. See [Conversation rules](#conversation-rules). |
| `trustSettleAudience` | `false` | boolean | Pair delegated turns in the owner's DMs (needed on every supported OpenClaw version). **On OpenClaw before 2026.12.6, turning it on trusts every Gateway client with `operator.write` not to forge settle runs.** On those versions, turn it on only if no one but you holds `operator.write`. From 2026.12.6, only admin and local backend clients can forge them. See [Delegated turns](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#delegated-turns-beta). |

The [privacy and security guide](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md)
explains these in full.

### Logging

| Key | Default | Accepts | What it does |
| --- | --- | --- | --- |
| `logLevel` | `"info"` | `debug`, `info`, `warn`, `error` | The plugin drops its own log lines below this level. OpenClaw discards plugin `debug` logs, so with `debug` the plugin writes its debug lines at `info`, prefixed `[debug]`. `warn` and `error` also hide the `registered` and `connected` lines and the one-time skip lines. |

## Names of wings and rooms

- `archiveWing`, `archiveRoom`, `agentRooms` values, rule `archiveRoom` and `label` values and the
  names in `recallWings` / `excludeWings`: 1–80 characters from letters, digits, space, `_`, `.`
  and `-`, starting with a letter or digit. Wing lists may end a name with `*` to match a prefix.
- Rule `recallRooms` entries are `wing/room` or `wing/room*`, each part a name as above. Only the
  room may end in `*` (a prefix); the wing is always exact.
- Rooms are written lower-cased. Characters other than letters, digits, `_`, `.` and `-` become
  `-`, and a room starts and ends with a letter or digit (MemPalace rejects anything else).
- Rooms are at most 60 characters. A longer name is cut, and the plugin logs a warning naming the
  config key (`agentRooms["<id>"] is longer than 60 characters as a room name and is cut to …`).
  Names up to 80 characters are still accepted, so check the warning: two long names that share
  their first 60 characters end up in the same room.
- The plugin's suffixes always survive the cut: for `<room>-notes`, `<room>-shared`,
  `<room>-<hash>-shared`, `<room>-<label>-<hash>-shared`, `<room>-cron` / `-heartbeat` /
  `-subagents` and `<notes room>-<topic>`, only the part in front is shortened, never the suffix. So a long
  `agentRooms` value still gets a notes room and a shared room of its own (for example, the first
  54 characters plus `-notes`). A topic is cut to whatever fits after `<notes room>-`; if the notes
  room is 59 or 60 characters long, no topic fits and notes with a topic go to the notes room
  itself.
- `recallWings` and `excludeWings` compare names without case, and treat `-`, `_`, space and `.`
  as the same character. MemPalace 3.12 stores new wing names with `-` turned into `_`
  (`my-wing` becomes `my_wing`), so this matches either spelling. For example, `source-*` also
  excludes `source_docs` and `Source.Docs`. The defaults already use `_`.

## Archive rooms

Everything the plugin writes goes to `archiveWing`, in one of four kinds of room:

- **Owner room.** The owner's own captured turns. It's `agentRooms[<agentId>]`, else
  `archiveRoom`, else the agent id.
- **Notes room** `<agentRooms[<agentId>]>-notes`, else `<agentId>-notes`. What the agent saves with
  `memory_store`. If the agent passes a `room`, it becomes a topic inside its notes:
  `<notes room>-<topic>`, e.g. `assistant-notes-travel`. The agent can't write to any other room.
  `archiveRoom` doesn't change it: agents that share `archiveRoom` still keep separate notes.
  Up to 2.0.0-alpha.4, notes always went to `<agentId>-notes`, even with `agentRooms`. Drawers
  there aren't moved, and the owner still recalls them.
- **Shared rooms.** Turns captured in a shared conversation go to the matching rule's
  `archiveRoom`, else `<owner room>-<hash of match>-shared`, or `<owner room>-<label>-<hash of
  match>-shared` when the rule has a [`label`](#readable-room-names-label). `/mempalace_status`
  lists each rule's room per agent. They never go to an owner or notes room:
  a rule room naming an owner room gets the derived room, and one naming a notes room isn't
  archived (`room-collision`). If cutting a long name makes the shared room an owner room, the turn
  isn't archived (skip reason `room-collision`). Up to 2.0.0-alpha.4, `<owner room>-shared` wasn't
  cut, so an owner room over 53 characters got a longer shared room; the owner's shared scope
  still includes it.
- **Automation rooms** `<owner room>-cron`, `<owner room>-heartbeat` and `<owner room>-subagents`,
  only with [`captureAutomation`](#capture-and-archive). Like the other suffixes, the kind always
  survives the 60-character cut. If an automation room would be an owner, notes or shared room
  (for example an `agentRooms` value or a rule `archiveRoom` named `main-cron`), the run isn't
  archived (`room-collision`).

**What `memory_forget` can delete.** Only drawers in `archiveWing` that belong to the agent:

- its notes room, current and legacy (`<agentId>-notes`), and its note topics
  (`<agentId>-notes-*`). In a topic, or a room another agent's rooms overlap, only notes whose
  header names this agent (`agent=<id> source=note`);
- its owner room and automation rooms, and there only turns the plugin captured for this agent in
  an owner-private chat (the drawer's header must say `agent=<this agent>` and `source=private`), so
  agents that share `archiveRoom` can't delete each other's turns.

Never shared rooms, other agents' rooms or other wings. There's no option for this scope or for the
query thresholds; see
[Deleting memories](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#deleting-memories).

```json5
config: {
  // ...
  archiveRoom: "shared",            // agents not listed below
  agentRooms: {
    // turns in "assistant", notes in "assistant-notes"
    "bot-1f2e3d4c-5b6a-4789-9abc-def012345678": "assistant",
    "research": "research-notes",
  },
}
```

## Conversation rules

`conversations` is a list of rules. The first rule whose `match` fits the conversation's session
key wins. A shared conversation that matches no rule gets no memory. The owner's private chats
ignore these rules.

| Rule key | Default | What it does |
| --- | --- | --- |
| `match` | none (required) | Pattern over the session key (see below). |
| `recall` | `false` | Auto-recall in this conversation, and offer the `memory_recall` tool. |
| `capture` | `false` | Archive this conversation's turns into a shared room. Never offers `memory_store`. |
| `recallWings` | none | Wings this conversation may recall besides its own room. The global `recallWings` never apply; the global `excludeWings` still does. Unset, or listing `archiveWing`, gives the rule's own room (if it captures); a list without `archiveWing` leaves it out. See [What a shared conversation recalls](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#what-a-shared-conversation-recalls). |
| `recallRooms` | none (whole wings) | Up to 50 `wing/room` or `wing/room*` entries that limit `recallWings` to those rooms. See [Room-level scope](#room-level-scope-recallrooms). |
| `archiveRoom` | `<owner room>-<hash of match>-shared` | Room this conversation captures to and recalls from. An owner room or `<owner room>-shared` gives the derived room; a notes, automation or other agent's room is never used (`room-collision`). |
| `label` | none | A readable name for the derived room: `<owner room>-<label>-<hash of match>-shared`. Only used when `archiveRoom` doesn't set the room. See [Readable room names](#readable-room-names-label). |

**How `match` works.**

- The pattern is split into segments at `:`. Each segment is a literal, `*` (exactly one segment)
  or `**` (any number of segments, including none).
- Wildcards can't be part of a segment. `…:channel:123*` is rejected, because it would also match
  channel `1234`.
- The whole key must match. Matching ignores case.
- Literal characters: letters, digits, `_ . @ + -`. Up to 200 characters in total.

**Session keys.** OpenClaw session keys look like `agent:<agentId>:<channel>:<kind>:<id>`:

- `agent:main:discord:channel:1234567890`
- `agent:main:slack:channel:C0123ABCD`, plus `…:thread:<ts>` for a thread session
- `agent:main:whatsapp:group:<jid>`, `agent:main:signal:group:<groupId>`
- `agent:main:slack:direct:<userId>` for another person's DM, when `session.dmScope` gives each
  sender their own session

Rules match the conversation's **root** session key as OpenClaw records it. End a pattern with
`:**` to cover a channel and the thread sessions under it (`agent:*:discord:channel:123:**`).
Leave it off to match the channel only. To find a key, look at the session list in the Control UI,
or use the `sessions_list` tool. The same rule shape works on every channel.

Under the default `session.dmScope: "main"`, DMs from other people share the agent's main session
(`agent:<id>:main`). You can't opt in one person's DM without opting in all of them. Use
`dmScope: "per-channel-peer"` for rules per person.

### Room-level scope (`recallRooms`)

Wings are coarse. A group may need one topic room from a wing without the rest of it:

```json5
conversations: [
  {
    match: "agent:*:discord:channel:123:**",
    recall: true,
    capture: true,
    recallWings: ["openclaw_conversations", "projects", "decisions"],
    // projects: only the alpha rooms; decisions: only "release". Nothing else from either wing.
    recallRooms: ["projects/alpha*", "decisions/release"],
  },
]
```

- **It only narrows `recallWings`.** A wing must be in the rule's `recallWings` (exactly or through a
  `prefix*`) for its rooms to be recalled. Once `recallRooms` is set, the rule recalls only the listed
  rooms of those wings. A wing in `recallWings` with no `recallRooms` entry isn't recalled at all.
  An entry whose wing `recallWings` doesn't grant recalls nothing; the plugin logs a warning naming
  the entry.
- **The rule's own room isn't affected.** In `archiveWing` a conversation only ever reads its own
  room. That room still follows `recallWings` (unset or listing `archiveWing` includes it). Entries
  naming `archiveWing` are ignored, with a warning, so they can't reach an owner, notes or other
  conversation's room.
- **`excludeWings` still wins.**
- **`wing/room*`** matches every room in that wing whose name starts with `room`. Rooms are
  case-sensitive, like MemPalace's room filter. An empty list (or one with only ignored entries)
  leaves just the rule's own room.
- **Both auto-recall and `memory_recall` apply it.** Owner-private chats ignore it, like every
  conversation rule.
- **Searches.** MemPalace filters one wing and one room per search. Exact rooms get a search each,
  up to 8 in total, so MemPalace applies the room filter and a big wing can't crowd the room out.
  Past that, or for a `room*` prefix, the plugin runs one wider search per wing (up to 100
  candidates) and keeps only the listed rooms. The scope is the same either way; a wider search can
  find fewer matches in a large wing.

### Readable room names (`label`)

A rule without `archiveRoom` captures to `<owner room>-<hash of match>-shared`, such as
`main-57316fb7-shared`. That's unique, but it doesn't say whose conversation it is. A `label` keeps
the hash and adds a name:

```json5
{ match: "agent:*:discord:direct:1553410874826301440", recall: true, capture: true, label: "christopher" }
// captures to main-christopher-57316fb7-shared (for agent main)
```

- The label is cleaned like a room name (lower case, other characters become `-`) and cut to 24
  characters. The owner room is shortened before `-<hash>-shared` is, so the hash and suffix always
  survive the 60-character limit.
- Rules without `label` keep exactly the room they had. The plugin doesn't derive a label from
  `match` on its own, since that would move existing rooms.
- **Adding a label to an existing rule moves its future captures to the new room.** Earlier captures
  stay in the old `<owner room>-<hash>-shared` room, which that conversation no longer recalls (the
  owner still does with `recallSharedInPrivate`). To keep reading them, leave the rule unlabeled, or
  set `archiveRoom` to the old room name.
- `archiveRoom` wins over `label`. A label that would turn the room into an owner room or a notes
  topic (for example `notes`, giving `main-notes-…`) is ignored.

`/mempalace_status` lists the room each rule archives to, per agent, under
`conversation rule rooms:` (for example `conversations[0] → main: main-christopher-57316fb7-shared`).

## `memory_recall` arguments

| Argument | What it does |
| --- | --- |
| `query` | Required. Short search text. Secrets are redacted before it's sent. |
| `limit` | 1–10, default 5. |
| `wing` | Search one wing only. A wing outside the chat's scope returns `wing-out-of-scope`. |
| `room` | Search one room only (in `wing`, or in every wing the chat may recall). A room outside the chat's scope returns `room-out-of-scope`. |
| `since` | Only memories filed on or after this time. |
| `before` | Only memories filed before this time. |

- **They only narrow.** Each argument adds a filter to the chat's scope; every other check (audience,
  conversation rule, `recallRooms`, agent isolation, `excludeWings`, shared captures in private
  chats) still applies to every result. In a shared conversation, an owner, notes, automation,
  other agent's or other conversation's room is refused before anything is searched.
- **`room`** is sent to MemPalace as given, and MemPalace compares it exactly (case-sensitive), so
  use the name the results show. The plugin checks it again on every result.
- **`since` / `before`** take an ISO date (`2026-04-01`) or datetime (`2026-04-01T09:30`,
  `2026-04-01T09:30:00`, optionally with up to six fraction digits, `Z` or an offset such as
  `+02:00`). Anything else, including a blank value, returns a message naming the argument. The
  plugin only checks the format and passes them to MemPalace, which filters on each drawer's filing
  time (`filed_at`): `since` inclusive, `before` exclusive, a time without an offset in the server's
  time zone, and drawers without a filing time left out. A window with nothing in it returns no
  results; one MemPalace refuses because `since` isn't earlier than `before` returns
  `since must be earlier than before`. Needs a MemPalace server whose `mempalace_search` accepts
  `since` and `before`.
  With `conversationRecallMaxAgeDays`, captured conversations use the later of `since` and the cut-off
  when `since` has a `Z` or offset; a `since` without one (a date, or a time in the server's time zone)
  isn't compared, so captured conversations use the cut-off and everything else uses `since`. With a
  `before` earlier than the cut-off, captured conversations return nothing; notes and other wings are
  searched as usual.
- Auto-recall never uses them.

## Settings outside `config`

These live elsewhere in `openclaw.json` but affect the plugin.

- **`plugins.slots.memory: "mempalace-memory"`** selects this plugin as the memory plugin. If you
  use a `plugins.allow` list, add `"mempalace-memory"` to it.
- **`plugins.entries.mempalace-memory.hooks`** sits next to `config`, not inside it.
  - `allowConversationAccess: true` is required. It lets the plugin read the turn
    (`before_prompt_build`, `llm_input`, `agent_end`).
  - `allowPromptInjection` (default `true`). `false` turns off auto-recall. Auto-capture keeps
    working, except on CLI-backed agents (`claude-cli`): there the plugin needs this hook to tell
    human turns apart, and skips turns as `provenance-unknown` without it.
- **Tool policy.** If your tool policy uses a strict profile or allow list, allow `memory_recall`,
  `memory_store` and, if you want agents to delete their own memories, `memory_forget` (for example
  with `tools.alsoAllow`). Auto-recall runs only when the turn's tool policy allows `memory_recall`.
  `memory_forget` is declared side-effecting, like `memory_store`; deny it to keep agents from
  deleting anything.
- **Per-agent switch.** An agent with `memory.search.enabled: false` (in its agent entry, or
  inherited from the top-level `memory.search`) gets no recall, capture or memory tools.
- **Agent skill.** The manifest declares the shipped skill with `"skills": ["./skills"]`.
  `skills.entries.mempalace-memory.enabled: false` turns it off.

## When changes apply

- **On save, no restart.** Under OpenClaw's default hybrid config reload, editing
  `plugins.entries.mempalace-memory` (including `config`) re-registers the plugin. The old instance
  drains its capture queue for up to 4 s and a new one starts with the new settings, connection
  settings included. The `/mempalace_status` counters start again from zero. A turn that was in
  flight during the edit may not be captured.
- **Within one instance**, the plugin re-reads its config on every turn. The connection settings
  (`url`, `apiKey`, `authScheme`) and `logLevel` are the exception: they are read when the instance
  loads.
- **Invalid config fails closed.** An edit that doesn't parse (for example, a typo in a wing name)
  never falls back to the last good config.
  - If the edit re-registers the plugin, the new instance logs `disabled until configured (…)` and
    does nothing.
  - If a running instance reads an invalid config (for example, with config reload off),
    auto-recall, auto-capture, the memory tools and Gateway `memory.search` / `memory.get` stay off until
    it's valid again. The plugin logs a `warn` naming the problem (at most once per 10 minutes per
    error, never with secrets), and `/mempalace_status` shows `config: INVALID …`.
- **Turning the plugin entry off** (`enabled: false`) stops recall and capture right away.
