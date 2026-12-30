# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Prereleases (`X.Y.Z-alpha.N`, `-beta.N`, `-rc.N`) are published under a matching npm and
ClawHub dist-tag (`alpha`, `beta`, `rc`). Stable releases publish as `latest`.

## [Unreleased]

## [2.1.2] - 2026-12-30

A brand-new MemPalace palace no longer looks broken, MemPalace 3.12.1 is the minimum, and a new manual
clean-install check.

### Fixed

- A new palace with nothing saved yet no longer looks broken. MemPalace answers searches and status
  with `No palace found` until its first write, and also when it can't open the palace. Searches
  (recall, `memory_recall`, `memory_forget` by query, `memory.search`) now return no hits instead of
  failing. Status shows it as its own state rather than healthy or unavailable: `/mempalace_status`
  says `palace: connected, but MemPalace reports no palace yet …`, `memory.status` reports
  `degraded` with what to check, and the warm-up logs it once at info. Other tool errors fail as before.
- The `disabled until configured (…)` message for a missing or unparsable url said `absolute https
  URL`, though plain http on loopback is accepted. It now says `absolute URL (https, or http on loopback)`.

### Changed

- MemPalace 3.12.1 is the supported minimum (README and docs). A fresh 3.11 or 3.12.0 install
  pulls `tokenizers` 1.0, which breaks saving and search; 3.12.1 caps it.
- The README's install step says scripted installs need `--accept-capabilities`: without a terminal,
  `openclaw plugins install` stops with `requires capability consent`.
- New manual workflow, `Clean install`: follows the README on a fresh runner and checks the plugin
  connects, finds a stored note, and fails cleanly while MemPalace is down. No secrets or model.

## [2.1.1] - 2026-12-29

Docs and packaging only; no code changes.

### Changed

- The README opens with a "Why this plugin" section (what MemPalace is and how this plugin scopes
  memory by audience) and Quick start step 1 says how to install MemPalace.
- The README states the supported Node.js range (24.16+ below 25, or 26.1+), matching `engines`.
- The package now ships `assets/icon.png`, so OpenClaw and ClawHub can show the plugin icon.

## [2.1.0] - 2026-12-29

Room-level recall scope, readable shared-room names and an optional age limit for captured
conversations. Also fixes a false `plugin service failed` error after a Gateway reload and confirms
the plugin is ready for the plugin SDK removals in OpenClaw's first January 2027 stable release.
2.0.2 was never published; its changes ship here.

### Added

- **Room-level recall scope for conversation rules** (`recallRooms`). A rule can limit its
  `recallWings` to listed rooms: `"projects/alpha"`, or `"projects/alpha*"` for every room starting
  with `alpha`. It only narrows: a wing must also be in the rule's `recallWings`, a wing without an
  entry isn't recalled, `excludeWings` still wins, and the rule's own room in `archiveWing` is
  unchanged (entries naming `archiveWing` are ignored). Auto-recall and `memory_recall` both apply it.
  Exact rooms are searched one per call (up to 8); a `room*` prefix or more rooms use one wider
  search per wing, filtered to the listed rooms. Rooms are case-sensitive, like MemPalace's room
  filter. Entries that can't grant anything are logged, not rejected. ([#40](https://github.com/ggettert/openclaw-mempalace-memory/issues/40))
- **`memory_recall` takes `room`, `since` and `before`.** They narrow the chat's scope and never
  widen it: a room outside it (in a group, an owner, notes, automation, other agent's or other
  conversation's room) returns `room-out-of-scope` before anything is searched, and every result is
  checked against the full scope again. `since` / `before` take an ISO date or datetime and go to
  MemPalace's `mempalace_search` filters, which apply the window; a malformed or blank date gets a
  message naming the argument, and a window MemPalace refuses because `since` isn't earlier than
  `before` gets `since must be earlier than before` (both `invalid-argument`).
  ([#40](https://github.com/ggettert/openclaw-mempalace-memory/issues/40))
- **Readable names for derived shared rooms** (rule `label`). `{ match: "…", label: "christopher" }`
  captures to `<owner room>-christopher-<hash>-shared` instead of `<owner room>-<hash>-shared`. The
  hash and suffix survive the 60-character cut. Rules without `label` keep exactly the room they
  had; the plugin doesn't derive a label from `match` on its own, since that would move existing
  rooms. Adding a label to a rule that already captured starts a new room.
  ([#76](https://github.com/ggettert/openclaw-mempalace-memory/issues/76))
- **Age conversation captures out of recall** (`conversationRecallMaxAgeDays`). With N set,
  auto-recall, `memory_recall` and Gateway `memory.search` recall captured conversations only from
  the last N days. The cut-off goes to MemPalace as `since` on searches of the plugin's capture
  rooms; notes and other wings are searched as before, and nothing is deleted (Gateway `memory.get`
  still reads an older capture by id). A `memory_recall` `before` earlier than the cut-off returns no
  captured conversations and still searches notes and other wings. `/mempalace_status` shows
  `conversation recall max age: N days`. Unset (the default) changes nothing.
  ([#56](https://github.com/ggettert/openclaw-mempalace-memory/issues/56))
- `/mempalace_status` lists each conversation rule's archive room per agent
  (`conversations[0] → main: main-christopher-57316fb7-shared`), without the match pattern.
  ([#76](https://github.com/ggettert/openclaw-mempalace-memory/issues/76))

### Fixed

- After OpenClaw reloads plugins, the Gateway can stop the plugin's service and start it again on
  the same registration. `start()` threw `plugin stopped`, which the Gateway logged at ERROR as
  `plugin service failed`, and memory on that registration stayed off until the next full plugin
  load. `start()` now resumes after a stop: it opens a new palace client, runs the warm-up again
  and takes capture writes on a new queue. Stopping still drains, closes and clears exactly as
  before. (#77)

### Changed

- Checked against every plugin SDK deprecation OpenClaw lists for removal in its first January 2027
  stable release (OpenClaw 2026.12.22 and 2026.12.24-beta.1 to beta.3). The plugin uses none of
  them: it already reads sessions with the async `getSessionEntryAsync`, and `listAgentIds` /
  `resolveAgentConfig` read the canonical `agents.entries` roster. No runtime change. The
  minimum is still OpenClaw 2026.11.12. The test suite's Gateway configs now use
  `agents.entries` instead of the `agents.list` form that goes away after 2027-01-02. (#81)

## [2.0.1] - 2026-12-28

### Changed

- `getTimeoutMs` now defaults to 3 s (was 15 s), the same as `recallTimeoutMs`. The 15 s default
  covered slow `mempalace_get_drawer` on MemPalace 3.9.0
  ([MemPalace #2619](https://github.com/MemPalace/mempalace/issues/2619)), fixed in 3.11.0; on 3.12
  a get takes about 10–20 ms. On MemPalace 3.9 or 3.10, set `getTimeoutMs: 15000`.

## [2.0.0] - 2026-12-07

First stable 2.0 release. The code is the same as 2.0.0-rc.3; only the version and the docs'
prerelease notes changed. Everything new in 2.0 is in the prerelease entries below, from
2.0.0-alpha.1 through 2.0.0-rc.3. Coming from a prerelease, see
[upgrading from the 2.0 alphas and betas](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/faq.md#upgrading-from-the-20-alphas-and-betas).
Published under `latest` on npm and ClawHub; install without a tag.

## [2.0.0-rc.3] - 2026-12-05

Skips auto-recall on host-started turns, classifies palace tool errors, and makes the first recall after a cold start reliable (warm-up search plus a 3-strike recall breaker). Published under the `rc` dist-tag on npm and ClawHub.

### Changed

- Auto-recall now skips turns the host started: exec and process completion wakes, `sessions_send`
  messages from other agents, settle and announce wakes, and other system input. It searched on
  their host text, which pulled loosely related memories into every internal wake. These turns are
  classified the same way capture classifies them and counted as `not-human` (a turn whose origin
  can't be told on a CLI-backed agent as `provenance-unknown`), also in `/mempalace_why`. The new
  `recallOnHostTurns` option (default `false`) turns auto-recall back on for them. The
  `memory_recall` tool still works on these turns. (#66)

### Fixed

- Tool errors from the palace can now be told apart at the default log level. Warn lines and the
  `/mempalace_status` last error showed only `tool error`. They now add a fixed reason code
  (`invalid-argument`, `not-found`, `timeout`, `storage`, `rate-limited`, `internal` or `unknown`),
  for example `recall failed for agent wren: mempalace_search: tool error (storage)`, and the
  status counts tool errors per code. The code comes from fixed word patterns matched on the
  server's message after it's cut to 200 characters; the message itself stays in debug logs
  only, and tool results still say only `tool`. The codes are listed in
  [troubleshooting](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/troubleshooting.md#tool-error-reasons). (#68)
- The first recall after a Gateway start no longer times out on a cold server. The start-up
  warm-up ran only the MCP handshake, so the first real search paid for loading the server's
  embedding model and index, timed out at `recallTimeoutMs` and started the 60 s back-off. After
  connecting, the warm-up now also runs one search with a fixed, content-free query and a 15 s
  deadline, and drops its result unread. Its outcome is counted (`warm-up search` on the
  `/mempalace_status` palace line); its query and results are never logged. A failed warm-up
  doesn't start a back-off. (#67)
- One failed or slow recall no longer pauses an agent's memory for a minute. Any single timeout or
  connection, HTTP, auth or protocol error used to start a fixed 60 s back-off. Each agent now has a
  recall breaker: the first and second failure in a row skip only their own turn, the third pauses
  search for 5 s, and each further failure doubles the pause up to 60 s, with equal jitter. Any
  successful search closes it, including one with no hits; a query left empty by redaction sends
  nothing and neither closes it nor counts. Auto-recall, `memory_recall`, `memory_forget` by query and Gateway
  `memory.search` share it per agent: a failed search on any of them counts toward it (a failed
  `memory_forget` search also still counts as a forget failure), and a successful one resets it.
  Tool errors still never count. `/mempalace_status` shows a
  `recall back-off:` line per agent while it has failures; the log has one info line for the first
  failure of a streak, one warn line when the breaker trips and one info line when it closes,
  instead of a warn line per failure. See
  [Recall back-off](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/troubleshooting.md#recall-back-off).

## [2.0.0-rc.2] - 2026-12-02

Redacts secrets in search queries. Published under the `rc` dist-tag on npm and ClawHub.

### Security

- Search queries are now redacted like captured text. Auto-recall sent the current message to the
  palace as its search query without secret redaction, also with `autoCapture: false`; so did
  `memory_recall`, `memory_forget` and Gateway `memory.search`. Every search now goes through the
  same pattern-based redaction (`redactSecrets`), applied before the query is cut to 250
  characters so a secret at the cut isn't sent as a fragment. A query left with no words isn't
  sent, and auto-recall skips a message left with fewer than 3 words as `redacted`. Queries
  without secrets are sent as before. Reported by the ClawHub security scan.

## [2.0.0-rc.1] - 2026-12-02

Fixes `/mempalace_why` as a Discord slash command. Published under the `rc` dist-tag on npm and
ClawHub.

### Fixed

- `/mempalace_why` as a Discord slash command in the owner's private chat always answered
  `Not available in this chat.`; typed as a message it worked. Discord's native command path
  passes no session id, and the plugin treated a missing id as a different session. It now reads
  the session's current id from OpenClaw's session store for the same agent and session key and
  still refuses when that id differs, can't be read, or the sender isn't the owner.

## [2.0.0-rc.0] - 2026-12-02

Release candidate for 2.0.0: config keys are final. Makes `/mempalace_why` owner-only and needs
OpenClaw 2026.11.12 or newer. Published under the `rc` dist-tag on npm and ClawHub.

### Security

- `/mempalace_why` answers only when OpenClaw marks the sender as the owner (`senderIsOwner`), so
  an allowlisted non-owner sharing the owner's session (default `dmScope: "main"`) can't see the
  owner's last recall (wing, room, drawer id, 80-character previews).

### Added

- `/mempalace_why`: in the owner's private chat, shows what auto-recall added on the last turn
  (wing, room, distance, drawer id, a short redacted preview), the cut-off and the closest dropped
  distance, or the skip reason. Anywhere else it answers `Not available in this chat.` State is in
  memory only, per agent and session, at most 200 sessions.
- When a loopback palace refuses the connection (the local hub isn't running), the log line and
  `/mempalace_status` `last error` add a fixed hint, ``(is `mempalace serve` running?)``. It names
  no host or port. Remote URLs and other errors are unchanged.
- README local setup: the plugin is another client of your MemPalace hub, linking MemPalace's
  shared-brain guide; troubleshooting entry for a palace on localhost that can't be reached.
- README: icon, a how-it-works diagram, and a short "Tested with" section in place of the long
  status list. FAQ: upgrading from the 2.0 alphas and betas. Troubleshooting: a local hub behind
  `HTTP_PROXY` / `HTTPS_PROXY` needs `127.0.0.1,localhost` in `NO_PROXY`. The images live in
  `assets/`, which isn't shipped in the package.

### Changed

- **Needs OpenClaw 2026.11.12 or newer** (was 2026.11.5): `peerDependencies` and
  `openclaw.install.minHostVersion` are now `>=2026.11.12`. On an older OpenClaw, update OpenClaw
  first. Claude CLI-backed agents need 2026.11.10 or newer to get a memory audience at all, and
  2026.11.12 is the oldest version this release is tested on.
- CI runs the typecheck and unit tests against OpenClaw 2026.11.12 (the minimum), `latest` and
  `beta`, on every pull request and weekly. A failing `beta` job shows red but doesn't fail the run.

## [2.0.0-beta.3] - 2026-12-01

Security fix: overlapping agent room names no longer let one agent recall or delete another
agent's memories. With `shareArchiveAcrossAgents: false` (the default), notes saved before this
release in topic rooms must be re-saved to be recalled. Published under the `beta` dist-tag on npm
and ClawHub.

### Security

- Overlapping agent rooms could leak or delete another agent's memory: agent `main` treated every
  `main-notes-*` room as its own notes topic, including the rooms of agent `main-notes-finance`.
  A room name prefix no longer grants access. In a notes topic, or in any room two agents claim
  differently (checked across every agent the Gateway lists, shared and conversation rooms
  included), recall, `memory.search` / `memory.get` and `memory_forget` use only drawers whose
  plugin header names the agent. Without the Gateway's agent list, headerless drawers are skipped.
  Overlaps are logged and shown in `/mempalace_status`. Headers aren't signed, and the raw
  `mempalace_*` MCP tools bypass all of this.

### Changed

- `memory_store` notes start with a header naming the agent (`agent=<id> source=note`), and a
  topic that overlaps another agent's room is refused (`room-collision`).
- Headerless notes from earlier versions in topic rooms (`<notes room>-*`) or overlapping rooms are
  no longer deletable through the plugin, and with `shareArchiveAcrossAgents: false` no longer
  recalled either (with `true`, every agent recalls them as before); see
  [Agent isolation](https://github.com/ggettert/openclaw-mempalace-memory/blob/main/docs/privacy-and-security.md#agent-isolation).

## [2.0.0-beta.2] - 2026-12-01

Security fix: a shared conversation's recall now reads only its own rule's room plus the rule's own
`recallWings`. Published under the `beta` dist-tag on npm and ClawHub.

### Security

- A shared conversation's recall could read the owner's private rooms and other conversations'
  rooms (a rule without `recallWings` fell back to the global list). It now reads only its rule's
  own room plus the rule's own `recallWings`, re-checked against the live rule.
- A rule room that is any listed agent's private room is never written or read (`room-collision`).

### Changed

- Each rule without `archiveRoom` captures to its own `<owner room>-<hash of match>-shared` room.
  Groups no longer recall older captures in `<owner room>-shared`; the owner's shared scope keeps them.
- A rule's `recallWings` unset now means no other wings, not the global list. New skip reason
  `scope-changed`.
- A rule `archiveRoom` naming a notes room (the agent's own included) now stops archiving
  (`room-collision`); one naming an owner room or `<owner room>-shared` uses the derived room.

## [2.0.0-beta.1] - 2026-12-01

Docs only; no code changes from 2.0.0-beta.0. Explains how the plugin complements MemPalace's MCP
tools, and gives npm and ClawHub a new one-line description. Published under the `beta` dist-tag on
npm and ClawHub.

### Changed

- README: new one-line summary, and a "Plugin and MCP: better together" section on what the plugin
  adds to MemPalace's MCP tools and the official skill, and when MCP alone is enough. npm and
  ClawHub descriptions use the same summary. `memory_forget` is now listed as verified live.

## [2.0.0-beta.0] - 2026-12-01

First beta. Adds `memory_forget` (parity with OpenClaw's `memory-lancedb`) and opt-in capture of
automation runs, and corrects recall skip reasons. Verified live on OpenClaw 2026.11.12 with a
Claude CLI agent, including a `conversations` rule in a Discord channel. Published under the `beta`
dist-tag on npm and ClawHub.

### Changed

- Skill: sharing recalled memories in a shared conversation now depends on who can read the reply,
  not only on whether the owner asked. Privacy docs: new known limitation, other palace tools (the
  official `mempalace_*` MCP tools) aren't covered by the plugin's scoping, with hard-limit options.

### Added

- `memory_forget` tool, as in OpenClaw's `memory-lancedb` (#39): delete by `memoryId` or by `query`
  (exactly one). A query searches only the agent's own rooms. If exactly one hit is within cosine
  distance 0.3 (similarity 0.7 or more) and it's within 0.1 (similarity above 0.9), it's deleted;
  otherwise up to 5 candidates (id, room, preview) are listed and nothing is deleted. Deletes only
  the agent's own drawers in `archiveWing`: its notes rooms and topics (current and legacy), and in
  its owner and automation rooms only turns whose capture header names this agent and an
  owner-private turn. Shared rooms, other agents' rooms and other wings are refused. Each drawer is
  fetched and checked before the delete. A chunk id resolves to its drawer, and the whole drawer
  (every chunk) is deleted. Offered only in owner-private turns of chat sessions: never in shared
  conversations, subagent, cron, ACP or heartbeat sessions, or when memory is off. Declared
  side-effecting in the manifest. `/mempalace_status` adds a `forget:` line (deleted, candidate
  lists, refused, not found, failed) once the tool has run.
- `memory_recall` results show each hit's drawer id, `(id drawer_…)`: the drawer's own id for a
  chunked drawer, the same id Gateway `memory.get` and `memory_forget` take. Auto-recall blocks are
  unchanged.
- `captureAutomation: { cron, heartbeat, subagents }` (all `false` by default) archives the reply
  of automation runs of those kinds (#2). Only runs whose own host-minted memory audience is
  owner-private are archived. Shared-conversation automation is skipped (`automation-shared`), even
  when a `conversations` rule captures that chat. The drawer holds a fixed label (`[cron job <id>]`,
  `[heartbeat run]`, `[subagent run]`), never the prompt, and the redacted reply, in
  `<owner room>-cron`, `-heartbeat` or `-subagents`. The header carries `automation=<kind>`.
  Silent replies, steered runs and room collisions are skipped. The owner's recall includes these
  rooms. `/mempalace_status` shows the kinds that are on.

### Fixed

- Auto-recall no longer counts `tool-policy` when the plugin itself withheld `memory_recall`. The
  host lists only a turn's active tools, and the plugin doesn't offer `memory_recall` to turns whose
  memory audience may not recall. For example, turns the host starts in a chat (subagent settle and
  announce runs) get a `conversation` audience even in the owner's DMs, and a helper whose lineage
  the host can't verify gets none. Those turns now count the audience reason
  (`conversation-not-allowed`, `audience-missing`, …), or `memory-disabled`,
  instead of sending you to `tools.alsoAllow`. `tool-policy` now means the turn could recall but its
  tool policy removed the tool. Recall behavior is unchanged; only the reason is.

## [2.0.0-alpha.6] - 2026-11-30

First release published to ClawHub, and the first npm release built and published by GitHub
Actions with provenance. No behavior changes since 2.0.0-alpha.5.

### Changed

- Docs: Claude CLI agents are now verified live on OpenClaw 2026.11.12 (auto-recall, auto-capture,
  `memory_recall`, `memory_store`). Still unverified: shared-conversation rules and delegated-turn
  pairing on Claude CLI agents.
- Tests use made-up Discord and agent ids instead of real ones; the code copied from OpenClaw in
  `src/policy.ts` now carries OpenClaw's MIT license notice.

## [2.0.0-alpha.5] - 2026-11-30

First release published to npm (2.0.0-alpha.4 is listed below but was never published).

### Changed

- **Behavior change if you use `agentRooms`: `memory_store` notes now follow the mapping.** An agent
  mapped to `vesper` stores notes in `vesper-notes` (topics in `vesper-notes-<topic>`) instead of
  `<agentId>-notes`. Agents without an `agentRooms` entry are unchanged, and `archiveRoom` still
  doesn't affect notes (agents sharing it keep separate notes). Existing drawers are not moved: the
  owner still recalls the old `<agentId>-notes` rooms, and shared-conversation rooms can't use or
  extend any configured agent's current or old notes room.

### Fixed

- **Long room names no longer lose their suffix.** Rooms are still cut to 60 characters, but now
  only the base is cut, so `-notes`, `-shared` and the `<notes room>-` prefix of a topic always
  survive. Before, an `agentRooms` value or agent id of 54+ characters made `<room>-notes` the
  owner room itself, and a 60-character owner room named by a rule `archiveRoom` got the owner
  room back as its "shared" room, so shared-chat text could be filed as owner-private. If a cut
  shared room still equals an owner or notes room, the turn isn't archived (new skip reason
  `room-collision`). The default `<owner room>-shared` is now cut to 60 characters as well; shared
  turns stored under the old, longer name stay in the owner's scope. A configured room name over
  60 characters is still accepted but now logs a warning. Rooms also start and end with a letter or
  digit, as MemPalace requires (a name like `_room.` becomes `room`).

## [2.0.0-alpha.4] - 2026-11-24

Never published to npm or ClawHub (neither were 2.0.0-alpha.1 to 2.0.0-alpha.3; their changes are
listed below). This release adds support for the official MemPalace server (`mempalace serve`,
local or remote), fixes from an independent review of the delegated-turn parsing, and a docs
restructure.

Verified live on OpenClaw 2026.11.5 with embedded-runtime agents: auto-recall, auto-capture and
`/mempalace_status`, against a palace server that reads `X-Api-Key` (`authScheme: "x-api-key"`).
Verified end to end against MemPalace 3.12.0 `mempalace serve` on 127.0.0.1, with and without a
token. Not yet verified live: Claude CLI-backed agents (need OpenClaw 2026.11.10),
shared-conversation rules, install from npm/ClawHub.

### Changed

- **Breaking: the API key is now sent as `Authorization: Bearer <key>` by default**, which is what
  official `mempalace serve` expects. 2.0.0-alpha.3 and earlier always sent `X-Api-Key`, which
  official serve rejects with 401. If your server or proxy reads `X-Api-Key` (for example a palace
  daemon behind Caddy), set `authScheme: "x-api-key"` right after upgrading (older versions reject the
  key), or every palace call fails as `auth`.

### Added

- `authScheme` config option: `"bearer"` (default) or `"x-api-key"`. The live smoke and calibration
  scripts read it from `MEMPALACE_AUTH_SCHEME` (calibration also from `--config`).
- `apiKey` is optional when `url` is loopback (`localhost`, `127.0.0.1`, `[::1]`), for a local
  `mempalace serve` hub, which needs no token on a loopback bind. Without a key the plugin sends no auth
  header. Any other host still requires `apiKey`; a config without one registers only the
  placeholder service, as before. Verified end to end against MemPalace 3.12.0 `mempalace serve` on
  127.0.0.1 with and without a token (auto-recall, auto-capture, `memory_store`, `memory_recall`,
  memory capability search/get/health).

### Fixed

- **A chat.send client can no longer hide a steered message as a slash command.** A row counts as a
  host command row only when its `command-input:` key has no `:user` suffix and the row carries no
  provenance. chat.send stores the client's own key as `<key>:user` with `external_user`
  provenance, so a client choosing `command-input:…` got its message skipped as a steering witness,
  and the run could be archived as the owner's turn.
- **The CLI steering rule applies only to runs positively recognized as CLI runs.** Before, any run
  whose hook context lacked `sandboxed` got it, agentsapi included, which takes steered input mid-run.
  A CLI run is now recognized by the hook prompt and the hook's own reply (`api: "responses"`) the
  CLI runner ends its agent_end messages with. Any other run gets the full steering check, which
  fails closed.
- **A `sessions_send` hand-off pairs when the host hashed the settle run id.** The host hashes ids
  over 256 characters. With long agent ids that happens at 3 hand-off runs in a Discord DM, or 2 in
  a thread. Those replies were dropped as `pair-unbound`. The yielding turn now records the run ids
  of its accepted spawns and sends. A hashed settle id must equal the id the host builds from
  exactly those runs. An unhashed id is matched only on its run-list segment, no longer on any part
  of the id.
- A failed `dispatch_action` call (failure `status` in the wrapper's details) no longer binds a
  hand-off through the wrapper's text.

### Documentation

- The README is now short: what the plugin is, status and compatibility, a quick start (local
  `mempalace serve` hub or remote server, install, config, check with `/mempalace_status`), how it
  works, and links. The details moved to `docs/`: `configuration.md` (every option, default, limits,
  when changes apply), `faq.md` (how-to recipes), `privacy-and-security.md` (audience model, what's
  stored, delegated turns, known limitations) and `troubleshooting.md` (`/mempalace_status`, every
  skip reason, log lines, common problems). Doc links are absolute, so they work on npm and ClawHub.
- New: running MemPalace locally with one `mempalace serve` hub (and pointing MemPalace's own MCP
  registration at it), `authScheme`, and fixing a 401, including after upgrading.
- Fixed stale facts: the plugin is about 2,100 lines of TypeScript, not 1,200; palace error classes
  include `config`; `not-seen-live` can count for recall too, not only capture. Newly documented:
  the calibration script's `--timeout` option, `trigger:missing`, `audience-<kind>`, the plugin's
  log lines, and the `memory_recall` "unavailable" reasons.

## [2.0.0-alpha.3] - 2026-11-24

Not published. Its changes first ship in 2.0.0-alpha.4. This release adds the fixes from the pre-public delta review of 2.0.0-alpha.2 and
live-shape fixes for delegated turns.

Verified live on OpenClaw 2026.11.5 with embedded-runtime agents: auto-recall, auto-capture,
delegated-turn pairing (beta) in owner DMs with `trustSettleAudience: true`, skip diagnostics and
`/mempalace_status`. Not yet verified live: Claude CLI-backed agents (need OpenClaw 2026.11.10),
shared-conversation rules, install from npm/ClawHub.

### Security

- **A delegated reply pairs only with the hand-off that started its children.** Pending hand-offs
  were keyed by session alone. So a settle run for one hand-off could pair with another's human
  message. Example 1: an older cohort finishing after a newer hand-off archived answer A under
  question B. Example 2: under the default `dmScope: "main"`, another sender's delegated answer was
  archived as the owner's private turn. Now the yielding turn records the child session keys from
  its own accepted `sessions_spawn` results (direct calls and `openclaw.nested-tool.v1` entries,
  field `childSessionKey`). A settle run pairs only when its wake's host-stamped
  `provenance.sourceSessionKey` is one of them and its run id carries the host's `yield-<n>`
  generation (deny-only). Any other settle is skipped as `pair-unbound` and leaves the pending
  hand-off in place. Only the newest hand-off per session is kept, so an older cohort's settle never
  pairs with a newer message. A yield with no accepted `sessions_spawn` result records nothing
  (`yield-unbound`). That includes OpenClaw 2026.11.8's acknowledgment-only yield, where a later turn
  ends while an earlier turn's children are still running; without the binding, the earlier turn's
  answer would have paired with the later message.
- **Treating a settle run's `conversation` audience as owner-private is now opt-in.** New option
  `trustSettleAudience`, default `false`. The settle markers the 2.0.0-alpha.2 exception relied on
  (`announce:` run id, `subagent_settle` provenance) don't identify the host. On OpenClaw 2026.11.5,
  any Gateway client with `operator.write` can start a run with both, and in the owner's DM such a
  run gets the same conversation audience as a real settle run. Such a client could have planted
  arbitrary "Assistant:" text as the owner's private memory. Enabling the option trusts every
  `operator.write` client not to forge settle runs. With it off, delegated turns in owner DMs on
  OpenClaw 2026.11.5 are not paired (`pair-audience`). The 2.0.0-alpha.2 notes and README described
  these markers as identifying the host's settle run; they don't, and the docs now say so.
- **Steered runs are no longer archived as the owner's turn.** With collaborative steering, another
  participant's message can join a run under the first requester's audience, and the plugin
  archived the last human message as `User:`. A human run that took in more than one human message
  is now skipped as `steered`, on ordinary and delegated turns alike: a second message with no reply
  in between, or one that follows a reply that wasn't the end of an earlier run. A message steered in
  while the agent is writing its final answer continues the same run after that answer. To tell it
  apart, the plugin remembers the timestamp and a hash of the replies each session's recent runs
  ended on (up to 8 per session, 256 sessions, never text). A steered turn that yields records no
  hand-off.
- **Chained settle runs are checked before they change a pending hand-off.** A settle run that
  yielded again used to bump the hop count and append interim hashes before any audience check.
  Now it passes the same child-binding, audience and liveness checks first. On failure, the hand-off
  is dropped. A chained yield rebinds the hand-off to the children its own run spawned; with none,
  the hand-off is dropped (`yield-unbound`).
- `calibrate` neutralizes server-supplied drawer ids in its text report, so a palace can't send
  terminal escape sequences to the operator's terminal.
- Host automation results are recognized only with the host's own markers: provider `openclaw`,
  model `automation-result` and an `openclawAutomation` kind (the model check is new).

### Fixed

- **Hand-offs through `sessions_send` bind to their settle run** (live `yield-unbound`). An agent
  that hands a task to a helper session it already has (`sessions_send`, then `sessions_yield`) was
  never bound, because only `sessions_spawn` results counted, so its settle reply was never archived.
  The host's settle wake names that session as `provenance.sourceSessionKey` (the target becomes the
  run's `childSessionKey`). Now an accepted `sessions_send` result binds its agent-qualified
  `sessionKey` together with its `runId`. A settle pairs with it only when its run id lists that run:
  one helper session can take several hand-offs' tasks, so the session alone would let an older
  hand-off's answer pair with a newer message.
- **Hand-off results are read in every shape the host writes.** That covers direct `toolResult`
  rows, the `dispatch_action` wrapper (`details`/text `{ tool: { id: "openclaw:core:<name>", name,
  source: "openclaw" }, result: { content, details } }`, OpenClaw's own core tools only), the
  nested-tool entry agent_end appends (`details.result`) and its chat-history form (`[toolCall,
  toolResult]` parts). A result's payload comes from `details` when that carries the `status`,
  otherwise from its JSON text (the host keeps only `{ sessionKey }` in a nested `sessions_send`
  result's details). Failed and non-accepted results, and assistant text, never bind.
- **CLI-backed turns are no longer counted as `steered`** (live false positive). The CLI runner's
  agent_end is the stored transcript, which already holds the run's own message, plus that message
  again as a bare prompt with recall and runtime context around it. The stored copy read as a second
  human message. On CLI runs, a stored user row right before the prompt whose text the prompt
  contains is now taken as the run's input. That input carries the host's provenance and no added
  context, and the archived `User:` text comes from it. Any assistant row before the input ends the
  previous run (CLI runs take no input mid-run, and the hook's reply never matches the stored one).
  A second stored human message with no reply in between still counts as `steered`.
- **Host rows never count as human messages.** Runtime-context rows (`runtimeContext` /
  `runtimeContextCarrier`) and slash commands the command system answered (`idempotencyKey:
  "command-input:…"`) are no longer taken as a run's input, a steered message, or a message between
  a hand-off and its settle. Previously the next turn after `/mempalace_status` read as steered.
- Auto-recall's distance probe can no longer push in-range hits out of the server's top results.
  While probing, each search asks for 8 more results. A search that comes back full with fewer
  in-range hits than its normal limit is repeated without the probe margin. Auto-recall now returns
  at least what `memory_recall` returns for the same query.
- A host automation result is never taken as a run's reply or interim text.
- Search hits without a finite distance are dropped instead of being bucketed as `NaN`.
- `calibrate --agent` is normalized like OpenClaw agent ids, so `--agent Main` sees agent `main`'s
  archive rooms.
- README: the per-agent skip-reason count was out of date.

### Added

- Config option `trustSettleAudience` (default `false`; see Security).
- Skip reasons `steered`, `pair-unbound` and `yield-unbound`. Up to 40 distinct reasons are tracked
  per agent (was 32).
- Known limitations: settle runs can be imitated by `operator.write` clients on OpenClaw 2026.11.5,
  `dmScope: "main"` and multi-operator Gateways, one hand-off per session, and steering detection.

## [2.0.0-alpha.2] - 2026-11-24

Not published. Its changes first ship in 2.0.0-alpha.3.

Verified live on OpenClaw 2026.11.5 with embedded-runtime agents: auto-recall, auto-capture, delegated-turn
pairing (beta), skip diagnostics and `/mempalace_status`, agent isolation settings. Not yet verified live:
Claude CLI-backed agents (need OpenClaw 2026.11.10), shared-conversation rules, install from npm/ClawHub.

### Added

- **Delegated turns are captured** ([#17](https://github.com/ggettert/openclaw-mempalace-memory/issues/17)).
  A human turn that hands off with `sessions_yield` used to be lost: it had no reply, and the
  host's settle run that answers it has the host's wake as input. The plugin now keeps a bounded
  in-memory record per session: a hash of the human message (never the text), the session
  incarnation and the audience kind (256 sessions, 6 h). It pairs that record with the settle
  run's reply. The settle run's own host-minted audience must have been seen live and either allow
  capture with the yielding turn's kind, or be the conversation audience of the owner's own
  session incarnation (see Fixed). The pair is captured as one drawer whose header carries the
  yielding run id and `via=settle`. A newer human message, a reset, session end, expiry or a silent
  settle drops the pending record. A turn that ends paused by `sessions_yield` is always a
  hand-off, even if it wrote interim text first: the interim text is not archived as the answer
  (only its hashes are kept, to pair), and if no settle reply arrives nothing is archived. The yield
  acknowledgment is never archived. Embedded runtime only. New `paired` counter in `/mempalace_status`.
- Skip reasons: `no-exchange` is split into `no-reply`, `silent-reply`, `no-user-text` and
  `not-human`. New `yielded` and `pair-missing` / `pair-stale` / `pair-expired` /
  `pair-ambiguous` / `pair-audience` / `pair-hops`. Up to 32 distinct reasons are now tracked per agent (was 24).

- **Recall calibration script** (`scripts/calibrate.mjs`, bin `openclaw-mempalace-calibrate`),
  shipped in the package. It runs auto-recall's own search for a JSONL set of questions with the
  drawer ids or `wing/room` names each should recall (or none), sweeps `maxDistance` cut-offs and
  reports precision@k, recall@k, hit rate and noise, with a recommended cut-off. Read-only (only
  `mempalace_search`); reads `MEMPALACE_URL` / `MEMPALACE_API_KEY` from the environment; prints
  drawer text and questions only with `--show`. See "Calibrating maxDistance" in the README.
- **Distance telemetry.** `/mempalace_status` shows a `recall distance` line per agent, and
  `memory.status` counters carry `recall.distance`: fixed-bucket histograms of the best injected
  distance and the closest distance the cut-off dropped. Distances only, no content or ids. To
  observe dropped hits, auto-recall asks the server for hits up to 0.2 past `maxDistance` and
  discards them.
- Agent skill `mempalace-memory` (`skills/mempalace-memory/SKILL.md`), declared in the manifest and
  shipped in the package. It explains how the palace is organized and when to use `memory_recall`
  versus `memory_search`. It notes that auto-recall already adds a few memories, says when
  `memory_store` is worth it and how to write a good drawer, and treats recalled text as untrusted
  data. It also covers never storing secrets, memory in shared chats, and what to do when memory
  seems missing.
- Skipped recall and capture are now visible. The first time an agent skips for a given reason,
  the plugin logs one `info` line naming the agent and reason. Later skips for that reason are only
  counted. Logged pairs are capped at 256.
- Per-agent in-memory counters. Recall: injected, no hits, and skips by reason. Capture: queued,
  written, already present, dropped, failed, and skips by reason. Also the last recall and capture
  times and the last palace connect, success, and error class. All are bounded and reset on reload.
- `/mempalace_status`: a read-only, owner/operator-only command (`requireAuth` and
  `operator.read`) that prints the plugin version, palace reachability, and each agent's memory
  state and counters. It shows no content, session keys, URL or key. Gateway `memory.status`
  health details carry the same per-agent counters.

### Security

- **Host-started runs on CLI-backed agents are no longer archived as human turns.** From OpenClaw
  2026.11.10, `claude-cli` turns get a memory audience. Their `agent_end` carries no input
  provenance, on the context or on the message. Before this fix, a subagent settle or announce
  run, a `sessions_send` message or a system input (such as an exec completion) would have been
  captured as `User: <host prompt>`. The plugin now remembers each run's input provenance from
  `before_prompt_build` (a new observer that needs no tool authority) and from any host that
  reports it later. It refuses host-started provenance and `announce:` run ids (`not-human`), and
  skips a CLI run whose provenance it never saw (`provenance-unknown`). Embedded-runtime capture is
  unchanged: there, injected inputs carry message-level provenance, which still applies.
- Skip reasons: `provenance:<kind>` is now `not-human`. Messages injected by another session or
  the system now count as `not-human` instead of `no-exchange`.

- **Shared-conversation captures stay out of private chats by default.** New option
  `recallSharedInPrivate` (default `false`). Owner-private auto-recall, `memory_recall` and Gateway
  `memory.search` / `memory.get` no longer return turns captured in shared conversations: their
  rooms are left out of the isolated archive room filter, and every archive hit in a shared room or
  with a `source=shared` header is dropped client-side (`memory.get` reports "not found"). Shared
  conversations whose rule grants recall still see them. Set `true` to recall them in private chats
  again; they stay labeled, and `memory.search` / `memory.get` now label them too. A notes topic
  ending in `-shared` is no longer mistaken for a shared room, and a rule `archiveRoom` that names
  an owner room no longer marks the owner room as shared.
- **Agent isolation by default.** New option `shareArchiveAcrossAgents` (default `false`). Each
  agent's auto-recall, `memory_recall` and Gateway `memory.search` / `memory.get` now see only its
  own rooms in the archive wing: owner room, notes room and topics, and its shared-conversation
  rooms. Other agents' archived conversations are invisible, and `memory.get` reports them as not
  found. Curated wings are unaffected. The agent's owner and notes rooms are searched with a
  server-side room filter, and every archive hit is post-filtered. Set `true` to restore the old
  shared archive.
- **Shared chats can no longer write as the owner.** `memory_store` is offered only in
  owner-private turns, never in a `conversations`-enabled shared chat. It writes only to
  `<agentId>-notes` (a `room` argument becomes a topic, `<agentId>-notes-<topic>`). Turns captured
  in a shared conversation carry `source=shared` in their header and go to the rule's
  `archiveRoom` or `<owner room>-shared`, never to an owner or notes room. Recall labels them
  "from a shared conversation, not the owner".
- Captured text and `memory_store` text can't forge the capture header (`[openclaw conversation]`
  inside stored text is rewritten). Headers are trusted only on drawers in the archive wing.
- Recall blocks can't be broken out of. The tag carries a random per-turn suffix
  (`<mempalace-recall-…>`), and angle brackets, control and format characters, and line breaks in
  recalled text, wing and room names are neutralized. The same applies to Gateway `memory.search`
  excerpts and `memory.get` text.
- `agent_end` accepts the host's released audience only for the normal end of a run it saw live
  ("released by its owner"). A session reset, deleted or reassigned during the run ("no longer
  current", "currency is unavailable") is no longer archived.
- The MCP client refuses HTTP redirects, so the API key and conversation content can't be forwarded
  to another origin. Response bodies are capped at 4 MB, and per-hit sizes are bounded.
- The API key must be a single line of printable ASCII. A malformed key (including a SecretRef value
  with an inner line break) is rejected with a message that never contains it. Errors in logs,
  `/mempalace_status` and tool results carry an error class or a fixed message, never server
  response text or fetch error messages. Server detail is logged only at `logLevel: "debug"`.
- An invalid live config now fails closed. Auto-recall, auto-capture, the tools and Gateway memory
  reads stay off, and the plugin logs a rate-limited `warn` with the reason. `/mempalace_status`
  shows `config: INVALID` with the number of failed checks. Before, it silently kept using the
  registration-time config, which could undo a revocation.
- Redaction now also covers Discord and Telegram bot tokens, Stripe `sk_live_`/`rk_live_`, npm,
  GitLab, Hugging Face, Google OAuth, SendGrid and `age` keys, `…_SECRET=` / `…_ACCESS_KEY=` style
  assignments, "my password is …" sentences, and private keys with no `END` line. It applies to
  both auto-capture and `memory_store`.
- Redaction and recall-block stripping run in linear time, and input is clipped before any pattern
  runs. A 100 kB adversarial message used to block the Gateway's event loop for up to 37 s.
- `scripts/isolated-turn.sh` starts the throwaway Gateway under `env -i` with an allow list, so no
  token, key, secret or channel variable from the shell reaches it.
- Release: tests, packing and the tarball smoke test run in a job without `id-token: write`. The
  publish job only uploads that tarball, with a pinned npm (11.21.3). The smoke test uses the
  `openclaw` version the package is tested against.

### Fixed

- Delegated turns pair when a scheduled job's result lands in the session between the hand-off and the
  settle reply. Host-written automation results (`openclawAutomation`, provider `openclaw`) no longer make
  the pairing `pair-ambiguous`; any other assistant text in the gap still does.
- Delegated turns now pair on OpenClaw 2026.11.5. The host sends the settle wake from an
  internal client without owner scope. So in the owner's direct chat, the settle run gets a
  `conversation` audience rooted at that chat, not `owner-private`. The plugin skipped every live
  settle reply as `not-seen-live`. A current conversation audience is now noted live even without a
  conversation rule. A settle reply pairs with an owner-private yield, and is archived as private,
  only when three conditions hold:
  - its own audience was seen current in that same run and is released, not revoked, at agent_end;
  - that audience is rooted at the same session key and session id as the yielding turn;
  - the run is the host's settle run (`announce:` run id, `subagent_settle` provenance).

  Any other audience mismatch is still `pair-audience`. A shared conversation without a rule now
  reports `conversation-not-allowed` instead of `not-seen-live`.
- Auto-capture no longer depends on `before_prompt_build`. The plugin also notes the live memory
  audience in `llm_input`, so capture keeps working with `allowPromptInjection: false` (which only
  turns off auto-recall) and on turns where the host skips the authorized prompt build. A released
  audience that was never seen live is now reported as `not-seen-live` instead of
  `audience-stale`, and a pending-reset check failure as `audience-unavailable`.
- Auto-recall no longer recalls later chunks of the current session's own archived turns. MemPalace
  splits drawers over 800 characters, and only the first chunk carries the header; the plugin now
  also remembers the drawer ids it captured per session (bounded).
- Every skip is counted: `stopped`, `incognito` (recall and capture), `failed-turn`,
  `no-messages`, `no-agent-id` (under `agent unknown`), `no-text` and `short-query`. Only
  `autoRecall`/`autoCapture` off stay uncounted, since the status header shows them.
- A turn with no text (for example, image only, `currentUserMessage: ""`) no longer searches the
  palace with the prepared prompt and its channel metadata.
- Errors the palace returns for a request (`tool` class, such as a rejected wing name) no longer
  put auto-recall into the 60 s back-off; transport, auth and protocol failures still do.
- After the palace restarts, an MCP session 404 re-initializes and retries the call once, instead
  of failing it.
- Anthropic-shaped tool results (`role: "user"` with only `tool_result` parts) no longer hide the
  exchange from auto-capture.
- Silent replies (`NO_REPLY`, `HEARTBEAT_OK`) aren't archived as answers.
- Hits are ordered by the server's `effective_distance` (closet and hybrid boosts) when present.
  Duplicate chunks of one drawer collapse to the best-ranked one.
- Docs: the skill and README say `memory_search` / `memory_get` exist only if the setup provides
  them. "Live changes" now describes OpenClaw's hybrid reload: config edits re-register the plugin
  without a Gateway restart, and counters reset. `npm:` installs need `--force` when non-interactive.

### Changed

- **Default `maxDistance` is now `0.6`** (was `1.0`, which never cut anything). In a spot check of
  real messages against a ~10k-drawer palace, relevant hits sat at 0.10–0.58 and noise at 0.61 or
  more. The right value is palace-dependent; set `maxDistance: 1.0` to keep the old behavior.
- **Low-signal messages skip auto-recall.** Messages with fewer than 3 words (`ok`, `status?`,
  `yes please`) are no longer searched and count as `short-query`. In scripts written without
  spaces (Chinese, Japanese, Thai, Lao, Khmer, Myanmar) two characters count as one word. This
  replaces the character minimum. `memory_recall` has no minimum.
- README: new "Tuning recall" section; keep raw code-mirror wings in `excludeWings`.
- **Release supply chain.** Every GitHub Action is pinned to a full commit SHA (with a `# vX.Y.Z`
  comment), and CI fails on an unpinned `uses:`. `clawhub-publish.yml` now matches the npm job:
  dependencies, tests and packing run in a `build` job; the `publish` job that holds
  `CLAWHUB_TOKEN` has no `GITHUB_TOKEN` permissions, installs the pinned ClawHub CLI with
  `--ignore-scripts` and publishes the packed tarball's contents, so ClawHub receives the same
  files as npm instead of the whole repository. Checkouts no longer persist credentials, release
  build jobs no longer use the npm cache, and a dispatched tag must look like a version tag.
- `scripts/live-smoke.mjs` matches the current plugin (`registerCommand`, owner memory audience)
  and has a `--check` mode that needs no palace; CI runs it.
- `engines.node` matches OpenClaw's range (`>=24.16.0 <25 || >=26.1.0`), and
  `openclaw.install.minHostVersion` is `>=2026.11.5`.
- **Breaking (config):** `conversations[].match` patterns now match whole `:`-separated segments.
  `*` is exactly one segment and `**` is any number of segments. A wildcard inside a segment
  (`…:channel:123*`) is rejected because it also matched other channels whose id starts the same
  way. Use `…:channel:123:**` for a channel and its threads, or `…:channel:123` for the channel
  only.
- Integer options (`recallLimit`, `recallTimeoutMs`, `getTimeoutMs`) must be integers. The manifest
  schema now carries the same name patterns as the runtime parser, so a config the Gateway accepts
  always parses.
- `logLevel: "debug"` now has a visible effect. OpenClaw discards plugin debug logs, so the plugin
  writes its debug diagnostics at `info` with a `[debug]` prefix. The skip reasons that used to
  be debug-only are now covered by the log-once lines and counters.

## [2.0.0-alpha.1] - 2026-11-23

Not published. Its changes first ship in 2.0.0-alpha.2.

### Added

- Small memory-slot plugin modeled on OpenClaw's bundled `memory-lancedb`, talking to a remote
  MemPalace server over HTTPS MCP (streamable HTTP) with `X-Api-Key` auth and SecretRef API keys.
- Memory capability: `providerRuntime` answers Gateway `memory.search`, `memory.get` and
  `memory.status`, and `memory_recall` is declared as the recall tool for Active Memory.
- `memory_recall` (wing-scoped search) and `memory_store` (redacts secrets, then adds a drawer)
  agent tools.
- Wing-scoped, distance-bounded auto-recall in `before_prompt_build`, framed as untrusted
  reference data, with a 60 s per-agent back-off after timeouts or errors.
- Human-turn-only auto-capture in `agent_end`. Drawer content is deterministic per turn, so retries
  and duplicate deliveries return `already_exists` instead of creating duplicates. Writes go
  through a bounded per-session queue that is drained on stop.
- `getTimeoutMs` (default 15 s), separate from `recallTimeoutMs`, for slow `get_drawer` on older
  MemPalace servers. A failed get reports "memory get unavailable" (never `not_found`) and does not
  trip the recall back-off.
- `conversations` rules: opt a shared conversation (group, channel, thread or another sender's
  DM) into recall and/or capture by matching its session key with a glob. Rules can narrow the
  recall wings and choose an archive room.
- `agentRooms`: map agent ids to archive room names so agents with generated ids get readable
  rooms. Captured turns use the most specific room: a `conversations` rule's `archiveRoom`, then
  `agentRooms[agentId]`, then `archiveRoom`, then the agent id. Absent means unchanged behavior.
- Debug logs that explain why auto-recall stood down (no tool authority, tool policy, audience,
  back-off).
- Auto-recall, auto-capture and both tools require the host-minted memory audience: the agent
  owner's private turns get recall and capture; shared conversations get nothing unless a
  `conversations` rule opts them in. Auto-recall drops the current session's own archived turns.
- Capture tolerates OpenClaw releasing the turn's memory audience before `agent_end` runs: the
  plugin remembers, per run, the audience it saw while the turn was live and accepts only that same
  audience in `agent_end`. Runs never seen live are refused.
- `recallWings` / `excludeWings` match wing names case-insensitively and treat `-`, `_`, space and
  `.` as equivalent, so `source-*` also excludes the `source_*` wings MemPalace 3.12 creates. The
  default `archiveWing` is `openclaw_conversations`.
- Public release setup: MIT license, `package-lock.json`, CI with version-sync and
  package-contents checks, and release, npm (trusted publishing) and ClawHub workflows.

[Unreleased]: https://github.com/ggettert/openclaw-mempalace-memory/compare/v2.1.2...HEAD
[2.1.2]: https://github.com/ggettert/openclaw-mempalace-memory/releases/tag/v2.1.2
[2.1.1]: https://github.com/ggettert/openclaw-mempalace-memory/releases/tag/v2.1.1
[2.1.0]: https://github.com/ggettert/openclaw-mempalace-memory/releases/tag/v2.1.0
[2.0.1]: https://github.com/ggettert/openclaw-mempalace-memory/releases/tag/v2.0.1
[2.0.0]: https://github.com/ggettert/openclaw-mempalace-memory/releases/tag/v2.0.0
[2.0.0-rc.3]: https://github.com/ggettert/openclaw-mempalace-memory/releases/tag/v2.0.0-rc.3
[2.0.0-rc.2]: https://github.com/ggettert/openclaw-mempalace-memory/releases/tag/v2.0.0-rc.2
[2.0.0-rc.1]: https://github.com/ggettert/openclaw-mempalace-memory/releases/tag/v2.0.0-rc.1
[2.0.0-rc.0]: https://github.com/ggettert/openclaw-mempalace-memory/releases/tag/v2.0.0-rc.0
[2.0.0-beta.3]: https://github.com/ggettert/openclaw-mempalace-memory/releases/tag/v2.0.0-beta.3
[2.0.0-beta.2]: https://github.com/ggettert/openclaw-mempalace-memory/releases/tag/v2.0.0-beta.2
[2.0.0-beta.1]: https://github.com/ggettert/openclaw-mempalace-memory/releases/tag/v2.0.0-beta.1
[2.0.0-beta.0]: https://github.com/ggettert/openclaw-mempalace-memory/releases/tag/v2.0.0-beta.0
[2.0.0-alpha.6]: https://github.com/ggettert/openclaw-mempalace-memory/releases/tag/v2.0.0-alpha.6
[2.0.0-alpha.5]: https://github.com/ggettert/openclaw-mempalace-memory/releases/tag/v2.0.0-alpha.5
[2.0.0-alpha.4]: https://github.com/ggettert/openclaw-mempalace-memory/blob/main/CHANGELOG.md#200-alpha4---2026-11-24
[2.0.0-alpha.3]: https://github.com/ggettert/openclaw-mempalace-memory/blob/main/CHANGELOG.md#200-alpha3---2026-11-24
[2.0.0-alpha.2]: https://github.com/ggettert/openclaw-mempalace-memory/blob/main/CHANGELOG.md#200-alpha2---2026-11-24
[2.0.0-alpha.1]: https://github.com/ggettert/openclaw-mempalace-memory/blob/main/CHANGELOG.md#200-alpha1---2026-11-23
