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
>
> Verified live (OpenClaw 2026.11.5, embedded-runtime agents): recall, capture, `/mempalace_status`,
> and delegated-turn pairing (beta) in owner DMs with `trustSettleAudience: true` (off by default;
> see [Delegated turns](#delegated-turns-beta)). Not yet verified live: Claude CLI-backed agents (need
> OpenClaw 2026.11.10), shared-conversation rules.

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
  threads and other people's DMs get nothing unless you opt them in per conversation. Each agent
  recalls only its own archived conversations unless you choose to share them.
- **Fail-soft.** Registration never throws and makes no network calls. A slow or unreachable
  palace skips recall for the turn instead of stalling it.

---

## Quick start

### 1. Requirements

- OpenClaw **2026.11.5** or newer (see [Compatibility](#compatibility)).
- A MemPalace server that serves MCP over streamable HTTP at an `https://…/mcp` URL (or plain
  `http` on loopback), such as official `mempalace serve` (Bearer token; a loopback bind needs none)
  or a proxy that reads `X-Api-Key` (set `authScheme: "x-api-key"`). Version 3.11 or newer is
  recommended; tested against 3.12.0.

### 2. Install

```bash
# From ClawHub (OpenClaw's default source for package names)
openclaw plugins install @ggettert/openclaw-mempalace-memory@alpha

# Or from npm
openclaw plugins install npm:@ggettert/openclaw-mempalace-memory@alpha
```

While only prereleases exist, pass the `@alpha` tag or an exact version
(`@2.0.0-alpha.3`); OpenClaw won't install a prerelease from an unversioned npm spec. After a
stable release, `openclaw plugins install @ggettert/openclaw-mempalace-memory` is enough. An
`npm:` install asks for confirmation because npm isn't a trusted source by default; in scripts,
review the package and pass `--force`.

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
          // Required: lets the plugin read the turn (before_prompt_build, llm_input, agent_end).
          allowConversationAccess: true,
          // Default true. false turns off auto-recall; auto-capture keeps working, except on
          // CLI-backed agents (claude-cli), where it needs this hook to tell human turns apart.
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

`hooks` sits next to `config`, not inside it. With OpenClaw's default hybrid config reload the
change applies on save (restart the Gateway only if you turned config reload off). Then check the
log for `mempalace-memory: registered` and `mempalace-memory: connected`. If the config is missing or
invalid, the plugin logs `mempalace-memory: disabled until configured (…)` and does nothing else.

If your tool policy uses a restrictive profile or allowlist, allow `memory_recall` and
`memory_store` (for example with `tools.alsoAllow`). Auto-recall only runs when the turn's tool
policy allows `memory_recall`.

---

## Agent skill

The package ships a short agent skill, `mempalace-memory`
([`skills/mempalace-memory/SKILL.md`](skills/mempalace-memory/SKILL.md)). It teaches agents how to
use the plugin:

- `memory_recall` (palace) vs `memory_search` (local notes files, only if your setup also provides
  it; this plugin doesn't), and that auto-recall already adds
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
| `apiKey` | — (required unless `url` is loopback) | SecretRef `{ source, provider, id }` (preferred; `source` is `env`, `file`, `exec` or `store`) or a literal string. Sent per `authScheme`. Optional only when `url` is `localhost`, `127.0.0.1` or `[::1]`; without it no auth header is sent. Resolved lazily on first use and re-resolved after a 401/403, so rotating the secret doesn't need a restart. Must be one line of printable ASCII (surrounding whitespace is trimmed); a key with inner spaces, line breaks or control characters is rejected without being echoed. |
| `authScheme` | `"bearer"` | How `apiKey` is sent: `"bearer"` sends `Authorization: Bearer <key>` (official `mempalace serve`); `"x-api-key"` sends `X-Api-Key: <key>` (servers or proxies that read that header, as 2.0.0-alpha.3 and earlier always did). |
| `autoRecall` | `true` | Prepend relevant memories to each eligible prompt. |
| `autoCapture` | `true` | Archive the last user/assistant exchange after each eligible successful turn. |
| `recallLimit` | `3` | Memories injected per prompt by auto-recall (1–10). The `memory_recall` tool has its own `limit` argument (default 5, max 10). |
| `recallTimeoutMs` | `3000` | Search timeout in ms (200–30000), for auto-recall, `memory_recall` and Gateway `memory.search`. A timeout or error skips the turn and starts a 60 s per-agent back-off. |
| `getTimeoutMs` | `15000` | Timeout in ms for Gateway `memory.get` (`mempalace_get_drawer`) only (200–60000). A get timeout fails that get and does not start the back-off. |
| `maxDistance` | `0.6` | Cosine-distance cut-off (0.05–2). Lower is stricter. Enforced on the server and again on the client. The right value depends on your palace and embedding model; see [Tuning recall](#tuning-recall). |
| `recallWings` | unset (all wings) | Allow list of wings to recall from: exact names or `prefix*`, up to 50. With up to 8 exact names, the plugin runs one search per wing. Otherwise it runs one wider search and filters the results. |
| `excludeWings` | `["source-*"]` | Wings never recalled, same syntax. Always wins over `recallWings`. Setting it replaces the default, so keep `"source-*"` if you want it. Put raw code mirrors here too (see [Tuning recall](#tuning-recall)). |
| `archiveWing` | `openclaw_conversations` | Wing that auto-capture and `memory_store` write to. |
| `archiveRoom` | the agent id | Room for the owner's auto-captured turns when `agentRooms` doesn't name one. See [Archive rooms](#archive-rooms). |
| `agentRooms` | unset | Map of agent id → archive room for that agent's captured turns, up to 100 entries. Useful when agents have generated ids. Keys are normalized like OpenClaw agent ids (trimmed, lower-cased). See [Archive rooms](#archive-rooms). |
| `shareArchiveAcrossAgents` | `false` | When `false`, each agent recalls only its **own** rooms in `archiveWing`; other agents' archived conversations and notes are invisible to it. Curated wings are unaffected. Costs up to 2 extra room-filtered searches per recall. See [Agent isolation](#agent-isolation). |
| `recallSharedInPrivate` | `false` | When `false`, the owner's private chats (auto-recall, `memory_recall`, Gateway `memory.search` / `memory.get`) never see turns captured in shared conversations. Set `true` to recall them there too, labeled. See [Shared captures in private chats](#shared-captures-in-private-chats). |
| `trustSettleAudience` | `false` | Pair delegated turns in the owner's DMs on OpenClaw 2026.11.5. **Enabling it trusts every Gateway client with `operator.write` not to forge settle runs**: any such client can start a run that looks like a settle run in your chat, and its reply would be archived as your private memory. With it off, delegated turns in owner DMs on OpenClaw 2026.11.5 are not paired (`pair-audience`). Turn it on only if no one but you holds `operator.write` on the Gateway. See [Delegated turns](#delegated-turns-beta). |
| `conversations` | `[]` | Opt-in rules for shared conversations. See [Shared conversations](#shared-conversations). |
| `logLevel` | `info` | `debug`, `info`, `warn` or `error`. The plugin drops its own messages below this level. OpenClaw's host discards plugin `debug` logs, so with `debug` the plugin writes its debug diagnostics at `info`, prefixed `[debug]` (see [Status and diagnostics](#status-and-diagnostics)). `warn` and `error` also hide the one-time skip lines. |

Wing and room names in `archiveWing`, `archiveRoom`, `agentRooms` values and `recallWings` are 1–80 characters from
letters, digits, space, `_`, `.` and `-`, starting with a letter or digit. Rooms are written
lower-cased, with other characters replaced by `-`, up to 60 characters.

### Tuning recall

Auto-recall injects up to `recallLimit` memories whose cosine distance to the message is at most
`maxDistance`. A cut-off that's too loose injects unrelated memories on every turn; one that's too
tight hides relevant ones.

- **`maxDistance` depends on your palace.** Distances vary with the embedding model, the drawer
  sizes and what the palace holds. The default `0.6` comes from a spot check of real messages
  against a ~10k-drawer palace: relevant hits sat at 0.10–0.58 and every irrelevant one at 0.61
  or more. With the old default `1.0`, nothing was ever cut.
- **Tune it with the telemetry.** `/mempalace_status` shows, per agent, a histogram of the best
  distance among injected memories and of the closest hit the cut-off dropped (see
  [Status and diagnostics](#status-and-diagnostics)). If most injected recalls sit just under the
  cut-off and the memories don't help, lower it. If dropped hits cluster just above it and you
  miss memories you expected, raise it in steps of 0.05. For a data-driven value, run the
  [calibration script](#calibrating-maxdistance).
- **Exclude raw code mirrors.** Wings that mirror source code chunk by chunk match short or vague
  messages at moderate distance and crowd out real memories. Keep them in `excludeWings` (the
  default `source-*` covers the usual naming); agents can still search them on purpose through the
  official MemPalace tools.
- **Short messages are not searched.** Auto-recall skips messages with fewer than 3 words
  (`ok`, `status?`, `yes please`), counted as `short-query`. For scripts written without spaces
  (Chinese, Japanese, Thai, Lao, Khmer, Myanmar), every two characters count as one word, so a
  question needs about 5 characters. Words are runs of letters and digits; emoji and punctuation
  don't count. The `memory_recall` tool has no minimum.

### Calibrating maxDistance

The package ships a read-only calibration script. It runs auto-recall's own search (same wing
filters, agent isolation, over-fetch and short-message rule) for a set of questions you know the
answers to, at several cut-offs, and recommends one.

1. **Write a question set** (JSONL, one question per line). Use about 30 real messages: roughly
   20 that should recall something and 10 that shouldn't (small talk, general knowledge, things
   the palace doesn't hold). For each, list what auto-recall should inject: drawer ids
   (`drawer_…`, from `memory_recall` or the MemPalace tools) or `wing/room` names (`wing/*` for
   any room, `wing/room*` for a room prefix). Any one match counts as a hit.

   ```json
   {"query": "what did we decide about the deploy window?", "expect": ["drawer_decisions_deploy_7f3a"]}
   {"query": "who looks after the billing service?", "expect": ["people/billing", "decisions/*"]}
   {"query": "what's the capital of France?", "expect": []}
   ```

2. **Run it** with the palace URL and key in the environment (never on the command line):

   ```bash
   export MEMPALACE_URL=https://palace.example.com/mcp MEMPALACE_API_KEY=…
   # From the installed plugin's package directory (OpenClaw links its own openclaw package there):
   node scripts/calibrate.mjs questions.jsonl --config plugin-config.json --agent main
   # From a checkout of this repository:
   npm ci && npm run calibrate -- questions.jsonl --config plugin-config.json
   # Or with npx (also downloads the openclaw peer dependency):
   npx -p @ggettert/openclaw-mempalace-memory openclaw-mempalace-calibrate questions.jsonl
   ```

   `--config` takes a JSON file with your `plugins.entries.mempalace-memory.config` object, so the
   script uses your `recallLimit`, wings, archive and isolation settings (`url` and `apiKey` in it
   are ignored). `--agent` picks whose archive rooms are visible (default `main`). `--cutoffs
   0.4,0.5,0.6` overrides the default sweep (0.30 to 0.90 in steps of 0.05). `--json` prints
   machine-readable results.

3. **Read the report.** For example:

   ```text
   mempalace calibration: 30 questions (20 expect a memory, 10 expect none), agent main, k=3

   cutoff  precision@3  recall@3  hit-rate  noise  avg-injected  f1
   0.40    0.92         0.48      0.55      0.00   0.80          0.63
   0.50    0.83         0.75      0.85      0.10   1.40          0.79
   0.55    0.79         0.83      0.90      0.10   1.70          0.81
   0.60    0.70         0.85      0.90      0.30   2.10          0.77
   0.70    0.49         0.88      0.95      0.80   2.80          0.63

   recommended maxDistance: 0.55 (f1 0.81: precision 0.79, recall 0.83, noise 0.10)
   configured maxDistance: 0.6
   ```

   `k` is `recallLimit`. **precision@k** is the share of injected memories that were expected,
   over all questions (noise on should-recall-nothing questions lowers it). **recall@k** is the
   share of each question's expectations that were met, averaged over questions that expect
   something; **hit-rate** is the share of those with at least one expected memory. **noise** is
   the share of should-recall-nothing questions that got anything injected. The recommendation is
   the cut-off with the best F1 (of precision@k and recall@k); among ties, the middle one. A
   per-question list follows, with drawer ids, wings, rooms and distances.

The script only calls `mempalace_search`; it never writes, deletes or reads whole drawers. It
prints drawer ids and distances but no drawer text and no questions, unless you pass `--show`.
Each question is searched once, at the widest cut-off plus auto-recall's 0.2 probe margin, and
every cut-off is then applied exactly as the plugin does. Messages under 3 words are reported as
not searched, as in auto-recall.

### Archive rooms

Everything the plugin writes goes to `archiveWing`, in one of three kinds of room:

- **The owner room**: the owner's own captured turns. It's `agentRooms[<agentId>]`, else
  `archiveRoom`, else the agent id.
- **The notes room** `<agentId>-notes`: what the agent saves with `memory_store`. If the agent
  passes a `room`, it's treated as a topic inside its notes, `<agentId>-notes-<topic>`. The agent
  can't write to any other room.
- **Shared rooms**: turns captured in a shared conversation go to the matching rule's
  `archiveRoom`, else `<owner room>-shared`. They never go to an owner or notes room: a rule room
  that names one gets `-shared` appended. So text from a group can't pass as the owner's own notes
  or turns.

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

**Live changes.** Editing `plugins.entries.mempalace-memory` (including `config`) re-registers
the plugin under OpenClaw's default hybrid config reload: the old instance drains its capture
queue for up to 4 s and a new one starts with the new settings, `url` and `apiKey` included. No
Gateway restart is needed. The `/mempalace_status` counters start again from zero, and a turn that
was in flight during the edit may not be captured. Within an instance the plugin also re-reads its
config on each turn.

**Invalid config fails closed.** An edit that doesn't parse (for example, a typo in a wing name)
never falls back to the last good config. When the edit re-registers the plugin, the new instance
logs `disabled until configured (…)` and does nothing. When a running instance reads an invalid
config (for example, with config reload off), auto-recall, auto-capture, both tools and Gateway
`memory.search` / `memory.get` stay off until it's valid again; the plugin logs a `warn` naming
the problem (at most once per 10 minutes per error, never with secrets), and `/mempalace_status`
shows `config: INVALID …`.

**Per-agent opt-out.** An agent with `memory.search.enabled: false` (in its agent entry, or
inherited from the top-level `memory.search`) gets no recall, capture or memory tools.

`url` and `apiKey` aren't marked `required` in the manifest schema on purpose. A config without
them soft-disables the plugin instead of failing Gateway config validation.

### Who gets memory

Every path uses the **memory audience** that OpenClaw attaches to the turn. The plugin never
guesses it from ids.

| Turn | Default |
| --- | --- |
| **Owner-private**: the agent owner's own DMs with the agent, Control UI chats, `openclaw agent exec` | Recall, capture and both tools. Recall leaves out turns captured in shared conversations unless `recallSharedInPrivate` is on. |
| **Shared conversation**: group chats, channels, threads, and DMs from anyone other than the owner | Nothing. No recall, no capture, no tools, unless a `conversations` rule opts it in. Never `memory_store`. |
| Subagents, cron/scheduled jobs, ACP sessions, heartbeats, incognito sessions, system- or session-injected input | Never captured. Incognito sessions are never recalled into either. |
| Turns with no audience (for example, missing or stale session lineage) | Nothing. |

Gateway `memory.search` / `memory.get` (used by Active Memory and the Control UI) follow the same
rule as `memory-lancedb`: operators and owner-private sessions of the same agent only.
`conversations` rules don't widen them.

`memory_store` is offered **only** in owner-private turns. A `conversations` rule can let a shared
chat be archived (`capture`) or read memory (`recall`), but never lets it save notes.

### Agent isolation

On a Gateway with several agents, each agent's archive is private to it by default
(`shareArchiveAcrossAgents: false`). Auto-recall, `memory_recall` and Gateway `memory.search` /
`memory.get` see only the agent's own rooms in `archiveWing`:

- its owner room (`agentRooms` entry, `archiveRoom` or agent id),
- its notes room and note topics (`<agentId>-notes`, `<agentId>-notes-*`),
- its shared rooms: `<owner room>-shared` and the `archiveRoom` of every `capture` rule whose
  pattern can match this agent's sessions (`agent:<id>:…`, `agent:*:…` or `**`). These are visible
  to shared conversations whose rule grants recall, and to the owner's private chats only with
  `recallSharedInPrivate: true`.

Other wings (your curated people, decisions and project wings) stay searchable for every agent,
subject to `recallWings` / `excludeWings`. `memory.get` of a drawer in another agent's archive room
returns "not found".

Set `shareArchiveAcrossAgents: true` only when every agent on the Gateway belongs to the same
people, and each agent may read and quote what the others were told. Two agents that share an
archive room (for example, both use the same `archiveRoom` and no `agentRooms`) also share that room.

How it works: the plugin searches the agent's two main archive rooms (owner and notes) with a
server-side room filter, so other agents' archives can't crowd them out. It also runs the usual
over-fetched search (up to 100 candidates) and drops every hit that sits in another agent's archive
room.

**Cost.** With `shareArchiveAcrossAgents: false`, each recall (auto-recall, `memory_recall`,
`memory.search`) runs up to **2 extra room-filtered searches** on top of the normal one. They run
in parallel, so the added wall time is small (a warm `mempalace_search` typically takes 0.3–0.8 s),
but the palace serves up to three searches per recall instead of one. With `true`, only the normal
search runs.

### Shared conversations

`conversations` is a list of opt-in rules (up to 50). The first rule whose `match` glob matches
the conversation's session key wins. A conversation that matches no rule gets nothing.

| Rule key | Default | Description |
| --- | --- | --- |
| `match` | — (required) | Pattern over the conversation's session key, compared segment by segment (segments are separated by `:`). Each segment is a literal, `*` (exactly one segment) or `**` (any number of segments, including none). Wildcards can't be part of a segment, so `…:channel:123*` is rejected: it would also match channel `1234`. The whole key must match; matching is case-insensitive. Literal characters: letters, digits, `_ . @ + -` (up to 200 in total). |
| `recall` | `false` | Auto-recall in this conversation, and offer the `memory_recall` tool. |
| `capture` | `false` | Auto-capture this conversation's turns into a shared room. Never offers `memory_store`. |
| `recallWings` | global `recallWings` | Replaces the global allow list for this conversation. The global `excludeWings` still applies. |
| `archiveRoom` | `<owner room>-shared` | Room for this conversation's captured turns. A name that is also an owner or notes room gets `-shared` appended (see [Archive rooms](#archive-rooms)). |

**Session keys.** OpenClaw session keys look like `agent:<agentId>:<channel>:<kind>:<id>`, for
example:

- `agent:main:discord:channel:1234567890`
- `agent:main:slack:channel:C0123ABCD`, plus `…:thread:<ts>` for a thread session
- `agent:main:whatsapp:group:<jid>`, `agent:main:signal:group:<groupId>`
- `agent:main:slack:direct:<userId>` for another person's DM when `session.dmScope` isolates
  DMs per sender

Rules match the conversation's **root** session key as OpenClaw records it. End a pattern with
`:**` to cover a channel and the thread sessions under it (`agent:*:discord:channel:123:**`), or
leave it off to match the channel only. To find a key, look at the session list in the
Control UI, or the `sessions_list` tool. Because rules match session keys, the same rule shape works
on every channel.

Under the default `session.dmScope: "main"`, DMs from other people share the agent's main session
(`agent:<id>:main`), so you can't opt in one person's DM without opting in all of them. Use
`dmScope: "per-channel-peer"` if you want per-person rules.

**Shared sessions and steering.** When several people share one session (`dmScope: "main"`, a
shared Control UI session), OpenClaw's collaborative steering
(`messages.queue.allowCollaborativeSteering`) can add one person's message to a run another person
started, under the first person's audience. The host doesn't say who sent each message in a run.
So the plugin skips a human run that took in more than one human message (`steered`), on ordinary
and delegated turns alike, rather than archive someone else's words as the owner's. It counts a run
as steered when a human message follows another with no reply in between, or follows a reply that
wasn't the end of an earlier run (a message steered in while the agent was writing its answer).
Rows the host writes never count as human messages: host-started inputs (settle and announce wakes,
exec completions; anything whose provenance isn't `external_user`), runtime-context rows, and slash
commands the command system answered. On CLI-backed agents, a run's message appears twice in what
the host reports, once as stored and once as the prompt; the plugin uses the stored copy and counts
it once. Your own follow-ups that land in a still-running turn are skipped the same way. Another sender's
messages in a shared session also cancel a pending delegated turn of yours (see
[Known limitations](#known-limitations)).

**Recall-only vs capture.** `recall: true` lets the conversation *read* the palace.
`capture: true` lets it *write*. They're independent:

- **Recall only.** Good for a team channel that should benefit from shared project knowledge
  without its chatter being archived. Narrow it with `recallWings`. Recalled memories become
  visible to **everyone** in the conversation.
- **Capture only.** Builds a searchable archive of a conversation without ever surfacing palace
  content there. Captured turns include **other people's messages**, so only do this where they
  expect it. They're stored in a shared room with a `source=shared` header. By default they are
  **not** recalled into the owner's private chats (see below), only into shared conversations whose
  rule grants recall.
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
            // A private Discord channel and its threads: full memory, archived to its own room.
            { match: "agent:*:discord:channel:1234567890:**", recall: true, capture: true, archiveRoom: "workshop" },

            // A team Slack channel (not its threads): recall only, and only from project wings.
            { match: "agent:main:slack:channel:c0123abcd", recall: true, recallWings: ["projects", "decisions"] },

            // Every family WhatsApp group: archive it, never recall into it.
            { match: "agent:main:whatsapp:group:*", capture: true, archiveRoom: "family" },

            // Rules are first-match: an explicit "nothing" rule placed before a broad one carves out an exception.
            { match: "agent:*:slack:channel:c9999secret:**" },
            { match: "agent:*:slack:channel:**", recall: true, recallWings: ["public_docs"] },
          ],
        },
      },
    },
  },
}
```

Owner-private turns ignore `conversations`; they always get full memory, except for shared
captures (below).

#### Shared captures in private chats

Turns captured in a shared conversation are written by whoever is in that conversation. If the
owner's private chats recalled them, anyone in a captured group could plant text that the owner's
agent later reads with the owner's tools and trust. So by default (`recallSharedInPrivate: false`)
owner-private auto-recall, `memory_recall`, and Gateway `memory.search` / `memory.get` leave them
out:

- With `shareArchiveAcrossAgents: false`, the agent's shared rooms aren't part of its archive room
  filter at all, server-side or client-side.
- Every archive hit is also checked client-side: a drawer in a shared room (`*-shared`, or a rule's
  `archiveRoom`) or one whose header says `source=shared` is dropped. Only the plugin can write that
  header, so it can't be forged from chat text. Searches over the archive wing over-fetch, so shared
  hits don't crowd out the owner's own.
- `memory.get` of a shared capture returns "not found".

A shared conversation whose rule grants `recall` still recalls its own (and the agent's other)
shared captures, as before.

The trade-off: with the default, what was said in a group channel isn't available when you ask
about it in your DM. To get it back, set:

```json5
config: {
  // ...
  recallSharedInPrivate: true,
}
```

Shared captures then come back in private recall labeled `(from a shared conversation, not the
owner)`; `memory.search` excerpts start with the same label, and `memory.get` adds it to the
citation. The model is told to treat them as untrusted, but labels are a mitigation, not a
boundary: anyone in the conversation can write text the owner's agent will later read.

Upgrading from a config that used a trailing `*` inside a segment (`…:channel:123*`): replace it
with `…:channel:123:**` (the channel and its threads) or `…:channel:123` (the channel only). The old
form is rejected, and until it's fixed the plugin stays off (see "Invalid live config fails closed").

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
mempalace-memory 2.0.0-alpha.3 (auto-recall on, auto-capture on)
palace: last connect ok at 2026-11-23T18:00:01.112Z; last ok 2026-11-23T18:20:44.090Z; last error timeout at 2026-11-23T18:05:12.400Z
agent wren: memory enabled
  recall: 41 injected, 9 no hits, last 2026-11-23T18:20:43.871Z; skipped: back-off 2, conversation-not-allowed 5, short-query 14, timeout 1
  recall distance: best injected <0.2 6, 0.2-0.3 11, 0.3-0.4 15, 0.4-0.5 7, 0.5-0.6 2; closest dropped 0.6-0.7 21, 0.7-0.8 12, none 17
  capture: 38 queued, 6 paired, 37 written, 1 already present, 0 dropped, 0 failed, last 2026-11-23T18:20:44.090Z; skipped: subagent 12, trigger:heartbeat 30, yielded 6
Counters reset when the plugin reloads.
```

The recall counters cover auto-recall; the capture counters cover auto-capture. `recall distance`
holds two fixed histograms of cosine distance per agent, with buckets `<0.2`, `0.2-0.3`, `0.3-0.4`,
`0.4-0.5`, `0.5-0.6`, `0.6-0.7`, `0.7-0.8`, `0.8-1.0` and `>=1.0` (lower bound included); empty
buckets are left out. `best injected` counts, per recall that injected memories, the distance of
the closest one. `closest dropped` counts, per completed recall, the closest in-scope hit that
`maxDistance` cut. To see it, auto-recall asks the server for hits up to 0.2 past `maxDistance`,
with 8 more results per search, and discards them unread. `none` means nothing in scope was
within that margin. If a search comes back full with fewer in-range hits than it would otherwise
return, the plugin repeats it without the margin, so the probe never changes what is recalled. They hold
distances only, never queries, drawer ids or content. Palace errors are
shown by class only (`timeout`, `auth`, `http`, `protocol`, `tool`, `closed` or `error`). Counters
are kept in memory per agent: up to 64 agents and 40 reasons each, with anything beyond grouped as
`other`. They reset when the plugin reloads. Gateway `memory.status` also carries the agent's
counters in its health details for operators and the agent's owner-private sessions. The command
is named `mempalace_status`, not `mempalace`, so it doesn't shadow the official MemPalace skill's
`/mempalace` command. If the config is invalid, the plugin registers only a placeholder and the
command is absent.

| Reason | Meaning |
| --- | --- |
| `audience-missing`, `audience-stale`, `audience-other-agent` | The turn had no current memory audience for this agent (see [Who gets memory](#who-gets-memory)). For capture, `audience-stale` also covers a session that was reset, deleted or reassigned while the turn ran: such turns are not archived. |
| `config-invalid` | The live config doesn't parse; memory is off until it's fixed (the status header says why). |
| `conversation-not-allowed` | A shared conversation that no `conversations` rule opts in for this kind of access. |
| `no-tool-authority`, `tool-policy` | Recall only: the turn's tool policy doesn't allow `memory_recall`. |
| `back-off`, `timeout`, `error` | Recall only: a recent palace failure, or this search failed. Errors the palace returns for a request (for example, a rejected wing name in `memory_recall`) don't start the back-off. |
| `no-text`, `short-query` | Recall only: the turn has no text (for example, image only), or fewer than 3 words (see [Tuning recall](#tuning-recall)). |
| `stopped` | The plugin instance was stopping (for example, during a config reload). |
| `not-seen-live` | Capture only: the run's memory audience was already released and the plugin never saw it current during the run, so it can't tell a normal end from a revocation. |
| `audience-unavailable` | The host couldn't confirm the audience right now (a reset was pending). |
| `failed-turn`, `no-messages`, `no-agent-id` | Capture only: the run failed, had no messages, or had no agent id (counted under `agent unknown`). |
| `memory-disabled` | `memory.search.enabled` is false for the agent. |
| `subagent`, `automation`, `acp`, `heartbeat`, `incognito`, `trigger:*`, `no-session-key` | Capture: not a human turn. `incognito` also counts recall skipped in incognito sessions. |
| `not-human` | Capture only: the host started the run, not a person. Examples: a subagent settle or announce run (`announce:…` run id), a `sessions_send` message, or an exec-completion or other system input. The host says so in the run's input provenance. |
| `provenance-unknown` | Capture only, CLI-backed agents: the plugin never saw this run's input provenance (its prompt-build hook didn't run, for example with `allowPromptInjection: false`), and the CLI runtime doesn't record it on the message. The turn is skipped rather than guessed. |
| `no-reply` | Capture only: the run wrote no assistant text, for example it only called tools, or a `sessions_yield` didn't pause it. |
| `silent-reply` | Capture only: the reply was a silent sentinel (`NO_REPLY`, `HEARTBEAT_OK`). |
| `no-user-text` | Capture only: the human message has no text (for example, image only). |
| `steered` | Capture only: the run took in more than one human message (a second one with no reply in between, or one after a reply that didn't end an earlier run), so another participant may have steered into it (see [Shared sessions and steering](#shared-conversations)). A steered turn that yields records no hand-off. |
| `yielded` | Capture only, not a loss: the turn handed off with `sessions_yield` and its answer will come from the settle run (see [Delegated turns](#delegated-turns-beta)). `paired` counts the captures that followed. |
| `pair-missing`, `pair-stale`, `pair-expired`, `pair-ambiguous`, `pair-audience`, `pair-hops` | Capture only: a settle reply that couldn't be paired with its human message. There was no pending hand-off (plugin reload, or a newer human message superseded it), a different session incarnation, more than 6 h, other input or assistant text in between, a different audience kind (including an owner DM on OpenClaw 2026.11.5 with `trustSettleAudience` off), or more than 8 chained hand-offs. |
| `pair-unbound` | Capture only: a settle run for some other hand-off. Its wake doesn't name a child that the pending hand-off's own `sessions_spawn` calls started (or a session its own `sessions_send` calls sent a task to, with that task's run listed in the settle run id), or its run id lacks the host's `yield-<n>` generation. Examples: an older hand-off's children finishing after a newer one, or another sender's under `dmScope: "main"`. The pending hand-off is kept. |
| `yield-unbound` | Capture only: a turn (or chained settle run) paused by `sessions_yield` without an accepted `sessions_spawn` or `sessions_send` result to bind its settle to, for example workers started some other way. Nothing is recorded; the hand-off is lost. |

Turning `autoRecall` or `autoCapture` off isn't counted per turn; the status header shows it.

---

## Security

### What the plugin stores

- **Auto-captured exchanges.** After an eligible turn, the plugin writes one drawer to
  `archiveWing` / room (default `openclaw_conversations` / the agent id; see
  [Archive rooms](#archive-rooms)). It contains:
  - a header with the agent id, `source=private` or `source=shared`, session key, run id, channel
    and timestamp
  - the human message (up to 4,000 characters)
  - the assistant's reply (up to 4,000 characters). For a delegated turn this is the reply from the
    settle run, and the header adds `via=settle` (see [Delegated turns](#delegated-turns-beta)).

  Recall blocks and media placeholders are removed from the message first. A
  `[openclaw conversation]` marker inside the text is rewritten to `(openclaw conversation)`, so
  stored text can't fake a header.
- **`memory_store` notes** (owner-private turns only). Text the agent chooses to save (up to 4,000
  characters) goes to `archiveWing` / `<agentId>-notes`, or `<agentId>-notes-<topic>`.
- **Secret redaction.** Before anything is written, credential-shaped strings are replaced with
  `[REDACTED]`. That covers private keys (also a pasted key with no `END` line), `sk-…`-style API
  keys, Stripe `sk_live_`/`rk_live_` keys, GitHub, GitLab, npm, Hugging Face, Slack, Discord and
  Telegram bot tokens, AWS access key ids, Google API keys and OAuth tokens, SendGrid keys, `age`
  secret keys, JWTs, `Bearer`/`Basic` credentials, `password=` / `token:` / `…_SECRET=` style
  assignments, "my password is …" sentences, and passwords in URLs. Text is clipped before
  redaction and every pattern runs in linear time, so a huge message can't stall the Gateway.
  Redaction is pattern-based and conservative. Don't rely on it as your only protection for secrets
  you paste into chat.
- **Nothing local.** The plugin keeps no files or database. A delegated turn waiting for its settle
  reply is remembered in memory as a SHA-256 hash of the human message, plus run and session
  identifiers and the session keys of the children it spawned. The text itself is never kept (at most
  256 sessions, 6 h). For steering detection, the plugin also keeps the timestamp and a SHA-256 hash
  of the replies a session's last few runs ended on (up to 8 per session, 256 sessions). Pending
  writes live in a bounded
  in-memory queue (up to 32 pending writes, serialized per session, 3 attempts each), which is
  drained for up to 4 s on shutdown and is lost on a crash.
- **The API key** is read from your SecretRef on first use and held in memory. It's sent only to `url`,
  in the header `authScheme` names, and never logged or echoed in error messages. The plugin never
  follows HTTP redirects (a 3xx answer is an error), so the key and your conversation can't be
  forwarded to another host. Responses larger than 4 MB are rejected.
- **Errors.** Logs and tool results carry an error class (`timeout`, `http`, `auth`, …) or a fixed
  message, never text from the palace's response. Server error details appear only at
  `logLevel: "debug"`, truncated to one line.

### Delegated turns (beta)

Pairing was verified live on one embedded-runtime setup before the hand-off binding and the
`trustSettleAudience` opt-in were added. Each new host behaviour has needed a fix so far; if a
delegated turn isn't archived, `/mempalace_status` names the `pair-*` reason. Please report it.

An agent that delegates calls `sessions_spawn` (or `sessions_send` to a helper session it already
has), then `sessions_yield` with a short acknowledgment,
sometimes after writing a line of interim text ("let me check…"). The real answer arrives later in a host continuation (a
"settle" run, id `announce:requester-settle:…`). The settle run's input is the host's wake message,
not the human's. The plugin pairs the two:

1. When a human turn ends with a `sessions_yield` that paused it, and the turn's own audience allows
   capture, the plugin remembers the hand-off: a hash of the human message (never the text), the
   child session keys from the turn's own accepted `sessions_spawn` results, and the session and run
   of each task its own accepted `sessions_send` calls queued (`sessionKey`, `runId`). Only host-written
   tool results count: direct calls, the `dispatch_action` wrapper (OpenClaw's own core tools only),
   and the host's nested-tool entries. It counts `yielded`. This holds whether or not the turn wrote interim
   text first. The acknowledgment and any interim text are never archived; the plugin keeps only
   hashes of the interim text, to recognize it when pairing. If no settle reply arrives, nothing is
   archived for that turn. Exceptions:
   - A turn that delegated to nothing this way records nothing (`yield-unbound`). On OpenClaw
     2026.11.8 that includes a later turn that ends with an acknowledgment while an earlier turn's
     children are still running (`sessions_yield` returns `yielded` with `pendingChildren`): it
     answers nothing itself, and as a newer human turn it also drops the earlier hand-off.
   - A steered turn records nothing (`steered`; see [Shared sessions and steering](#shared-conversations)).
   - A `sessions_yield` that didn't pause the turn (`nothing_pending`, `already_pending`,
     `deferred`) leaves an ordinary turn, captured with its text as the reply.
2. When a settle run for that session ends with a reply, the plugin captures *human message +
   settle reply* as one drawer marked `via=settle`, with the yielding turn's run id. All of these
   must hold first:
   - the settle wake names one of the hand-off's own children (its host-stamped
     `provenance.sourceSessionKey`, the first of the settled batch's child session keys in sorted
     order), and the run id carries the host's `yield-<n>` batch generation. A helper session the
     turn sent a task to binds only together with that task's run: the settle run id must list it
     (one session can take tasks from several hand-offs; a run id the host hashed past 256 characters
     lists none, so that settle is skipped).
     Otherwise the run settles some other hand-off: it is skipped (`pair-unbound`) and the pending
     hand-off is kept;
   - the settle run's own audience is host-minted, was seen live during the run and was released
     normally, and is the same kind as the yielding turn's (see the opt-in below for owner DMs);
   - the session incarnation (`sessionId`) is the same;
   - the human message is still in the transcript with the same hash and timestamp;
   - only tool activity, host wakes, host automation results and the hand-off's own interim text lie
     between that message and the settle input.
3. Only the newest hand-off per session is kept. A newer human message in the session, a reset, the
   session ending, 6 h passing, or a silent settle reply drops it. An older hand-off's settle that
   arrives later is `pair-unbound`, so it never pairs with the newer message. Chained hand-offs (a
   settle run that yields again, with or without interim text) pair the final reply, up to 8 hops.
   Each chained settle run passes the same binding and audience checks before it changes the record,
   and the next settle must then come from the children that run spawned or the tasks it sent. Subagent, cron and ACP
   sessions never pair.

**Owner DMs on OpenClaw 2026.11.5: `trustSettleAudience` (off by default).** OpenClaw 2026.11.5
sends the settle wake from an internal client without owner scope. So in the owner's direct chat,
the settle run gets a `conversation` audience rooted at that chat, not `owner-private`. With
`trustSettleAudience` off, that reply doesn't pair with the owner-private hand-off (`pair-audience`),
and delegated turns in owner DMs are not archived. With it on, the plugin treats that audience as
owner-private for one purpose only: archiving the reply paired with an owner-private hand-off. All of
these must hold:
- the audience was seen current in the same run and was released rather than revoked;
- it belongs to this agent and is rooted at the same session key and session id as the hand-off;
- the settle run passed the child binding above.

The run id prefix and the `subagent_settle` provenance that select the settle path **do not prove
the host started the run**. On 2026.11.5, any Gateway client with `operator.write` can start a run
with both markers. In the owner's chat, a non-admin client's run gets the same conversation audience
as the host's own settle run. So **enabling `trustSettleAudience` trusts every Gateway client with
`operator.write` not to forge settle runs**. A client that can write to your session and can read a
pending hand-off's child session key (for example from the transcript) could have arbitrary reply
text archived as your private memory. Leave it off on Gateways where anyone else holds
`operator.write`. This is the only place the plugin infers an audience instead of taking the host's.

Shared conversations with a `capture` rule don't need the opt-in: their settle run's `conversation`
audience matches the hand-off's and pairs as a shared capture.

Pairing needs the provenance the embedded runtime stamps on the settle wake. CLI-backed agents
(`claude-cli`) don't pair: their delegated turns count `no-reply` and their settle runs `not-human`.

### Audience model

- Capture happens only for turns a human sent, in a conversation whose audience allows it: the
  owner's private chats, or a shared conversation with a `capture: true` rule.
- Turns from subagents, cron or scheduled jobs, ACP sessions, heartbeats, incognito sessions, and
  messages injected by the system or another session are **never** captured. If the plugin can't
  classify a turn, it skips it.
- Who started a run comes from the host's input provenance for that run, as reported to
  `before_prompt_build`, and from the provenance the embedded runtime stamps on injected messages.
  CLI-backed agents report it only to `before_prompt_build`. A CLI run whose provenance the plugin
  never saw is skipped (`provenance-unknown`). Host-started `announce:…` runs are always refused.
- Recall injects memories only where the audience allows recall. Memories are wrapped in a
  `<mempalace-recall-…>` block, with a random suffix on each turn, that tells the model they are
  untrusted reference data. Angle brackets, control characters and line breaks in recalled text,
  wing and room names are neutralized, so stored text can't close the block. Memories captured in a
  shared conversation aren't recalled into the owner's private chats unless `recallSharedInPrivate`
  is on, and are labeled as such wherever they are recalled. Auto-recall leaves out turns that were archived from the
  current session, because those are already in context.
- Capture of a turn whose session was reset, deleted or reassigned while it ran is refused. The
  plugin accepts the host's "released" state at the end of a run only for a run whose audience it
  saw as current earlier in the same run.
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
| OpenClaw, Claude CLI-backed agents (`claude-cli` runtime) | `>=2026.11.10`. Earlier hosts give CLI-backed turns no memory audience ([openclaw/openclaw#194454](https://github.com/openclaw/openclaw/pull/194454)), so the plugin correctly does nothing for them. Auto-capture on these agents needs `allowPromptInjection` left on (see `provenance-unknown`). |
| MemPalace server | 3.11 or newer recommended. 3.9.x works but is slow (see below). Needs the `mempalace_search`, `mempalace_get_drawer`, `mempalace_add_drawer` and `mempalace_status` MCP tools. |
| Node.js | The Node version your OpenClaw runs on (`>=24.16.0 <25` or `>=26.1.0`) |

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
- **Isolation costs extra searches.** With `shareArchiveAcrossAgents: false` (the default), each
  recall runs up to 2 extra room-filtered searches in the archive wing, in parallel with the normal
  one: little added latency (a warm search takes 0.3–0.8 s), up to 3× the search load on the palace
  (see [Agent isolation](#agent-isolation)).
- **Shared rooms are recognized by name.** A long drawer is split into chunks, and only the first
  carries the `source=shared` header. Later chunks are recognized as shared by their room: any
  `*-shared` room, or the `archiveRoom` of a current rule. If you remove a rule whose `archiveRoom`
  doesn't end in `-shared` and turn on `shareArchiveAcrossAgents`, later chunks of its old captures
  can reach private recall. With the default isolation they can't (the room is no longer the
  agent's).
- **Delegated turns need the embedded runtime and a live Gateway.** Pending hand-offs are in memory,
  so a reload or restart between the yield and the settle reply loses the turn (`pair-missing`).
  If compaction removes the human message before the settle reply arrives, it is lost the same way.
  Interim text is matched by hash, up to 16 messages per hand-off; a chain that writes more is
  `pair-ambiguous`.
- **Settle runs can be imitated (OpenClaw 2026.11.5).** The host accepts `subagent_settle` input
  provenance and `announce:` run ids from any caller of its `agent` method, which needs only
  `operator.write`. In the owner's DM, a non-admin caller's run gets the same conversation audience as
  the host's own settle run. The plugin can't tell the two apart; closing this needs a host-side
  change. With `trustSettleAudience` off (the default), such a run is never archived as
  owner-private, and delegated turns in owner DMs aren't paired. With it on, see
  [Delegated turns](#delegated-turns-beta). Either way, a run that imitates a settle for a pending
  hand-off's own child can cancel that hand-off (with a silent or invalid reply). That's a loss only.
- **`dmScope: "main"` and multi-operator Gateways.** Under OpenClaw's default `dmScope: "main"`,
  every allowed DM sender shares one session. Another sender's message there cancels your pending
  delegated turn, and their own delegated turns are never paired (no capture rule). Their settle reply
  is skipped (`pair-unbound` or `pair-missing`), but because it lands in the shared transcript, your
  hand-off's later settle is then `pair-ambiguous`. Runs that another sender steered into are skipped (`steered`). All
  of these are losses, never mis-attribution. On a Gateway where other people hold `operator.write`
  (shared Control UI sessions, `sessions.others: "write"`, session membership), leave
  `trustSettleAudience` off. Use `dmScope: "per-channel-peer"` to keep people's DMs apart.
- **Delegated turns: one hand-off per session, children from `sessions_spawn` and `sessions_send`
  only.** A newer hand-off replaces an older one in the same session; the older one's settle is
  skipped (`pair-unbound`), and if it lands first its reply makes the newer settle `pair-ambiguous`.
  Workers started by other tools aren't bound, nor a `sessions_send` to a `main` alias (the result
  doesn't name the session) or one that steered into a run already going there (the settle lists a
  run the result doesn't name). Their settle is skipped, and a yield with nothing bound records
  nothing (`yield-unbound`). Children and tasks beyond the first 64 a turn starts aren't remembered.
- **Steering detection is a heuristic.** The host doesn't mark which messages were steered into a
  run, or by whom. The plugin skips a run as `steered` when a human message follows another with no
  reply in between, or follows a reply that wasn't the end of an earlier run it saw. Losses: your
  own quick follow-ups, a message resent after a turn that failed without writing an error entry,
  and a turn after a run whose end the plugin didn't see (the host doesn't report every run's end
  to plugins, for example some internal tool finalizations). On CLI-backed agents, a run that
  answered only through the message tool leaves no stored reply, so the next turn reads as steered.
  Gap: right after a reload or reset the plugin has no record of earlier run
  ends, so a message steered in while the agent was writing its final answer isn't detected in that
  first run. On OpenClaw 2026.11.5 and 2026.11.8 the runtime admits another person's message into a run only when
  `messages.queue.allowCollaborativeSteering` is set to `true`, although its config help gives the
  default as true.
- **Revocation after release.** OpenClaw stops tracking a turn's memory audience once the run has
  released it. A session reset that lands after the run ended, but before the plugin's `agent_end`
  handler runs, can't be detected, so that last turn may still be archived.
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

Requires Node `>=24.16.0 <25` or `>=26.1.0`, like OpenClaw. Behind an egress proxy, set `NO_PROXY=127.0.0.1,localhost,::1` for the tests.
See [CONTRIBUTING.md](./CONTRIBUTING.md) for live smoke tests and the release process.

---

## License

MIT. See [LICENSE](./LICENSE).
