// Run provenance: auto-capture keeps to human turns on runtimes whose agent_end carries no
// provenance (claude-cli on OpenClaw >= 2026.11.10). Shapes follow the host:
// - before_prompt_build ctx carries `inputProvenance` (embedded attempt-system-prompt-prepare,
//   CLI prepare-hook-context `promptBuildHookContext`), undefined for a channel message.
// - CLI agent_end / llm_input ctx (buildAgentHookContext): no `sandboxed`, no `inputProvenance`;
//   the current-turn user message is buildCliHookUserMessage(prompt): { role, content: string, timestamp }.
// - Embedded agent_end ctx (buildEmbeddedAgentHookContext): `sandboxed` boolean, no `inputProvenance`;
//   host-started inputs are stamped with message-level `provenance`.
// - Host-started run ids: `announce:requester-settle:…`, `announce:sessions-send:<run>:completion`.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import entry from "../dist/index.js";
import { classifyTurn, inspectTurn, runOrigin } from "../dist/policy.js";
import { API_KEY, createApi, emit, humanCtx, startMockPalace, turn } from "./helpers.mjs";

let palace;
const setup = (extra = {}) => {
  const api = createApi({ url: palace.url, apiKey: API_KEY, ...extra });
  entry.register(api);
  return api;
};
const status = async (api) =>
  (await api.commands.get("mempalace_status").handler({ commandBody: "/mempalace_status", channel: "discord", isAuthorizedSender: true })).text;
const writes = () => palace.toolCalls("mempalace_add_drawer");

const released = () => {
  throw new Error("memory audience was released by its owner");
};
// claude-cli agent_end on 2026.11.10-beta.2: audience with its guard, no sandboxed, no inputProvenance.
const cliCtx = (runId, extra = {}) => ({
  runId,
  agentId: "main",
  sessionKey: humanCtx.sessionKey,
  sessionId: "s1",
  workspaceDir: "/w",
  trigger: "user",
  channel: "discord",
  memoryAudience: humanCtx.memoryAudience,
  assertMemoryAudienceCurrent: released,
  ...extra,
});
const cliMessages = (prompt, reply) => [
  { role: "user", content: prompt, timestamp: 1763683200000 },
  { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop", timestamp: 1763683201000 },
];
/** CLI turn: plain prompt build (no tool authority), then agent_end after the audience is released. */
async function cliTurn(api, runId, { provenance, promptBuild = true, ctx = {} } = {}) {
  const live = { ...cliCtx(runId, ctx), assertMemoryAudienceCurrent() {} };
  if (promptBuild) {
    await emit(api, "before_prompt_build", { prompt: "p", messages: [] }, { ...live, modelId: "m", inputProvenance: provenance });
  } else {
    await emit(api, "llm_input", { runId, sessionId: "s1", provider: "claude-cli", model: "m", prompt: "p", historyMessages: [], imagesCount: 0 }, live);
  }
  await emit(api, "agent_end", { messages: cliMessages("What did we decide about the deploy window?", "We chose Tuesdays."), success: true }, cliCtx(runId, ctx));
}

before(async () => {
  palace = await startMockPalace();
});
after(async () => palace.close());
beforeEach(async () => {
  await palace.settle();
  palace.state.requests.length = 0;
  palace.state.drawers.clear();
});

describe("run provenance (policy)", () => {
  test("runOrigin: announce prefix and host provenance deny; a seen prompt build or host value is known", () => {
    const settle = { kind: "inter_session", sourceTool: "subagent_settle" };
    assert.equal(runOrigin("announce:requester-settle:main:k:c1:yield-1", undefined, { provenance: undefined }), "host");
    assert.equal(runOrigin("r", undefined, { provenance: settle }), "host");
    assert.equal(runOrigin("r", settle, undefined), "host");
    assert.equal(runOrigin("r", { kind: "external_user" }, { provenance: { kind: "internal_system", sourceTool: "exec" } }), "host");
    assert.equal(runOrigin("r", undefined, { provenance: { kind: "unknown" } }), "host");
    assert.equal(runOrigin("r", undefined, {}), "human");
    assert.equal(runOrigin("r", { kind: "external_user" }, undefined), "human");
    assert.equal(runOrigin("r", undefined, undefined), "unknown");
  });

  test("message-level host provenance is not-human, distinct from a missing reply", () => {
    const settleInput = { role: "user", content: "[Inter-session message] child finished", provenance: { kind: "inter_session", sourceTool: "subagent_settle" } };
    const announce = { ...settleInput, provenance: { kind: "inter_session", sourceTool: "subagent_announce" } };
    assert.deepEqual(inspectTurn([announce, { role: "assistant", content: [{ type: "text", text: "Done." }] }]), { kind: "skip", reason: "not-human" });
    assert.deepEqual(inspectTurn([{ role: "user", content: "hi" }]), { kind: "skip", reason: "no-reply" });
    assert.deepEqual(classifyTurn({ ...humanCtx, inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" } }), { human: false, reason: "not-human" });
  });
});

describe("run provenance (claude-cli agent_end, no provenance on the message)", () => {
  test("a human turn whose prompt build reported no provenance is captured", async () => {
    const api = setup();
    await cliTurn(api, "11111111-1111-4111-8111-111111111111");
    await api.services[0].stop();
    assert.equal(writes().length, 1);
    assert.match(writes()[0].args.content, /^User: What did we decide/m);
  });

  for (const [name, provenance] of [
    ["settle wake", { kind: "inter_session", sourceTool: "subagent_settle", sourceSessionKey: "agent:main:subagent:c1", sourceChannel: "internal" }],
    ["subagent announce", { kind: "inter_session", sourceTool: "subagent_announce", sourceSessionKey: "agent:main:subagent:c1", sourceChannel: "internal" }],
    ["sessions_send", { kind: "inter_session", sourceTool: "sessions_send", sourceSessionKey: "agent:other:discord:direct:9" }],
    ["exec completion", { kind: "internal_system", sourceTool: "exec" }],
    ["restart notice", { kind: "internal_system", sourceTool: "restart" }],
  ]) {
    test(`${name} input is not archived as a human turn`, async () => {
      const api = setup();
      await cliTurn(api, "22222222-2222-4222-8222-222222222222", { provenance });
      await api.services[0].stop();
      assert.equal(writes().length, 0);
      assert.match(await status(api), /skipped: not-human 1$/m);
    });
  }

  test("announce: run ids are refused even when no provenance was seen", async () => {
    const api = setup();
    await cliTurn(api, "announce:requester-settle:main:agent:main:discord:direct:123:c1:yield-1");
    await cliTurn(api, "announce:sessions-send:33333333-3333-4333-8333-333333333333:completion");
    await api.services[0].stop();
    assert.equal(writes().length, 0);
    assert.match(await status(api), /skipped: not-human 2$/m);
  });

  test("fails closed when no prompt build was seen for the run (allowPromptInjection: false, skipped preparation)", async () => {
    const api = setup();
    await cliTurn(api, "44444444-4444-4444-8444-444444444444", { promptBuild: false });
    await api.services[0].stop();
    assert.equal(writes().length, 0);
    const text = await status(api);
    assert.match(text, /skipped: provenance-unknown 1$/m);
    assert.ok(!text.includes(humanCtx.sessionKey));
  });

  // stampsMessageProvenance (src/index.ts) uses `sandboxed` as a runtime fingerprint: the embedded
  // agent_end ctx always sets it and stamps host-started inputs on the message; the CLI one sets
  // neither on 2026.11.5 and the 2026.11.10 CLI source. If a CLI runner ever adds `sandboxed`, its
  // unstamped host wakes would read as human; this test pins the assumption so that change is seen.
  test("the sandboxed fingerprint alone decides whether an unseen run's messages can be trusted", async () => {
    const api = setup();
    await cliTurn(api, "77777777-7777-4777-8777-777777777777", { promptBuild: false });
    await cliTurn(api, "88888888-8888-4888-8888-888888888888", { promptBuild: false, ctx: { sandboxed: false } });
    await api.services[0].stop();
    assert.equal(writes().length, 1, "only the run that reports sandboxed is classified from its messages");
    assert.match(await status(api), /skipped: provenance-unknown 1$/m);
    assert.equal("sandboxed" in cliCtx("r"), false, "the CLI agent_end shape this suite models has no sandboxed");
  });

  test("a provenance seen for another session's run is ignored", async () => {
    const api = setup();
    const runId = "55555555-5555-4555-8555-555555555555";
    await emit(api, "before_prompt_build", { prompt: "p", messages: [] }, { ...cliCtx(runId), sessionKey: "agent:main:discord:direct:999", inputProvenance: undefined });
    await emit(api, "agent_end", { messages: cliMessages("hello there friend", "Hi."), success: true }, cliCtx(runId));
    await api.services[0].stop();
    assert.equal(writes().length, 0);
    assert.match(await status(api), /provenance-unknown 1/);
  });

  test("a later external report never overrides a host-started provenance for the same run", async () => {
    const api = setup();
    const runId = "66666666-6666-4666-8666-666666666666";
    const live = { ...cliCtx(runId), assertMemoryAudienceCurrent() {} };
    await emit(api, "before_prompt_build", { prompt: "p", messages: [] }, { ...live, inputProvenance: { kind: "inter_session", sourceTool: "subagent_settle" } });
    await emit(api, "llm_input", { runId, prompt: "p", historyMessages: [] }, { ...live, inputProvenance: { kind: "external_user" } });
    await emit(api, "agent_end", { messages: cliMessages("What did we decide about the deploy window?", "Tuesdays."), success: true }, cliCtx(runId));
    await api.services[0].stop();
    assert.equal(writes().length, 0);
  });

  test("a host that reports inputProvenance on llm_input or agent_end is honoured", async () => {
    const api = setup();
    const a = "77777777-7777-4777-8777-777777777777";
    const live = { ...cliCtx(a), assertMemoryAudienceCurrent() {} };
    await emit(api, "llm_input", { runId: a, prompt: "p", historyMessages: [] }, { ...live, inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" } });
    await emit(api, "agent_end", { messages: cliMessages("What did we decide about the deploy window?", "Tuesdays."), success: true }, cliCtx(a));
    const b = "88888888-8888-4888-8888-888888888888";
    await emit(api, "llm_input", { runId: b, prompt: "p", historyMessages: [] }, { ...cliCtx(b), assertMemoryAudienceCurrent() {} });
    await emit(api, "agent_end", { messages: cliMessages("What did we decide about the deploy window?", "Tuesdays."), success: true }, cliCtx(b, { inputProvenance: { kind: "external_user" } }));
    await api.services[0].stop();
    assert.equal(writes().length, 1);
  });

  test("remembered run inputs are bounded and dropped at agent_end", async () => {
    const api = setup();
    const first = "run-0";
    for (let i = 0; i <= 256; i++) {
      await emit(api, "before_prompt_build", { prompt: "p", messages: [] }, { ...cliCtx(`run-${i}`), assertMemoryAudienceCurrent() {}, inputProvenance: undefined });
    }
    await emit(api, "agent_end", { messages: cliMessages("What did we decide about the deploy window?", "Tuesdays."), success: true }, cliCtx(first));
    const last = "run-256";
    await emit(api, "agent_end", { messages: cliMessages("What did we decide about the deploy window?", "Tuesdays."), success: true }, cliCtx(last));
    await emit(api, "agent_end", { messages: cliMessages("What did we decide about the deploy window?", "Tuesdays."), success: true }, cliCtx(last));
    await api.services[0].stop();
    assert.equal(writes().length, 1, "only the newest run is still known, and only once");
    assert.match(await status(api), /provenance-unknown 2/);
  });
});

describe("run provenance (embedded agent_end)", () => {
  test("without a seen prompt build, message-level provenance still classifies (allowPromptInjection: false)", async () => {
    const api = setup();
    await emit(api, "agent_end", { runId: "run-1", messages: turn(), success: true }, humanCtx);
    const settle = [
      ...turn(),
      { role: "user", content: "[Inter-session message] done", provenance: { kind: "inter_session", sourceTool: "subagent_settle" } },
      { role: "assistant", content: [{ type: "text", text: "Here is the result." }], stopReason: "stop" },
    ];
    await emit(api, "agent_end", { runId: "announce:requester-settle:main:x:c1:yield-1", messages: settle, success: true }, { ...humanCtx, runId: "announce:requester-settle:main:x:c1:yield-1" });
    await emit(api, "agent_end", { runId: "run-2", messages: settle, success: true }, { ...humanCtx, runId: "run-2" });
    await api.services[0].stop();
    assert.equal(writes().length, 1);
    // The announce: run is a settle run with nothing to pair; a settle input under a plain run id is refused.
    assert.match(await status(api), /skipped: not-human 1, pair-missing 1$/m);
  });

  test("the prompt build's settle provenance is enough even if the transcript lost the stamp", async () => {
    const api = setup();
    const runId = "run-9";
    await emit(api, "before_prompt_build", { prompt: "p", messages: [] }, { ...humanCtx, runId, inputProvenance: { kind: "inter_session", sourceTool: "subagent_settle" } });
    await emit(api, "agent_end", { runId, messages: turn(), success: true }, { ...humanCtx, runId });
    await api.services[0].stop();
    assert.equal(writes().length, 0);
  });
});
