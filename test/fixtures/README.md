# Host-shape fixtures

agent_end message arrays as OpenClaw 2026.11.5 hands them to plugins. `test/fixtures.test.mjs`
replays them through the plugin. They were rebuilt from a live Gateway's `sessions_history` (with
tools) and the host source for the parts that view hides. Every text is a placeholder and every id,
key and timestamp is synthetic. Roles, field names, `toolName` / `customType`, provenance, nesting
and key formats are kept as the host writes them.

`scripts`-free on purpose: edit the JSON directly. Keep placeholders in `<angle brackets>`, and never
paste real message text, session keys, sender ids or tokens.

| File | Runtime | Observed | What it pins |
| --- | --- | --- | --- |
| `wren-dispatch-send-handoff.json` | embedded (OpenAI model) | 2026-11-24 16:41 UTC, the live `yield-unbound` | `sessions_send` to an existing helper session through `dispatch_action`, then a direct `sessions_yield`; the settle run. |
| `wren-dispatch-spawn-handoff.json` | embedded | 2026-11-23 21:42 UTC | `sessions_spawn` through `dispatch_action`, then a direct `sessions_yield`; the settle run. |
| `direct-tool-handoff.json` | embedded | not observed here | `sessions_spawn` / `sessions_send` called directly (host `jsonResult`: payload as JSON text and as `details`). |
| `vesper-cli-turns.json` | claude-cli | 2026-11-24 16:10-17:55 UTC, the live `steered 1` | the stored transcript plus the CLI hook prompt and reply; a turn after a slash command; an exec-completion continuation. |

## How the host builds these arrays

- **Embedded runner**: the session's messages, then this attempt's `openclaw.nested-tool.v1` entries
  appended at the end (`projectNestedToolActivityForHooks`): `content` is a small JSON summary and
  `details` holds `{ toolName, input, result: { content, details? }, isError, ... }`. Chat history
  shows the same entry as `[toolCall, toolResult]` content parts instead.
- **`dispatch_action`**: its `toolResult` text is `{"tool":{"id":"openclaw:core:<name>","name","source":"openclaw"},"result":{"content":[...]}}`
  and its `details` the same wrapper with the inner result's `details`.
- **Results seen live**: the nested `sessions_send` result keeps only `{ sessionKey }` as `details`
  (the payload is in the JSON text); the nested `sessions_spawn` result has no `details`.
- **Settle wake**: a user row with `provenance: { kind: "inter_session", sourceSessionKey,
  sourceChannel: "internal", sourceTool: "subagent_settle" }`. `sourceSessionKey` is the sorted-first
  `childSessionKey` of the batch's run records: the spawned child, or the session a `sessions_send`
  queued a task in. The settle run id is `announce:requester-settle:<agent>:<session>:<sorted child
  run ids>:yield-<n>` (hashed past 256 characters).
- **claude-cli runner**: the stored transcript tail, read after reply admission already stored this
  run's message, then `{ role: "user", content: <prompt with recall and runtime context>, timestamp }`
  and the hook's own assistant message. The stored rows carry `idempotencyKey` and `__openclaw`. Host
  inputs carry their `provenance`. The hook prompt carries none of these.
- **Reconstructed, not seen**: `details` on direct `toolResult` rows (the history view drops them)
  and the hidden exec-completion row (rawSeq 393), whose shape comes from `buildPersistedUserTurnMessage`
  and the exec-completion prompt.
