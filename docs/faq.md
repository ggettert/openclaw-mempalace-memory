# FAQ

Short recipes for common tasks. Snippets are JSON5 for `~/.openclaw/openclaw.json` and show only
the keys that matter; they go under `plugins.entries.mempalace-memory.config` unless noted. Every
option is listed in the [configuration reference](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/configuration.md).

**How do I…**

- [run MemPalace locally?](#how-do-i-run-mempalace-locally)
- [connect to a server that expects `X-Api-Key`?](#how-do-i-connect-to-a-server-that-expects-x-api-key)
- [fix a 401 or 403?](#how-do-i-fix-a-401-or-403)
- [share memory between my agents?](#how-do-i-share-memory-between-my-agents)
- [give an agent a readable room name?](#how-do-i-give-an-agent-a-readable-room-name)
- [turn on memory for a group, channel or thread?](#how-do-i-turn-on-memory-for-a-group-channel-or-thread)
- [keep code or work wings out of recall?](#how-do-i-keep-code-or-work-wings-out-of-recall)
- [keep old conversations out of recall?](#how-do-i-keep-old-conversations-out-of-recall)
- [tune the recall cut-off?](#how-do-i-tune-the-recall-cut-off)
- [turn off memory for one agent?](#how-do-i-turn-off-memory-for-one-agent)
- [archive delegated turns?](#how-do-i-archive-delegated-turns)
- [see why something wasn't saved?](#how-do-i-see-why-something-wasnt-saved)
- [upgrade or uninstall?](#how-do-i-upgrade-or-uninstall)

**Short answers**

- [What gets stored?](#what-gets-stored)
- [Does it work with Claude CLI agents?](#does-it-work-with-claude-cli-agents)
- [Why does OpenClaw warn that it can't verify where the plugin came from?](#why-does-openclaw-warn-that-it-cant-verify-where-the-plugin-came-from)

---

## How do I run MemPalace locally?

Run one MemPalace server (a "hub") with `mempalace serve` and point the plugin at it. On a loopback
address the server needs no token, and the plugin needs no `apiKey`.

```bash
mempalace serve                     # listens on 127.0.0.1:8765 by default
```

```json5
config: {
  url: "http://127.0.0.1:8765/mcp",
}
```

- Use `127.0.0.1` or `localhost`. On MemPalace 3.12.0, `mempalace serve --host ::1` fails to start.
  (The plugin accepts `http://[::1]…` too, for a proxy.)
- One hub owns a shared palace. Don't launch a second server that writes to it.
- If OpenClaw also has MemPalace's own MCP server registered (for the official skill), point that
  at the same hub instead of starting a stdio server:

  ```bash
  openclaw mcp set mempalace '{"url":"http://127.0.0.1:8765/mcp","transport":"streamable-http"}'
  ```

- Other MCP clients that start `mempalace-mcp` over stdio are fine while the hub runs: they pass
  their calls to the hub instead of opening the palace themselves. If the hub has a token, give
  each of them `MEMPALACE_MCP_HTTP_TOKEN` in its environment. When no hub is running,
  `mempalace-mcp` opens the palace itself and becomes a writer, so start the hub first.
- The plugin itself connects over HTTP only. A setup that runs MemPalace only over stdio isn't
  supported yet ([#26](https://github.com/ggettert/openclaw-mempalace-memory/issues/26)).
- Don't start the hub with `--read-only`. It hides the tools that write, so capture and
  `memory_store` fail.
- If you gave the hub a token (`--token` or `MEMPALACE_MCP_HTTP_TOKEN`), set `apiKey` too.
- `curl http://127.0.0.1:8765/healthz` answers `ok` with no token, to check the hub is up.
- The hub refuses requests with a foreign `Host` or `Origin` (403). A proxy that publishes it
  under another name needs MemPalace's `MEMPALACE_MCP_EXTRA_ALLOWED_HOSTS`, and then the hub
  needs a token.

All `serve` options: `mempalace serve --help`, or MemPalace's
[CLI reference](https://mempalaceofficial.com/reference/cli.html).

## How do I connect to a server that expects `X-Api-Key`?

By default the plugin sends the key as `Authorization: Bearer <key>`, like the official
`mempalace serve`. If your server or proxy expects an `X-Api-Key` header instead:

```json5
config: {
  url: "https://palace.example.com/mcp",
  apiKey: { source: "store", provider: "default", id: "MEMPALACE_API_KEY" },
  authScheme: "x-api-key",
}
```

## How do I fix a 401 or 403?

The server rejected the key. `/mempalace_status` shows `last error auth`, and after three failures
in a row recall [backs off](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/troubleshooting.md#recall-back-off) (5 s, doubling up to 60 s). Check, in order:

1. **Did it start after upgrading from 2.0.0-alpha.3 or earlier?** Those versions always sent
   `X-Api-Key`. Now the default is `Authorization: Bearer`. If your server or proxy reads
   `X-Api-Key`, set `authScheme: "x-api-key"` (see the recipe above).
2. **The scheme.** `mempalace serve` wants `Authorization: Bearer` (the default `authScheme`).
   Other servers may want `authScheme: "x-api-key"`.
3. **The key.** For `mempalace serve` on a network address with no `--token`, the server makes one
   and saves it in `~/.mempalace/server/<palace-key>/token` on the server machine. If you passed
   one with `--token` or `MEMPALACE_MCP_HTTP_TOKEN`, use that.
4. **The SecretRef.** It must resolve to the key itself, one line, no spaces.
5. **A loopback hub with a token.** A hub started with a token, or with
   `MEMPALACE_MCP_EXTRA_ALLOWED_HOSTS` set, needs `apiKey` even on `127.0.0.1`.

A 403 from a local hub with no token usually means a foreign `Host` or `Origin` header, for example
from a proxy. See [run MemPalace locally](#how-do-i-run-mempalace-locally).

After a 401 or 403, the plugin reads the SecretRef again on the next call. Fixing the secret is
enough; no restart. If you changed `authScheme` or `url`, save the config and the plugin reloads.

## How do I share memory between my agents?

By default each agent recalls only its own archived conversations and notes. Curated wings (people,
decisions, projects) are shared by every agent already. To let every agent recall every other
agent's archive:

```json5
config: {
  shareArchiveAcrossAgents: true,
}
```

Do this only when every agent on the Gateway belongs to the same people, and each may read and
quote what the others were told. It also saves up to 2 extra searches per recall. Two agents that
write to the same archive room (same `archiveRoom`, no `agentRooms`) already share that room. See
[Agent isolation](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#agent-isolation).

## How do I give an agent a readable room name?

Captured turns go to a room named after the agent id. For a generated id, map it to a name:

```json5
config: {
  agentRooms: {
    "bot-1f2e3d4c-5b6a-4789-9abc-def012345678": "assistant",
  },
}
```

Notes the agent saves with `memory_store` then go to `assistant-notes` (and topics to
`assistant-notes-<topic>`). Notes saved before the mapping (or with 2.0.0-alpha.4 and earlier) stay
in `<agentId>-notes`, and the agent still recalls them. See
[Archive rooms](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/configuration.md#archive-rooms).

## How do I turn on memory for a group, channel or thread?

Memory is off in every shared conversation (groups, channels, threads, other people's DMs) until a
`conversations` rule opts it in. Each rule picks what the conversation may do:

- **`recall: true`** lets it *read* the palace. Recalled memories are visible to **everyone** in
  the conversation. Narrow it with the rule's `recallWings`.
- **`capture: true`** lets it *write*: its turns are archived to a shared room, other people's
  messages included. Only do this where people expect it. By default these turns are not recalled
  into your private chats (see `recallSharedInPrivate`).
- **Both** treats the conversation like a private chat, except that `memory_store` is never offered.

```json5
config: {
  conversations: [
    // A private Discord channel and its threads: full memory, archived to its own room.
    { match: "agent:*:discord:channel:1234567890:**", recall: true, capture: true, archiveRoom: "workshop" },

    // A team Slack channel (not its threads): recall only, from project wings only.
    { match: "agent:main:slack:channel:c0123abcd", recall: true, recallWings: ["projects", "decisions"] },

    // A release channel: only the release rooms of those wings (recallRooms narrows recallWings).
    {
      match: "agent:main:slack:channel:c0456efgh",
      recall: true,
      recallWings: ["projects", "decisions"],
      recallRooms: ["projects/release*", "decisions/release"],
    },

    // Someone's DMs (dmScope per-channel-peer), archived to a room with a readable name.
    { match: "agent:*:discord:direct:1553410874826301440", recall: true, capture: true, label: "christopher" },

    // Every family WhatsApp group: archive it, never recall into it.
    { match: "agent:main:whatsapp:group:*", capture: true, archiveRoom: "family" },

    // First match wins: a rule with nothing on, placed before a broad one, carves out an exception.
    { match: "agent:*:slack:channel:c9999secret:**" },
    { match: "agent:*:slack:channel:**", recall: true, recallWings: ["public_docs"] },
  ],
}
```

Things to know about `match`:

- Segments are split at `:`. `*` is exactly one segment, `**` any number. `…:channel:123*` is
  rejected; write `…:channel:123:**` (the channel and its threads) or `…:channel:123` (the channel
  only).
- Find a conversation's session key in the Control UI session list, or with the `sessions_list`
  tool.
- Under the default `session.dmScope: "main"`, other people's DMs share the agent's main session
  (`agent:<id>:main`), so a rule can't pick out one person. Set
  `dmScope: "per-channel-peer"` to get keys like `agent:main:slack:direct:<userId>`.

Things to know about rooms:

- A rule without `archiveRoom` gets its own room, `<owner room>-<hash>-shared`. Add `label` to
  name it (`main-christopher-<hash>-shared`); adding it to a rule that already captured starts a
  new room. `/mempalace_status` lists each rule's room.
- `recallRooms` limits the rule's `recallWings` to listed rooms (`wing/room`, or `wing/room*` for a
  prefix). It never adds a wing: list the wing in `recallWings` too.

Full syntax: [Conversation rules](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/configuration.md#conversation-rules).

## How do I keep code or work wings out of recall?

Add them to `excludeWings`. Keep `"source-*"` in the list, because setting it replaces the default.

```json5
config: {
  excludeWings: ["source-*", "work-*", "client_projects"],
}
```

Wings that mirror source code chunk by chunk match short or vague messages at a middling distance
and crowd out real memories. That's why `source-*` is excluded by default. Agents can still search
those wings on purpose through the official MemPalace tools.

To go the other way and recall only from some wings, use `recallWings`. `excludeWings` always wins.
Names match without case, and `-`, `_`, space and `.` count as the same character.

## How do I keep old conversations out of recall?

Set `conversationRecallMaxAgeDays`. Captured conversations are a raw, low-trust log, and as they pile
up, old verbatim turns compete in recall with the curated drawers you distill from them (decisions,
preferences, project notes in their own wings, `memory_store` notes).

```json5
config: {
  conversationRecallMaxAgeDays: 30,
}
```

Captures older than 30 days stop showing up in auto-recall, `memory_recall` and Gateway
`memory.search`. Nothing is deleted: they stay in the palace as provenance (a KG fact's
`source_drawer_id` still resolves, and Gateway `memory.get` still reads them by id), and the official
MemPalace tools still search them. Notes and every other wing recall whatever their age, so the
pattern is: keep the raw log, and copy what should last into a curated wing or a note.

MemPalace applies the cut-off (it's sent as `since` on searches of the capture rooms); the plugin
doesn't check dates itself, so the server must support `since` on `mempalace_search`.

## How do I tune the recall cut-off?

Auto-recall adds up to `recallLimit` memories whose cosine distance to your message is at most
`maxDistance`. Too loose, and unrelated memories show up on every turn. Too tight, and relevant
ones are hidden.

- **The right value depends on your palace**: the embedding model, drawer sizes, what it holds.
  The default `0.6` comes from a spot check against a palace of about 10,000 drawers: relevant hits
  sat at 0.10–0.58, every irrelevant one at 0.61 or more. (The old default, `1.0`, never cut
  anything.)
- **Watch the numbers.** `/mempalace_status` shows a `recall distance` line per agent (see
  [Troubleshooting](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/troubleshooting.md#mempalace_status)).
  If most injected recalls sit just under the cut-off and don't help, lower it. If dropped hits
  cluster just above it and you miss memories you expected, raise it in steps of 0.05.
- **Check one turn.** After a turn in your private chat, `/mempalace_why` lists each recalled
  memory's distance, wing, room and drawer id, the cut-off and the closest dropped distance:

  ```text
  Last auto-recall for agent main in this chat, 2026-12-01T23:40:12.345Z (query 41 chars):
  - 0.412 decisions/deploys drawer_decisions_deploys_1a2b "Deploy window is Tuesday mornings."
  - 0.583 grace/preferences drawer_grace_preferences_9f8e "Grace prefers morning deploys"
  cut-off (maxDistance) 0.600; closest dropped 0.615.
  ```

  A useful memory at 0.583 and noise at 0.615 means the cut-off is about right.
- **Short messages are never searched.** Auto-recall skips messages under 3 words (`ok`,
  `status?`, `yes please`). For scripts written without spaces (Chinese, Japanese, Thai, Lao,
  Khmer, Myanmar), every two characters count as one word, so a question needs about 5 characters.
  Words are runs of letters and digits; emoji and punctuation don't count. A message that has 3
  words only thanks to secrets (API keys, tokens) is skipped as `redacted`. The `memory_recall`
  tool has no minimum, but a query that is nothing but secrets isn't sent.

### Calibrate with your own questions

The package ships a read-only script that runs auto-recall's own search (same wing filters, agent
isolation, over-fetch and short-message rule) at several cut-offs and recommends one.

1. **Write a question set**, one JSON object per line (JSONL). Use about 30 real messages: about
   20 that should recall something and 10 that shouldn't (small talk, general knowledge, things the
   palace doesn't hold). For each, list what auto-recall should add: drawer ids (`drawer_…`, from
   `memory_recall` or the MemPalace tools) or `wing/room` names (`wing/*` for any room, `wing/room*`
   for a room prefix). One match counts as a hit.

   ```json
   {"query": "what did we decide about the deploy window?", "expect": ["drawer_decisions_deploy_7f3a"]}
   {"query": "who looks after the billing service?", "expect": ["people/billing", "decisions/*"]}
   {"query": "what's the capital of France?", "expect": []}
   ```

2. **Run it**, with the palace URL and key in the environment (never as an argument).
   `MEMPALACE_API_KEY` is optional for a loopback url. `MEMPALACE_AUTH_SCHEME` (`bearer` or
   `x-api-key`) sets the header; without it, `authScheme` from `--config` is used, else `bearer`.

   ```bash
   export MEMPALACE_URL=https://palace.example.com/mcp MEMPALACE_API_KEY=…
   # From the installed plugin's package directory (OpenClaw links its own openclaw package there):
   node scripts/calibrate.mjs questions.jsonl --config plugin-config.json --agent main
   # From a checkout of this repository:
   npm ci && npm run calibrate -- questions.jsonl --config plugin-config.json
   # Or with npx (also downloads the openclaw peer dependency):
   npx -p @ggettert/openclaw-mempalace-memory openclaw-mempalace-calibrate questions.jsonl
   ```

   | Option | What it does |
   | --- | --- |
   | `--config <file>` | JSON file holding your `plugins.entries.mempalace-memory.config` object, so the script uses your `recallLimit`, `maxDistance`, wings, archive, isolation and `authScheme` settings. `url` and `apiKey` in it are ignored. |
   | `--agent <id>` | Whose archive rooms are visible. Default `main`. |
   | `--cutoffs <list>` | Cut-offs to try, for example `0.4,0.5,0.6`. Default 0.30 to 0.90 in steps of 0.05. |
   | `--timeout <ms>` | Search timeout. Default 15000. |
   | `--json` | Machine-readable output. |
   | `--show` | Also print each question and the text of the memories it would add. |

3. **Read the report.**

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

   - `k` is `recallLimit`.
   - **precision@k**: share of added memories that were expected, over all questions. Noise on
     questions that should recall nothing lowers it.
   - **recall@k**: share of each question's expectations that were met, averaged over the questions
     that expect something.
   - **hit-rate**: share of those questions with at least one expected memory.
   - **noise**: share of the should-recall-nothing questions that got anything.
   - The recommendation is the cut-off with the best F1 of precision@k and recall@k. Among ties,
     the middle one. A list per question follows, with drawer ids, wings, rooms and distances.

The script only calls `mempalace_search`. It never writes, deletes or reads whole drawers. It
prints drawer ids and distances, but no drawer text and no questions unless you pass `--show`.
Each question is searched once, at the widest cut-off plus auto-recall's 0.2 probe margin, and
each cut-off is then applied exactly as the plugin does. Messages under 3 words (counted after
secret redaction, as auto-recall does) are reported as not searched.

## How do I turn off memory for one agent?

Set `memory.search.enabled: false` in that agent's entry (this is OpenClaw config, not plugin
config). The agent then gets no recall, no capture and no memory tools.

```json5
{
  agents: {
    entries: {
      scratch: { memory: { search: { enabled: false } } },
    },
  },
}
```

An agent also inherits a top-level `memory.search.enabled: false`. To stop only one half for every
agent, set `autoRecall: false` or `autoCapture: false` in the plugin config.

## How do I archive delegated turns?

A delegated turn is one where the agent hands work to a helper (`sessions_spawn` or
`sessions_send`), pauses with `sessions_yield`, and answers later in a "settle" run. The plugin
pairs your message with that later answer and archives them together. This is **beta**.

- **Shared conversations** with a `capture` rule pair without extra settings.
- **Your own DMs** don't pair by default (`pair-audience` in
  `/mempalace_status`). The host gives the settle run a conversation audience there, not an
  owner-private one. To pair them anyway:

  ```json5
  config: {
    trustSettleAudience: true,
  }
  ```

  **On OpenClaw before 2026.12.6, only do this if no one but you holds `operator.write` on the
  Gateway.** On those versions any client with `operator.write` can start a run that looks like a
  settle run in your chat. With this option on, its reply could be archived as your private memory.
  Leave it off there if other people can write to your sessions, for example through shared Control
  UI sessions, `sessions.others: "write"` or session membership. On 2026.12.6 and newer, only admins
  and local backends can forge the settle markers, and they're already fully trusted.

- **CLI-backed agents** (such as `claude-cli`) don't pair: the CLI runner doesn't stamp the
  provenance pairing needs. The hand-off counts as `no-reply` and the later answer as `not-human`,
  so neither is archived.

What is checked before pairing, and the known gaps:
[Delegated turns](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#delegated-turns-beta).
If a delegated turn isn't archived, `/mempalace_status` names the `pair-*` reason. Please
[open an issue](https://github.com/ggettert/openclaw-mempalace-memory/issues) with it.

## How do I archive cron job or subagent output?

Turn on the kinds you want; all are off by default:

```json5
config: {
  captureAutomation: { cron: true, subagents: true }, // heartbeat: false
}
```

The run's reply is archived in `<owner room>-cron` or `<owner room>-subagents`, with a label such as
`[cron job daily-report]` in place of the prompt. Only runs whose memory audience is owner-private
are archived, for example jobs and helpers started from your own DM. Heartbeats are usually noise;
`HEARTBEAT_OK` replies are never archived. Details:
[Automation runs](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#automation-runs).

## How do I see why something wasn't saved?

1. Run `/mempalace_status` in a chat with the agent (owners only). The `capture:` line counts every
   skip by reason.
2. Look up the reason in the
   [skip-reason table](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/troubleshooting.md#skip-reasons).
3. Check the Gateway log. The first skip for each agent and reason is logged once:

   ```text
   mempalace-memory: capture skipped for agent main: audience-missing (further skips of this kind are counted, not logged)
   ```

Most skips are on purpose: heartbeats, cron jobs and subagents (unless `captureAutomation` turns
them on), and shared chats with no rule are never saved.

## How do I upgrade or uninstall?

**Upgrade.**

```bash
openclaw plugins update mempalace-memory
```

OpenClaw keeps the release line you installed from (`@rc` stays on rc; to move to the stable
release, reinstall without a tag). Read the
[CHANGELOG](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/CHANGELOG.md) first. Coming from 2.0.0-alpha.3 or earlier with
a server that reads `X-Api-Key`? Set `authScheme: "x-api-key"` right after
you upgrade (older versions reject the key, so it can't go in first).

### Upgrading from the 2.0 alphas and betas

What to check when coming from 2.0.0-alpha.5 (the first published release) or a later prerelease.
No config keys were renamed or removed. Details are in the
[CHANGELOG](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/CHANGELOG.md).

- **Update OpenClaw first.** The plugin needs OpenClaw 2026.11.12 or newer (was 2026.11.5).
- **Coming from `@alpha`, `@beta` or `@rc`:** reinstall without a tag
  (`openclaw plugins install @ggettert/openclaw-mempalace-memory`) to move to the stable release.
- **Tool allow list:** `memory_forget` is new (2.0.0-beta.0). With a strict tool profile or allow
  list, allow it next to `memory_recall` and `memory_store`.
- **`conversations` rules** (2.0.0-beta.2):
  - A rule without `recallWings` now recalls no other wings (it used to fall back to the global
    list). Give the rule its own `recallWings` if the chat should recall more than its own room.
  - A rule without `archiveRoom` captures to its own `<owner room>-<hash of match>-shared` room.
    Groups no longer recall older captures in `<owner room>-shared`. They stay in the owner's
    scope (recalled in private chats only with `recallSharedInPrivate: true`).
  - A rule `archiveRoom` naming a notes room stops archiving (`room-collision`). One naming an
    owner room or `<owner room>-shared` uses the derived room instead.
- **Notes from before 2.0.0-beta.3:** with `shareArchiveAcrossAgents: false` (the default), notes
  without the plugin's agent header in topic rooms (`<notes room>-*`) or in rooms two agents claim
  are no longer recalled. Re-save them with `memory_store` to recall them. They can no longer be
  deleted through the plugin either. A `memory_store` topic that overlaps another agent's room is
  refused (`room-collision`).
- **New opt-in:** `captureAutomation` (2.0.0-beta.0) is off by default; nothing changes unless you
  set it.

**Uninstall.**

```bash
openclaw plugins uninstall mempalace-memory
```

This removes the plugin's settings from `openclaw.json` (leaving an `enabled: false` marker) and
resets `plugins.slots.memory` to the default (`memory-core`). The plugin keeps no local files. Everything it archived stays in your
palace, in `archiveWing` (default `openclaw_conversations`); remove it there with the MemPalace tools
if you want it gone.

---

## What gets stored?

After each eligible turn, one drawer in `archiveWing` with a short header (agent, private or
shared, session, run, channel, time), your message and the reply, each up to 4,000 characters.
Credential-shaped strings are replaced with `[REDACTED]` first. `memory_store` adds notes to the
agent's notes room. With `captureAutomation`, automation runs add their reply under a label. The
full list, and what isn't stored, is in
[What the plugin stores](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#what-the-plugin-stores).

## Does it work with Claude CLI agents?

Yes. The plugin needs OpenClaw 2026.11.12 or newer, and CLI-backed turns get a memory audience
from 2026.11.10 on
([openclaw/openclaw#194454](https://github.com/openclaw/openclaw/pull/194454)). Verified live on OpenClaw 2026.11.12 with a Claude CLI agent (auto-recall,
auto-capture, `memory_recall` and `memory_store`). Two limits:

- Leave `hooks.allowPromptInjection` on. Without it, the plugin can't tell who started a CLI run
  and skips capture (`provenance-unknown`).
- Delegated turns aren't archived on CLI-backed agents. When the agent hands work to a helper and
  answers later, `/mempalace_status` counts the hand-off as `no-reply` and the later answer as
  `not-human`. See [How do I archive delegated turns?](#how-do-i-archive-delegated-turns).

## Why does OpenClaw warn that it can't verify where the plugin came from?

OpenClaw logs this for every third-party plugin. It means "not an official OpenClaw plugin", not
"tampered with". Review the plugin with `openclaw plugins inspect mempalace-memory`. npm releases
are built in GitHub Actions and published with
[provenance](https://docs.npmjs.com/generating-provenance-statements), so a version's npm page
shows which commit it came from.
