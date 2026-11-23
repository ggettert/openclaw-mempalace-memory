# openclaw-mempalace-memory

[![npm version](https://img.shields.io/npm/v/@ggettert/openclaw-mempalace-memory.svg)](https://www.npmjs.com/package/@ggettert/openclaw-mempalace-memory)
[![CI](https://github.com/ggettert/openclaw-mempalace-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/ggettert/openclaw-mempalace-memory/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

An [OpenClaw](https://github.com/openclaw/openclaw) memory-slot plugin backed by a remote
[MemPalace](https://github.com/MemPalace/mempalace) server over HTTPS MCP. It recalls relevant
memories into your agent's prompt, archives your conversations with the agent into the palace,
and gives the agent `memory_recall` / `memory_store` tools.

Package: `@ggettert/openclaw-mempalace-memory` · Plugin id: `mempalace-memory`

> **Status: 2.0 prerelease (`2.0.0-alpha.x`).** Config keys may still change before 2.0.0. See
> [CHANGELOG.md](./CHANGELOG.md).

---

## Why this exists

OpenClaw's bundled memory plugins keep memory on the Gateway host. If you already run a MemPalace
server (shared across machines, agents or tools, with its own wings, rooms and knowledge graph),
you want OpenClaw to read from and write to *that*, not to a second store.

This plugin is a thin adapter. It is deliberately small (about 1,200 lines) and modeled on
OpenClaw's bundled `memory-lancedb`, so it behaves like a first-party memory plugin:

- **Auto-recall.** Before each of your prompts, it searches the palace and prepends the closest
  memories as clearly marked, untrusted reference data.
- **Auto-capture.** After each successful turn you sent, it archives that user/assistant exchange
  (with secrets redacted) into a wing you choose.
- **Tools and Gateway memory.** `memory_recall` and `memory_store` tools, plus Gateway
  `memory.search` / `memory.get` / `memory.status` and Active Memory support.
- **Private by default.** Memory works in the agent owner's private chats. Group chats, channels,
  threads and other people's DMs get nothing unless you opt them in per conversation.
- **Fail-soft.** Registration never throws and makes no network calls. A slow or unreachable
  palace skips recall for the turn instead of stalling it.

---

## Quick start

### 1. Requirements

- OpenClaw **2026.11.5** or newer (see [Compatibility](#compatibility)).
- A MemPalace server that serves MCP over streamable HTTP at an `https://…/mcp` URL and accepts an
  API key in the `X-Api-Key` header. Version 3.11 or newer is recommended.

### 2. Install

```bash
# From ClawHub (OpenClaw's default source for package names)
openclaw plugins install @ggettert/openclaw-mempalace-memory@alpha

# Or from npm
openclaw plugins install npm:@ggettert/openclaw-mempalace-memory@alpha
```

While only prereleases exist, pass the `@alpha` tag or an exact version
(`@2.0.0-alpha.1`); OpenClaw won't install a prerelease from an unversioned npm spec. After a
stable release, `openclaw plugins install @ggettert/openclaw-mempalace-memory` is enough.

When the Gateway loads the plugin, OpenClaw logs a warning that it **can't verify where this
plugin came from**. That's expected for every third-party plugin: it means "not an official OpenClaw
plugin", not "tampered with". Review it with `openclaw plugins inspect mempalace-memory`. npm
releases are built in GitHub Actions and published with
[provenance](https://docs.npmjs.com/generating-provenance-statements), so you can check which
commit a version came from on its npm page.

### 3. Store the API key

Keep the key out of `openclaw.json` by using a SecretRef. With OpenClaw's shared secret store:

```bash
# Paste the key, then Ctrl-D. A protected secret is write-only once saved.
openclaw secrets store set MEMPALACE_API_KEY --kind secret --value-file -
```

Any SecretRef source works (`env`, `file`, `exec`, `store`); see the OpenClaw
[secrets docs](https://docs.openclaw.ai/gateway/secrets).

### 4. Enable it as the memory slot

In `~/.openclaw/openclaw.json` (JSON5):

```json5
{
  plugins: {
    // If you use a plugins.allow allowlist, add "mempalace-memory" to it.
    slots: { memory: "mempalace-memory" },
    entries: {
      "mempalace-memory": {
        enabled: true,
        hooks: {
          // Required: lets the plugin read the turn in before_prompt_build (recall) and agent_end (capture).
          allowConversationAccess: true,
          // Default true. false disables auto-recall injection.
          allowPromptInjection: true,
        },
        config: {
          url: "https://palace.example.com/mcp",
          apiKey: { source: "store", provider: "default", id: "MEMPALACE_API_KEY" },
        },
      },
    },
  },
}
```

`hooks` sits next to `config`, not inside it. Restart the Gateway, then check the log for
`mempalace-memory: registered` and `mempalace-memory: connected`. If the config is missing or
invalid, the plugin logs `mempalace-memory: disabled until configured (…)` and does nothing else.

If your tool policy uses a restrictive profile or allowlist, allow `memory_recall` and
`memory_store` (for example with `tools.alsoAllow`). Auto-recall only runs when the turn's tool
policy allows `memory_recall`.

---

## Agent skill

The package ships a short agent skill, `mempalace-memory`
([`skills/mempalace-memory/SKILL.md`](skills/mempalace-memory/SKILL.md)). It teaches agents how to
use the plugin:

- `memory_recall` (palace) vs `memory_search` (local notes files), and that auto-recall already adds
  a few memories;
- when `memory_store` is worth it, and how to write a self-contained drawer;
- that recalled text is untrusted reference data;
- never to store secrets, and that shared chats have no memory unless a rule enables it.

`openclaw.plugin.json` declares it with `"skills": ["./skills"]`. OpenClaw loads plugin skills only
while the plugin is enabled and, for a memory plugin, selected in `plugins.slots.memory`. Plugin
skills have the lowest precedence, so a bundled, managed, agent or workspace skill with the same name
replaces it. Turn it off with `skills.entries.mempalace-memory.enabled: false`. To check it, run
`openclaw skills check`. See [Skills](https://docs.openclaw.ai/tools/skills#plugins-and-skills).

### Works with the official MemPalace OpenClaw skill

MemPalace has its own OpenClaw skill, `mempalace`
([integrations/openclaw](https://github.com/MemPalace/mempalace/tree/main/integrations/openclaw),
[guide](https://mempalaceofficial.com/guide/openclaw.html)). It works through the MemPalace MCP
server's full toolset. The two work together and their names don't collide:

- **This plugin and `mempalace-memory`**: the automatic layer (auto-recall and conversation
  archiving) plus the simple `memory_recall` / `memory_store` tools, scoped by the memory audience.
- **The official skill and the MCP server**: the full palace toolset, including knowledge-graph
  facts, diaries, maintenance and setup.

When both are installed, `mempalace-memory` points agents to the official skill for anything beyond
quick search and store.

---

## Configuration

Keys live under `plugins.entries.mempalace-memory.config`. Unknown keys are rejected.

| Key | Default | Description |
| --- | --- | --- |
| `url` | — (required) | MemPalace MCP endpoint, e.g. `https://palace.example.com/mcp`. Must be `https`; plain `http` is allowed only for `localhost`, `127.0.0.1` and `[::1]`. Must not contain credentials. |
| `apiKey` | — (required) | SecretRef `{ source, provider, id }` (preferred; `source` is `env`, `file`, `exec` or `store`) or a literal string. Sent as the `X-Api-Key` header. Resolved lazily on first use and re-resolved after a 401/403, so rotating the secret doesn't need a restart. |
| `autoRecall` | `true` | Prepend relevant memories to each eligible prompt. |
| `autoCapture` | `true` | Archive the last user/assistant exchange after each eligible successful turn. |
| `recallLimit` | `3` | Memories injected per prompt by auto-recall (1–10). The `memory_recall` tool has its own `limit` argument (default 5, max 10). |
| `recallTimeoutMs` | `3000` | Search timeout in ms (200–30000), for auto-recall, `memory_recall` and Gateway `memory.search`. A timeout or error skips the turn and starts a 60 s per-agent back-off. |
| `getTimeoutMs` | `15000` | Timeout in ms for Gateway `memory.get` (`mempalace_get_drawer`) only (200–60000). A get timeout fails that get and does not start the back-off. |
| `maxDistance` | `1.0` | Cosine-distance cut-off (0.05–2). Sent to the server and enforced again on the client. Lower is stricter. |
| `recallWings` | unset (all wings) | Allow list of wings to recall from: exact names or `prefix*`, up to 50. With up to 8 exact names, the plugin runs one search per wing. Otherwise it runs one wider search and filters the results. |
| `excludeWings` | `["source-*"]` | Wings never recalled, same syntax. Always wins over `recallWings`. Setting it replaces the default, so keep `"source-*"` if you want it. |
| `archiveWing` | `openclaw_conversations` | Wing that auto-capture and `memory_store` write to. |
| `archiveRoom` | the agent id | Room for auto-captured turns when neither a `conversations` rule nor `agentRooms` names one. (`memory_store` defaults to the room `<agentId>-notes`, and the agent may pick another room.) |
| `agentRooms` | unset | Map of agent id → archive room for that agent's captured turns, up to 100 entries. Useful when agents have generated ids. Keys are normalized like OpenClaw agent ids (trimmed, lower-cased). See [Archive rooms](#archive-rooms). |
| `conversations` | `[]` | Opt-in rules for shared conversations. See [Shared conversations](#shared-conversations). |
| `logLevel` | `info` | `debug`, `info`, `warn` or `error`. The plugin drops its own messages below this level. OpenClaw's host discards plugin `debug` logs, so with `debug` the plugin writes its debug diagnostics at `info`, prefixed `[debug]` (see [Status and diagnostics](#status-and-diagnostics)). `warn` and `error` also hide the one-time skip lines. |

Wing and room names in `archiveWing`, `archiveRoom`, `agentRooms` values and `recallWings` are 1–80 characters from
letters, digits, space, `_`, `.` and `-`, starting with a letter or digit. Rooms are written
lower-cased, with other characters replaced by `-`, up to 60 characters.

### Archive rooms

Auto-captured turns go to `archiveWing`. The room is the most specific of:

1. the matching `conversations` rule's `archiveRoom`
2. `agentRooms[<agentId>]`
3. `archiveRoom`
4. the agent id

```json5
config: {
  // ...
  archiveRoom: "shared",            // agents not listed below
  agentRooms: {
    "bot-1f2e3d4c-5b6a-4789-9abc-def012345678": "assistant",
    "research": "research-notes",
  },
}
```

**Wing-name matching.** MemPalace 3.12 normalizes new wing names (`my-wing` is stored as
`my_wing`). To match either spelling, `recallWings` and `excludeWings` compare names
case-insensitively and treat `-`, `_`, space and `.` as the same character. So `source-*` also
excludes `source_docs` and `Source.Docs`, and `my-wing` matches `my_wing`. The defaults already
use underscore names.

**Live changes.** Every option except `url` and `apiKey` is re-read on each turn, so toggling
`autoRecall`, `autoCapture`, the wing scope or `conversations` applies to the next turn. `url` and
`apiKey` are fixed when the plugin registers.

**Per-agent opt-out.** An agent with `memory.search.enabled: false` (in its agent entry, or
inherited from the top-level `memory.search`) gets no recall, capture or memory tools.

`url` and `apiKey` aren't marked `required` in the manifest schema on purpose. A config without
them soft-disables the plugin instead of failing Gateway config validation.

### Who gets memory

Every path uses the **memory audience** that OpenClaw attaches to the turn. The plugin never
guesses it from ids.

| Turn | Default |
| --- | --- |
| **Owner-private**: the agent owner's own DMs with the agent, Control UI chats, `openclaw agent exec` | Recall, capture and both tools. |
| **Shared conversation**: group chats, channels, threads, and DMs from anyone other than the owner | Nothing. No recall, no capture, no tools, unless a `conversations` rule opts it in. |
| Subagents, cron/scheduled jobs, ACP sessions, heartbeats, incognito sessions, system- or session-injected input | Never captured. Incognito sessions are never recalled into either. |
| Turns with no audience (for example, missing or stale session lineage) | Nothing. |

Gateway `memory.search` / `memory.get` (used by Active Memory and the Control UI) follow the same
rule as `memory-lancedb`: operators and owner-private sessions of the same agent only.
`conversations` rules don't widen them.

### Shared conversations

`conversations` is a list of opt-in rules (up to 50). The first rule whose `match` glob matches
the conversation's session key wins. A conversation that matches no rule gets nothing.

| Rule key | Default | Description |
| --- | --- | --- |
| `match` | — (required) | Glob over the conversation's session key. `*` matches any run of characters (including `:`), the whole key must match, and matching is case-insensitive. Allowed characters: letters, digits, `* : _ . @ + -` (up to 200). |
| `recall` | `false` | Auto-recall in this conversation, and offer the `memory_recall` tool. |
| `capture` | `false` | Auto-capture this conversation's human turns, and offer the `memory_store` tool. |
| `recallWings` | global `recallWings` | Replaces the global allow list for this conversation. The global `excludeWings` still applies. |
| `archiveRoom` | unset | Room for this conversation's captured turns, and the default room for `memory_store` here. When unset, captured turns fall back as described in [Archive rooms](#archive-rooms). |

**Session keys.** OpenClaw session keys look like `agent:<agentId>:<channel>:<kind>:<id>`, for
example:

- `agent:main:discord:channel:1234567890`
- `agent:main:slack:channel:C0123ABCD`, plus `…:thread:<ts>` for a thread session
- `agent:main:whatsapp:group:<jid>`, `agent:main:signal:group:<groupId>`
- `agent:main:slack:direct:<userId>` for another person's DM when `session.dmScope` isolates
  DMs per sender

Rules match the conversation's **root** session key as OpenClaw records it. End a pattern with `*`
to also cover the thread sessions under a channel. To find a key, look at the session list in the
Control UI, or the `sessions_list` tool. Because rules match session keys, the same rule shape works
on every channel.

Under the default `session.dmScope: "main"`, DMs from other people share the agent's main session
(`agent:<id>:main`), so you can't opt in one person's DM without opting in all of them. Use
`dmScope: "per-channel-peer"` if you want per-person rules.

**Recall-only vs capture.** `recall: true` lets the conversation *read* the palace.
`capture: true` lets it *write*. They're independent:

- **Recall only.** Good for a team channel that should benefit from shared project knowledge
  without its chatter being archived. Narrow it with `recallWings`. Recalled memories become
  visible to **everyone** in the conversation.
- **Capture only.** Builds a searchable archive of a conversation without ever surfacing palace
  content there. Captured turns include **other people's messages**, so only do this where they
  expect it.
- **Both.** Treat the conversation like a private chat.

```json5
{
  plugins: {
    entries: {
      "mempalace-memory": {
        config: {
          url: "https://palace.example.com/mcp",
          apiKey: { source: "store", provider: "default", id: "MEMPALACE_API_KEY" },
          conversations: [
            // A private Discord channel (and its threads): full memory, archived to its own room.
            { match: "agent:*:discord:channel:1234567890*", recall: true, capture: true, archiveRoom: "workshop" },

            // A team Slack channel: recall only, and only from project wings.
            { match: "agent:main:slack:channel:C0123ABCD*", recall: true, recallWings: ["projects", "decisions"] },

            // A family WhatsApp group: archive it, never recall into it.
            { match: "agent:main:whatsapp:group:*", capture: true, archiveRoom: "family" },

            // Rules are first-match: an explicit "nothing" rule placed before a broad one carves out an exception.
            { match: "agent:*:slack:channel:C9999SECRET*" },
            { match: "agent:*:slack:channel:*", recall: true, recallWings: ["public_docs"] },
          ],
        },
      },
    },
  },
}
```

Owner-private turns ignore `conversations`; they always get full memory.

---

## Status and diagnostics

When memory stops working, recall and capture are skipped quietly. These tools make the skips
visible.

**Log once per reason.** The first time an agent skips recall or capture for a given reason, the
plugin logs one `info` line. Later skips for the same reason are only counted:

```text
mempalace-memory: capture skipped for agent wren: audience-missing (further skips of this kind are counted, not logged)
```

Lines name the agent id and a reason code only. They never include message content, session keys,
URLs or keys. At most 256 distinct agent and reason pairs are logged; after that, new ones are only
counted.

**`/mempalace_status`.** A read-only chat command for owners. Gateway clients need `operator.read`.
It doesn't contact the palace; it reports what the plugin has seen since it loaded:

```text
mempalace-memory 2.0.0-alpha.1 (auto-recall on, auto-capture on)
palace: last connect ok at 2026-11-23T18:00:01.112Z; last ok 2026-11-23T18:20:44.090Z; last error timeout at 2026-11-23T18:05:12.400Z
agent wren: memory enabled
  recall: 41 injected, 9 no hits, last 2026-11-23T18:20:43.871Z; skipped: back-off 2, conversation-not-allowed 5, timeout 1
  capture: 38 queued, 37 written, 1 already present, 0 dropped, 0 failed, last 2026-11-23T18:20:44.090Z; skipped: subagent 12, trigger:heartbeat 30
Counters reset when the plugin reloads.
```

The recall counters cover auto-recall; the capture counters cover auto-capture. Palace errors are
shown by class only (`timeout`, `auth`, `http`, `protocol`, `tool`, `closed` or `error`). Counters
are kept in memory per agent: up to 64 agents and 24 reasons each, with anything beyond grouped as
`other`. They reset when the plugin reloads. Gateway `memory.status` also carries the agent's
counters in its health details for operators and the agent's owner-private sessions. The command
is named `mempalace_status`, not `mempalace`, so it doesn't shadow the official MemPalace skill's
`/mempalace` command. If the config is invalid, the plugin registers only a placeholder and the
command is absent.

| Reason | Meaning |
| --- | --- |
| `audience-missing`, `audience-stale`, `audience-other-agent` | The turn had no current memory audience for this agent (see [Who gets memory](#who-gets-memory)). |
| `conversation-not-allowed` | A shared conversation that no `conversations` rule opts in for this kind of access. |
| `no-tool-authority`, `tool-policy` | Recall only: the turn's tool policy doesn't allow `memory_recall`. |
| `back-off`, `timeout`, `error` | Recall only: a recent palace failure, or this search failed. |
| `memory-disabled` | `memory.search.enabled` is false for the agent. |
| `subagent`, `automation`, `acp`, `heartbeat`, `incognito`, `trigger:*`, `provenance:*`, `no-session-key` | Capture only: not a human turn. |
| `no-exchange` | Capture only: the run had no complete user/assistant text exchange. |

---

## Security

### What the plugin stores

- **Auto-captured exchanges.** After an eligible turn, the plugin writes one drawer to
  `archiveWing` / room (default `openclaw_conversations` / the agent id; see
  [Archive rooms](#archive-rooms)). It contains:
  - a header with the agent id, session key, run id, channel and timestamp
  - your last message (up to 4,000 characters)
  - the assistant's reply (up to 4,000 characters)

  Recall blocks and media placeholders are removed from your message first.
- **`memory_store` notes.** Text the agent chooses to save (up to 4,000 characters) goes to
  `archiveWing` / `<agentId>-notes` or a room the agent names.
- **Secret redaction.** Before anything is written, credential-shaped strings are replaced with
  `[REDACTED]`. That covers private keys, `sk-…`-style API keys, GitHub, Slack, AWS and Google
  keys, JWTs, `Bearer`/`Basic` credentials, `password=` / `token:` style assignments, and
  passwords in URLs. Redaction is pattern-based and conservative. Don't rely on it as your only
  protection for secrets you paste into chat.
- **Nothing local.** The plugin keeps no files or database. Pending writes live in a bounded
  in-memory queue (up to 32 pending writes, serialized per session, 3 attempts each), which is
  drained for up to 4 s on shutdown and is lost on a crash.
- **The API key** is read from your SecretRef on first use and held in memory. It's sent only as
  the `X-Api-Key` header to `url`, and never logged or echoed in error messages.

### Audience model

- Capture happens only for turns a human sent, in a conversation whose audience allows it: the
  owner's private chats, or a shared conversation with a `capture: true` rule.
- Turns from subagents, cron or scheduled jobs, ACP sessions, heartbeats, incognito sessions, and
  messages injected by the system or another session are **never** captured. If the plugin can't
  classify a turn, it skips it.
- Recall injects memories only where the audience allows recall. Memories are wrapped in a
  `<mempalace-recall>` block that tells the model they are untrusted reference data. Auto-recall
  leaves out turns that were archived from the current session, because those are already in
  context.
- The plugin re-checks the audience before injecting and before every tool call. A config change
  that revokes access applies immediately.

### Reporting vulnerabilities

Please use [GitHub Security Advisories](https://github.com/ggettert/openclaw-mempalace-memory/security/advisories/new)
for all security disclosures, including memory reaching a conversation it shouldn't. **Do not file
security issues in the public tracker.** See [SECURITY.md](./SECURITY.md).

---

## Compatibility

| Component | Supported |
| --- | --- |
| OpenClaw | `>=2026.11.5` (plugin API floor; built and tested against 2026.11.5) |
| OpenClaw, Claude CLI-backed agents (`claude-cli` runtime) | `>=2026.11.10`. Earlier hosts give CLI-backed turns no memory audience ([openclaw/openclaw#194454](https://github.com/openclaw/openclaw/pull/194454)), so the plugin correctly does nothing for them. |
| MemPalace server | 3.11 or newer recommended. 3.9.x works but is slow (see below). Needs the `mempalace_search`, `mempalace_get_drawer`, `mempalace_add_drawer` and `mempalace_status` MCP tools. |
| Node.js | 24+ (the Gateway's runtime) |

---

## Known limitations

- **Slow `get_drawer` on MemPalace 3.9.0.** An upstream bug (#2619) makes `mempalace_get_drawer`
  take 7–10 s for any drawer id. It's fixed in 3.11.0 (PR #2650); on 3.12.0 a get takes about
  10–20 ms. For older servers, `memory.get` has its own `getTimeoutMs` (default 15 s). When it
  times out, the get fails with a "memory get unavailable" error (never `not_found`), and recall
  doesn't back off. Auto-recall and `memory_recall` use search results only and never call
  `get_drawer`.
- **Slow writes.** `mempalace_add_drawer` takes about 10 s on 3.9.0 and about 8.5 s on 3.12.0
  (server-side duplicate scan), and concurrent adds serialize on the server. Writes therefore use a
  30 s timeout. At shutdown the capture queue drains for 4 s (the host gives plugin services 5 s
  on reload). A write still in flight then is abandoned client-side, but it may still complete on
  the server.
- **Wing names are normalized on 3.12.** MemPalace 3.12 stores new wing names with hyphens turned
  into underscores (`my-wing` becomes `my_wing`), and drawer ids follow suit. Wing matching
  handles both spellings (see [Configuration](#configuration)).
- **In-memory queue only.** Capture is best-effort and doesn't survive restarts. There is no file
  outbox, by design.
- **Prefix scopes search wider.** With `prefix*` patterns or more than 8 exact `recallWings`, the
  plugin runs one search over all wings (up to 100 candidates) and filters client-side. If most
  close matches are out of scope, fewer than `recallLimit` memories may come back.
- **Search latency.** Warm `mempalace_search` takes 0.3–0.8 s; the first request after start
  includes the MCP `initialize` handshake. A background warm-up runs at service start.

---

## Build from source

```bash
git clone https://github.com/ggettert/openclaw-mempalace-memory.git
cd openclaw-mempalace-memory
npm ci
npm run typecheck
npm test          # builds dist/, then runs unit tests against a loopback mock MemPalace
openclaw plugins install --link "$PWD"
```

Requires Node 24+. Behind an egress proxy, set `NO_PROXY=127.0.0.1,localhost,::1` for the tests.
See [CONTRIBUTING.md](./CONTRIBUTING.md) for live smoke tests and the release process.

---

## License

MIT. See [LICENSE](./LICENSE).
