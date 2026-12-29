<p align="center">
  <img src="https://raw.githubusercontent.com/ggettert/openclaw-mempalace-memory/main/assets/icon.png" alt="MemPalace Memory for OpenClaw" width="160">
</p>

# openclaw-mempalace-memory

[![npm version](https://img.shields.io/npm/v/@ggettert/openclaw-mempalace-memory.svg)](https://www.npmjs.com/package/@ggettert/openclaw-mempalace-memory)
[![CI](https://github.com/ggettert/openclaw-mempalace-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/ggettert/openclaw-mempalace-memory/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

**Automatic, audience-aware [MemPalace](https://github.com/MemPalace/mempalace) memory for
[OpenClaw](https://github.com/openclaw/openclaw): recall before every turn, capture after, and memory
only in the chats you allow.**

Before each message, the plugin adds the most relevant memories to the agent's prompt. After each
reply, it saves the exchange in your palace. It complements MemPalace's own MCP tools rather than
replacing them; see [Plugin and MCP: better together](#plugin-and-mcp-better-together).

It connects to MemPalace over HTTP (MCP at a `…/mcp` URL).

Package: `@ggettert/openclaw-mempalace-memory` · Plugin id: `mempalace-memory`

## Why this plugin

[MemPalace](https://github.com/MemPalace/mempalace) is a local-first memory server. It stores conversations word for word and finds them with semantic search, organized into wings (people and projects), rooms (topics) and drawers.

Most memory plugins treat every chat the same, and that stops working once your agent is in group chats. This plugin decides who gets which memories:

- It recalls and saves only in chats you allow. By default that's just your own private chats.
- Each group or channel you opt in gets its own scope, down to specific rooms.
- What a group says is saved in its own room and doesn't flow back into your private chats. Groups can never save notes.
- `/mempalace_status` and `/mempalace_why` show what was recalled and why.

## Tested with

- **OpenClaw** 2026.11.12 (the minimum), plus `latest` and `beta`: CI runs the typecheck and tests
  against all three on every pull request and weekly (beta failures don't block merges).
- **MemPalace** 3.11 or newer; tested with 3.12. 3.9 works but is
  [slow](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/troubleshooting.md#slow-or-partial-results).
- **Node.js:** 24.16+ (below 25) or 26.1+, the same range as OpenClaw (`engines` in `package.json`).
- **Channels:** used daily on Discord and Slack. Rules work the same way on every channel.

## Quick start

### 1. Run a MemPalace server

Install MemPalace 3.11 or newer first. The MemPalace project recommends [`uv`](https://docs.astral.sh/uv/): `uv tool install mempalace` (or `pipx install mempalace`). See [MemPalace's install guide](https://github.com/MemPalace/mempalace#install) for Docker and other options.

Pick one.

**a) Local: MemPalace on the same machine as OpenClaw.**

```bash
mempalace serve        # listens on 127.0.0.1:8765, no token
```

- The plugin's url is `http://127.0.0.1:8765/mcp`. A loopback server needs no token, so leave out
  `apiKey`.
- Use `127.0.0.1` or `localhost`. `mempalace serve --host ::1` doesn't start on MemPalace 3.12.0.
- Run one hub per palace. The hub is the one `mempalace serve` process that owns a palace; every
  client, this plugin included, talks to it instead of opening the palace files directly. Don't
  launch a second server that writes to the same palace. If OpenClaw also has MemPalace's own MCP server registered (for the official skill), point it
  at the same hub:

  ```bash
  openclaw mcp set mempalace '{"url":"http://127.0.0.1:8765/mcp","transport":"streamable-http"}'
  ```

- The plugin is another client of your hub, as in MemPalace's
  [shared-brain setup](https://mempalaceofficial.com/guide/shared-brain.html), so agents running
  `mempalace-mcp` over stdio keep working alongside it. The plugin itself speaks HTTP only
  ([#26](https://github.com/ggettert/openclaw-mempalace-memory/issues/26)).

More in the FAQ:
[run MemPalace locally](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/faq.md#how-do-i-run-mempalace-locally).

**b) Remote or team: MemPalace on another machine.**

- Run `mempalace serve` with a token, over `https`: its own TLS (`--tls-cert`, `--tls-key`) or
  behind a TLS proxy. See MemPalace's
  [remote server guide](https://mempalaceofficial.com/guide/remote-server.html) and
  [CLI reference](https://mempalaceofficial.com/reference/cli.html).
- The plugin sends the token as `Authorization: Bearer <token>` (`authScheme: "bearer"`, the
  default). If your server expects `X-Api-Key`, set `authScheme: "x-api-key"`.
- Store the token as a secret, not in `openclaw.json`. With OpenClaw's secret store:

  ```bash
  # Paste the token, then Ctrl-D. A protected secret can't be read back once saved.
  openclaw secrets store set MEMPALACE_API_KEY --kind secret --value-file -
  ```

  Any SecretRef source works (`env`, `file`, `exec`, `store`). See OpenClaw's
  [secrets docs](https://docs.openclaw.ai/gateway/secrets).

### 2. Install the plugin

```bash
# From ClawHub (OpenClaw's default source)
openclaw plugins install @ggettert/openclaw-mempalace-memory

# Or from npm
openclaw plugins install npm:@ggettert/openclaw-mempalace-memory
```

- An `npm:` install asks you to confirm, because npm isn't a trusted source by default. In scripts,
  review the package and pass `--force`.
- The plugin needs your consent to its capabilities. Without a terminal to ask, the install stops
  with `requires capability consent`; in scripts, pass `--accept-capabilities` (from either source).
- OpenClaw warns that it can't verify where the plugin came from. That's normal for third-party
  plugins; see the
  [FAQ](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/faq.md#why-does-openclaw-warn-that-it-cant-verify-where-the-plugin-came-from).

### 3. Turn it on

In `~/.openclaw/openclaw.json` (JSON5):

```json5
{
  plugins: {
    // If you use a plugins.allow list, add "mempalace-memory" to it.
    slots: { memory: "mempalace-memory" },
    entries: {
      "mempalace-memory": {
        enabled: true,
        // Required: lets the plugin read the turn. Sits next to config, not inside it.
        hooks: { allowConversationAccess: true },
        config: {
          // a) Local:
          url: "http://127.0.0.1:8765/mcp",

          // b) Remote, instead:
          // url: "https://palace.example.com/mcp",
          // apiKey: { source: "store", provider: "default", id: "MEMPALACE_API_KEY" },
        },
      },
    },
  },
}
```

- The change applies on save. Restart the Gateway only if you turned config reload off.
- If your tool policy uses a strict profile or allow list, allow `memory_recall`,
  `memory_store` and `memory_forget` (for example with `tools.alsoAllow`). Auto-recall runs only
  when the turn's tool policy allows `memory_recall`.

Every option is in the
[configuration reference](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/configuration.md).

### 4. Check it works

Send your agent a message in a private chat, then send `/mempalace_status` there. You should see
`last connect ok` and counters for the agent:

```text
mempalace-memory 2.1.1 (auto-recall on, auto-capture on)
palace: last connect ok at 2026-11-23T18:00:01.112Z; last ok 2026-11-23T18:20:44.090Z; last error none; warm-up search ok 1
agent main: memory enabled
  recall: 1 injected, 0 no hits, last 2026-11-23T18:20:43.871Z; skipped: none
  recall distance: best injected 0.3-0.4 1; closest dropped none 1
  capture: 1 queued, 0 paired, 1 written, 0 already present, 0 dropped, 0 failed, last 2026-11-23T18:20:52.310Z; skipped: none
```

`written` going up means your exchange was saved to the palace.

- The Gateway log shows `mempalace-memory: registered` and `mempalace-memory: connected`.
- `disabled until configured (…)` means the config is missing or wrong; the text in brackets says
  what.
- `last error auth` means the server refused the key. See
  [fix a 401](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/faq.md#how-do-i-fix-a-401-or-403).
- `/mempalace_why` in the same private chat lists what auto-recall added on your last turn, with
  distances, or why it added nothing. It's owner-only: anyone else is refused.

More in [Troubleshooting](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/troubleshooting.md).

## How it works

![Flow: your message, audience check, recall, model reply, capture; a chat that isn't allowed gets no recall and no capture](https://raw.githubusercontent.com/ggettert/openclaw-mempalace-memory/main/assets/how-it-works.svg)

- **Auto-recall.** Before each of your messages, it searches the palace and adds the closest
  memories (3 by default) to the prompt, marked as untrusted reference data. The search query is
  your message, with common secret formats redacted; it's sent even with auto-capture off
  ([details](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#search-queries)).
- **Auto-capture.** After each successful turn you sent, it saves your message and the reply, with
  common secret formats redacted, to the wing `openclaw_conversations`, in a room named after the agent.
  Older captures can be left out of recall with `conversationRecallMaxAgeDays`; nothing is deleted.
- **Tools.** Agents get `memory_recall` (which can be narrowed to one room or a date range with
  `room`, `since` and `before`), `memory_store` and `memory_forget` (deletes only the
  agent's own notes and captured turns). Gateway `memory.search`, `memory.get`,
  `memory.status` and Active Memory work too.
- **Owner-only by default.** Memory works in the agent owner's private chats. Groups, channels,
  threads and other people's DMs get nothing unless you opt them in. Each agent recalls only its own
  saved conversations unless you share them. OpenClaw decides who the owner is: on chat channels,
  that's the senders in
  [`commands.ownerAllowFrom`](https://docs.openclaw.ai/gateway/config-channels/commands).
  An opted-in group can be limited to specific rooms with `recallRooms`.
- **Never blocks a chat.** Loading never fails, and startup never waits on the network. A slow or unreachable palace skips
  recall for that turn instead of stalling it.
- **Known limitation: delegated turns on CLI agents.** When an agent hands work to a helper and
  answers later, that exchange isn't archived on CLI-backed agents such as `claude-cli`.
  `/mempalace_status` counts the hand-off as `no-reply` and the later answer as `not-human`. See
  [archive delegated turns](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/faq.md#how-do-i-archive-delegated-turns).

## Documentation

- [Configuration](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/configuration.md):
  every option, its default and limits, and when changes apply.
- [FAQ](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/faq.md): how to run
  MemPalace locally, share memory between agents, turn it on for a group, tune recall, and more.
- [Privacy and security](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md):
  who gets memory, what is stored, delegated turns, known limitations.
- [Troubleshooting](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/troubleshooting.md):
  `/mempalace_status`, every skip reason, common problems.
- Coming from a 2.0 prerelease? See the
  [CHANGELOG](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/CHANGELOG.md) and
  [upgrading from the 2.0 alphas and betas](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/faq.md#upgrading-from-the-20-alphas-and-betas).

## Plugin and MCP: better together

MemPalace already ships an MCP server and an official OpenClaw skill, `mempalace`
([integrations/openclaw](https://github.com/MemPalace/mempalace/tree/main/integrations/openclaw),
[guide](https://mempalaceofficial.com/guide/openclaw.html)). This plugin doesn't replace them. Use
both, pointed at the same MemPalace hub; their tool names don't clash.

- **MCP (the official skill)** gives the agent the whole palace: search, the knowledge graph,
  diaries, maintenance and setup. The agent uses it when it decides to.
- **This plugin** makes everyday memory automatic and keeps it in the right chats.

What the plugin adds on top of MCP:

- **Memory happens every turn.** Recall runs before each message and capture after each reply.
  With MCP alone, the model has to remember to search and to save, and how often it does depends on
  the model and the prompt.
- **It knows who is in the chat.** Memory is owner-only by default. Each group or channel is opted
  in with its own wing list, and anything said there is saved to separate `-shared` rooms and
  labelled, so the agent can tell it apart from the owner's notes. MCP tools see every wing the
  server's key allows, in any chat.
- **Recalled text is marked as untrusted reference data**, so the agent treats it as context, not
  instructions. Common secret formats are redacted before saving, and `memory_forget` deletes only
  the agent's own notes and captured turns.
- **It never blocks a chat.** A slow or unreachable palace skips recall for that turn instead of
  stalling the reply.
- **It's OpenClaw's memory.** It fills the memory slot, so Gateway `memory.search` / `memory.get`,
  Active Memory and `/mempalace_status` work, and saved conversations stay with each agent unless
  you set `shareArchiveAcrossAgents`.

MCP alone is enough for one person and one agent in private chats, if you're fine with the agent
saving and searching only when it thinks to.

The plugin's limits don't extend to the MCP tools: in a group, an agent with both can still reach
private wings through `mempalace_*`. To keep groups to the plugin's scoped memory, see
[Known limitations](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#known-limitations).

### The bundled skill

This package also ships a short agent skill, `mempalace-memory`
([source](https://github.com/ggettert/openclaw-mempalace-memory/tree/main/skills/mempalace-memory)).
It tells agents when to use `memory_recall`, `memory_store` and `memory_forget`, that recalled text is untrusted, never
to store secrets, and to use the official skill for anything beyond quick search and store.

- `memory_search` (for local notes files) is a different tool; this plugin doesn't provide it.
- OpenClaw loads the skill only while the plugin is enabled and selected in `plugins.slots.memory`.
- A bundled, managed, agent or workspace skill with the same name replaces it.
- Turn it off with `skills.entries.mempalace-memory.enabled: false`. Check it with
  `openclaw skills check`. See OpenClaw's [skills docs](https://docs.openclaw.ai/tools/skills#plugins-and-skills).

## Security

Report vulnerabilities, including memory reaching a chat it shouldn't, through
[GitHub Security Advisories](https://github.com/ggettert/openclaw-mempalace-memory/security/advisories/new),
not the public tracker. See
[SECURITY.md](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/SECURITY.md).

## Contributing

Building from source, tests and releases:
[CONTRIBUTING.md](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/CONTRIBUTING.md).

## License

MIT. See [LICENSE](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/LICENSE).
