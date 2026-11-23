# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Prereleases (`X.Y.Z-alpha.N`, `-beta.N`, `-rc.N`) are published under a matching npm and
ClawHub dist-tag (`alpha`, `beta`, `rc`) and never as `latest`.

## [Unreleased]

### Added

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

### Changed

- `logLevel: "debug"` now has a visible effect. OpenClaw discards plugin debug logs, so the plugin
  writes its debug diagnostics at `info` with a `[debug]` prefix. The skip reasons that used to
  be debug-only are now covered by the log-once lines and counters.

## [2.0.0-alpha.1] - 2026-11-23

First public release, published as `@ggettert/openclaw-mempalace-memory`.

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

[Unreleased]: https://github.com/ggettert/openclaw-mempalace-memory/compare/v2.0.0-alpha.1...HEAD
[2.0.0-alpha.1]: https://github.com/ggettert/openclaw-mempalace-memory/releases/tag/v2.0.0-alpha.1
