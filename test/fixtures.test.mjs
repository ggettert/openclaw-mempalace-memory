// Replays agent_end message shapes captured from a live Gateway (OpenClaw 2026.11.5), sanitized, in
// test/fixtures/ (see its README). Two live problems: an embedded hand-off through sessions_send
// that never bound to its helper (`yield-unbound`), and a claude-cli turn counted as `steered`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, test } from "node:test";
import entry from "../dist/index.js";
import { inspectTurn, settlesRun } from "../dist/policy.js";
import { API_KEY, createApi, emit, startMockPalace } from "./helpers.mjs";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const SEND = fixture("wren-dispatch-send-handoff.json");
const SPAWN = fixture("wren-dispatch-spawn-handoff.json");
const DIRECT = fixture("direct-tool-handoff.json");
const CLI = fixture("vesper-cli-turns.json");

let palace;
before(async () => {
  palace = await startMockPalace();
});
after(async () => palace.close());
beforeEach(async () => {
  await palace.settle();
  palace.state.requests.length = 0;
  palace.state.drawers.clear();
});
const setup = (extra = {}) => {
  const api = createApi({ url: palace.url, apiKey: API_KEY, ...extra });
  entry.register(api);
  return api;
};
const status = async (api) =>
  (await api.commands.get("mempalace_status").handler({ commandBody: "/mempalace_status", channel: "discord", isAuthorizedSender: true })).text;
const writes = () => palace.toolCalls("mempalace_add_drawer");
const drain = (api) => api.services[0].stop();
const clone = (value) => structuredClone(value);
const released = () => {
  throw new Error("memory audience was released by its owner");
};

/** Embedded-runner run (buildEmbeddedAgentHookContext reports `sandboxed`), released audience at agent_end. */
async function embeddedRun(api, f, runId, messages, { provenance, audience } = {}) {
  const agentId = f.sessionKey.split(":")[1];
  const memoryAudience = audience ?? { kind: "owner-private", agentId };
  const base = { agentId, sessionKey: f.sessionKey, sessionId: "s1", runId, trigger: "user", channel: "discord", sandboxed: false, memoryAudience };
  await emit(api, "before_prompt_build", { prompt: "p", messages: [] }, { ...base, assertMemoryAudienceCurrent() {}, inputProvenance: provenance });
  await emit(api, "agent_end", { runId, messages, success: true }, { ...base, assertMemoryAudienceCurrent: released });
}
/** The settle run as 2026.11.5 runs it in the owner's DM: a conversation audience rooted at the session. */
const settleAudience = (f) => Object.freeze({ kind: "conversation", agentId: f.sessionKey.split(":")[1], sessionKey: f.sessionKey, sessionId: "s1" });

/** The hand-off and its settle, replayed; returns the drawer text when one was written. */
async function handoff(f, { trust = true, yieldMessages = f.yield.messages, settle = f.settle } = {}) {
  const api = setup(trust ? { trustSettleAudience: true } : {});
  await embeddedRun(api, f, f.yield.runId, yieldMessages);
  await embeddedRun(api, f, settle.runId, settle.messages, { provenance: settle.inputProvenance, audience: trust ? settleAudience(f) : undefined });
  await drain(api);
  return { api, text: await status(api), drawers: writes().map((w) => w.args.content) };
}

const toolResults = (messages) => messages.filter((m) => m.role === "toolResult");
const withoutNested = (messages) => messages.filter((m) => m.customType !== "openclaw.nested-tool.v1");
const withoutDetails = (messages) => messages.map((m) => (m.role === "toolResult" ? (({ details, ...rest }) => rest)(m) : m));

describe("fixture: sessions_send hand-off through dispatch_action (live yield-unbound)", () => {
  test("the yielding run binds the helper session and the run its task started", () => {
    assert.deepEqual(inspectTurn(SEND.yield.messages), {
      kind: "yielded",
      human: inspectTurn(SEND.yield.messages).human,
      children: [],
      sent: [{ key: SEND.child, run: SEND.childRun }],
      runs: [SEND.childRun],
    });
  });

  test("each host shape binds on its own: wrapper details, wrapper text, nested hook entry, nested display parts", () => {
    const sent = [{ key: SEND.child, run: SEND.childRun }];
    // The dispatch_action toolResult alone (no nested entries appended), with or without details.
    assert.deepEqual(inspectTurn(withoutNested(SEND.yield.messages)).sent, sent);
    assert.deepEqual(inspectTurn(withoutDetails(withoutNested(SEND.yield.messages))).sent, sent);
    // The nested entry alone: the wrapper result is stripped to a non-JSON text without details.
    const nestedOnly = SEND.yield.messages.map((m) => (m.toolName === "dispatch_action" ? { ...withoutDetails([m])[0], content: [{ type: "text", text: "<omitted>" }] } : m));
    assert.deepEqual(inspectTurn(nestedOnly).sent, sent);
    // The chat-history projection of the same entry: [toolCall, toolResult] content parts.
    const display = nestedOnly.map((m) => {
      if (m.customType !== "openclaw.nested-tool.v1") return m;
      const { input, result, ...rest } = m.details;
      const { details, ...custom } = m;
      return { ...custom, content: [{ type: "toolCall", id: rest.toolCallId, name: rest.toolName, arguments: input }, { ...rest, ...result, type: "toolResult", role: "toolResult" }] };
    });
    assert.deepEqual(inspectTurn(display).sent, sent);
  });

  test("replayed: the settle reply is archived with the owner's message (trusted settle audience, as deployed)", async () => {
    const { text, drawers } = await handoff(SEND);
    assert.equal(drawers.length, 1);
    assert.match(drawers[0], /^\[openclaw conversation\] agent=wren source=private .* via=settle /);
    assert.match(drawers[0], /^User: <owner message 2: approve the follow-up>$/m);
    assert.match(drawers[0], /^Assistant: <settle answer>$/m);
    assert.match(text, /capture: 1 queued, 1 paired, 1 written,.*skipped: yielded 1$/m);
    assert.doesNotMatch(text, /yield-unbound/);
  });

  test("replayed: an owner-private settle audience pairs the same way", async () => {
    const { drawers } = await handoff(SEND, { trust: false });
    assert.equal(drawers.length, 1);
  });

  test("B1: a settle for another task on the same helper session never pairs (sessions are reused, runs are not)", async () => {
    const otherRun = "00000000-0000-4000-8000-00000000a0ff";
    const settle = { ...SEND.settle, runId: SEND.settle.runId.replace(SEND.childRun, otherRun) };
    const { text, drawers } = await handoff(SEND, { settle });
    assert.equal(drawers.length, 0);
    assert.match(text, /skipped: pair-unbound 1, yielded 1$/m);
    // A settle id the host hashed past its length cap lists no runs: unbound too.
    const hashed = { ...SEND.settle, runId: `announce:requester-settle:wren:${"x".repeat(120)}:${"f".repeat(64)}:yield-1` };
    assert.match((await handoff(SEND, { settle: hashed })).text, /skipped: pair-unbound 1, yielded 1$/m);
    const batch = { sessionKey: SEND.sessionKey, runs: [SEND.childRun] };
    assert.equal(settlesRun(SEND.settle.runId, SEND.childRun, batch), true);
    assert.equal(settlesRun(SEND.settle.runId, SEND.childRun.slice(0, 20), batch), false, "whole run ids only");
  });

  test("B1: an older hand-off's settle to the same helper never answers the newer message", async () => {
    const api = setup({ trustSettleAudience: true });
    await embeddedRun(api, SEND, SEND.yield.runId, SEND.yield.messages);
    // A newer message hands off to the same helper session again: a new run there.
    const newerRun = "00000000-0000-4000-8000-00000000a002";
    const newer = clone(withoutNested(SEND.yield.messages).slice(2)).map((m) => {
      const text = JSON.stringify(m).replaceAll(SEND.childRun, newerRun).replace("<owner message 2: approve the follow-up>", "<owner message 3: another follow-up>");
      return JSON.parse(text);
    });
    const both = [...withoutNested(SEND.yield.messages), ...newer];
    await embeddedRun(api, SEND, "00000000-0000-4000-8000-00000000f002", both);
    // The older task's settle arrives first: same helper session, older run.
    const olderSettle = SEND.settle.messages.slice(withoutNested(SEND.yield.messages).length);
    await embeddedRun(api, SEND, SEND.settle.runId, [...both, ...olderSettle], { provenance: SEND.settle.inputProvenance, audience: settleAudience(SEND) });
    await drain(api);
    assert.equal(writes().length, 0, "the older answer must not be archived under the newer question");
    assert.match(await status(api), /skipped: pair-unbound 1, yielded 2$/m);
  });

  test("strict: only accepted results of OpenClaw's own tools bind; assistant text never does", () => {
    const sendResult = toolResults(SEND.yield.messages).find((m) => m.details?.tool?.name === "sessions_send");
    const variant = (change) => {
      const messages = clone(withoutNested(SEND.yield.messages));
      const i = messages.findIndex((m) => m.toolCallId === sendResult.toolCallId);
      messages[i] = change(clone(messages[i]));
      return inspectTurn(messages);
    };
    const unbound = (shape) => assert.ok(shape.kind === "yielded" && !shape.sent && shape.children.length === 0, JSON.stringify(shape));
    // Rebuilds the wrapper (details and text) around a changed sessions_send payload.
    const rewrap = (change) => (m) => {
      const payload = change(JSON.parse(m.details.result.content[0].text));
      const content = [{ type: "text", text: JSON.stringify(payload, null, 2) }];
      return {
        ...m,
        details: { ...m.details, result: { content, details: { sessionKey: payload.sessionKey } } },
        content: [{ type: "text", text: JSON.stringify({ tool: m.details.tool, result: { content } }) }],
      };
    };
    assert.deepEqual(variant(rewrap((p) => p)).sent, [{ key: SEND.child, run: SEND.childRun }], "rewrap keeps the shape");
    // A plugin or MCP tool that calls itself sessions_send.
    unbound(variant((m) => ({ ...m, details: { ...m.details, tool: { ...m.details.tool, id: "mcp:other:sessions_send" } }, content: [{ type: "text", text: "x" }] })));
    unbound(variant((m) => ({ ...m, details: { ...m.details, tool: { ...m.details.tool, source: "mcp" } }, content: [{ type: "text", text: "x" }] })));
    // A failed call (wrapper failure kind, isError) or a send that wasn't accepted.
    unbound(variant((m) => ({ ...m, details: { ...m.details, status: "failed" }, content: [{ type: "text", text: "x" }] })));
    unbound(variant((m) => ({ ...m, isError: true })));
    unbound(variant(rewrap((p) => ({ ...p, status: "error" }))));
    unbound(variant(rewrap((p) => ({ ...p, status: "ok", reply: "<reply>" }))));
    unbound(variant(rewrap(({ runId, ...p }) => p)));
    // A send to the requester's own `main` alias names no agent-qualified session to match.
    unbound(variant(rewrap((p) => ({ ...p, sessionKey: "main" }))));
    // The same JSON written by the model as text is not a tool result.
    const asText = clone(withoutNested(SEND.yield.messages)).map((m) =>
      m.toolCallId === sendResult.toolCallId ? { role: "assistant", content: m.content, stopReason: "toolUse", timestamp: m.timestamp } : m,
    );
    unbound(inspectTurn(asText));
  });
});

describe("fixture: sessions_spawn hand-off through dispatch_action", () => {
  test("binds the spawned child from the nested entry or the wrapper, with or without details", () => {
    for (const messages of [SPAWN.yield.messages, withoutNested(SPAWN.yield.messages), withoutDetails(withoutNested(SPAWN.yield.messages))]) {
      const shape = inspectTurn(messages);
      assert.equal(shape.kind, "yielded");
      assert.deepEqual(shape.children, [SPAWN.child]);
      assert.equal(shape.sent, undefined);
    }
  });

  test("replayed: pairs", async () => {
    const { drawers } = await handoff(SPAWN);
    assert.equal(drawers.length, 1);
    assert.match(drawers[0], /^User: <owner message 2: resolve the conflict>$/m);
    assert.match(drawers[0], /^Assistant: <settle answer>$/m);
  });
});

describe("fixture: direct sessions_spawn / sessions_send hand-offs", () => {
  for (const tool of ["sessions_spawn", "sessions_send"]) {
    test(`${tool} called directly binds and pairs`, async () => {
      const run = DIRECT.runs[tool];
      const shape = inspectTurn(run.messages);
      if (tool === "sessions_spawn") assert.deepEqual(shape.children, [run.child]);
      else assert.deepEqual(shape.sent, [{ key: run.child, run: run.childRun }]);
      const wake = { role: "user", content: "<settle wake>", timestamp: 1795500600000, provenance: { kind: "inter_session", sourceSessionKey: run.child, sourceChannel: "internal", sourceTool: "subagent_settle" } };
      const f = { sessionKey: DIRECT.sessionKey };
      const settle = {
        runId: `announce:requester-settle:main:${DIRECT.sessionKey}:${run.childRun}:yield-1`,
        inputProvenance: wake.provenance,
        messages: [...run.messages, wake, { role: "assistant", content: [{ type: "text", text: "<settle answer>" }], stopReason: "stop", timestamp: 1795500601000 }],
      };
      const { drawers } = await handoff({ ...f, yield: { runId: run.runId, messages: run.messages }, settle });
      assert.equal(drawers.length, 1);
    });
  }
});

/** claude-cli run on 2026.11.10: no `sandboxed`, no inputProvenance at agent_end, audience present. */
async function cliRun(api, runId, messages, { provenance, audience = { kind: "owner-private", agentId: "vesper" } } = {}) {
  const base = { agentId: "vesper", sessionKey: CLI.sessionKey, sessionId: "s1", runId, workspaceDir: "/w", trigger: "user", channel: "discord", ...(audience ? { memoryAudience: audience } : {}) };
  await emit(api, "before_prompt_build", { prompt: "p", messages: [] }, { ...base, assertMemoryAudienceCurrent() {}, modelId: "m", inputProvenance: provenance });
  await emit(api, "agent_end", { messages, success: true }, { ...base, assertMemoryAudienceCurrent: released });
}

describe("fixture: claude-cli turns (live steered false positive)", () => {
  const { steeredRun, afterCommand, execRun } = CLI;

  test("the stored copy of the run's own message was the extra input; on the CLI runner it is the input", () => {
    // What the live Gateway did: the stored copy (rawSeq 397) read as a second human message.
    assert.deepEqual(inspectTurn(steeredRun.messages), { kind: "skip", reason: "steered" });
    const shape = inspectTurn(steeredRun.messages, { cli: true });
    assert.equal(shape.kind, "reply");
    // The stored copy is clean: no recall block, no runtime context, the stored timestamp.
    assert.deepEqual(shape.exchange, { user: "<owner message 3>", assistant: "<assistant reply 4>", timestamp: new Date(steeredRun.messages[6].timestamp).toISOString() });
  });

  test("replayed on 2026.11.5 (no CLI audience): skipped for the audience, never steered", async () => {
    const api = setup();
    await cliRun(api, steeredRun.runId, steeredRun.messages, { audience: null });
    await drain(api);
    const text = await status(api);
    assert.match(text, /skipped: audience-missing 1$/m);
    assert.doesNotMatch(text, /steered/);
  });

  test("replayed with a CLI audience (2026.11.10): both live turns are archived from the stored copies", async () => {
    const api = setup();
    await cliRun(api, steeredRun.runId, steeredRun.messages);
    // The next turn follows a /mempalace_status command: its command-input row isn't a human message.
    await cliRun(api, afterCommand.runId, afterCommand.messages);
    await drain(api);
    assert.equal(writes().length, 2);
    const [first, second] = writes().map((w) => w.args.content);
    assert.match(first, /^User: <owner message 3>$/m);
    assert.match(second, /^User: <owner message 4>$/m);
    for (const content of [first, second]) assert.ok(!content.includes("runtime context") && !content.includes("mempalace-recall"));
    assert.doesNotMatch(await status(api), /steered/);
  });

  test("a host-started exec-completion run is not-human, never steered", async () => {
    assert.deepEqual(inspectTurn(execRun.messages, { cli: true }), { kind: "skip", reason: "not-human" });
    const api = setup();
    await cliRun(api, execRun.runId, execRun.messages, { provenance: execRun.inputProvenance });
    assert.match(await status(api), /skipped: not-human 1$/m);
  });

  test("a real second human message still counts on the CLI runner", () => {
    const other = { ...steeredRun.messages[4], content: "<another participant's message>", idempotencyKey: "channel-user:v1:other" };
    // Stored before this run's own copy with no reply in between (collected into one run, or unanswered).
    const messages = [...steeredRun.messages.slice(0, 6), other, ...steeredRun.messages.slice(6)];
    assert.deepEqual(inspectTurn(messages, { cli: true }), { kind: "skip", reason: "steered" });
    // A prompt that doesn't contain the stored row's text is not its copy: the stored row stays a second input.
    const foreign = clone(steeredRun.messages);
    foreign[7].content = "<a different prompt>";
    assert.deepEqual(inspectTurn(foreign, { cli: true }), { kind: "skip", reason: "steered" });
    // The copy rule is CLI-only: two stored-looking rows on the embedded runner stay steered.
    assert.deepEqual(inspectTurn(steeredRun.messages), { kind: "skip", reason: "steered" });
  });

  test("host rows never count as human inputs on the embedded runner either", () => {
    // The CLI fixture's command rows, read as an embedded transcript (stored copy is the last input).
    const embedded = [...afterCommand.messages.slice(0, -2), { role: "assistant", content: [{ type: "text", text: "<reply>" }], stopReason: "stop", timestamp: 1 }];
    assert.equal(inspectTurn(embedded).kind, "reply");
    const reply = { role: "assistant", content: [{ type: "text", text: "<reply>" }], stopReason: "stop", timestamp: 2 };
    const human = { role: "user", content: "<owner message>", timestamp: 3 };
    for (const carrier of [{ runtimeContextCarrier: true }, { runtimeContext: { retained: true } }]) {
      const row = { role: "user", content: "OpenClaw runtime context:\n<context>\nEnd OpenClaw runtime context.", timestamp: 2, ...carrier };
      assert.equal(inspectTurn([human, reply, row, human, reply]).kind, "reply", "before the input");
      assert.deepEqual(inspectTurn([human, row, reply]).exchange?.user, "<owner message>", "after the input");
    }
  });
});
