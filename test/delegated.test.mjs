// Delegated turns (#17): a human turn that yields with sessions_yield, answered later by the host's
// settle run. Message shapes follow OpenClaw 2026.11.5's embedded runner (agent_end snapshot of
// the whole session): assistant `toolCall` parts with stopReason "toolUse"; `role: "toolResult"`
// entries with `toolName` and jsonResult `details`; the hidden settle wake as a user-role message
// with `provenance: { kind: "inter_session", sourceTool: "subagent_settle" }`; nested-tool activity
// appended for hooks as `role: "custom"`, `customType: "openclaw.nested-tool.v1"`; settle run ids
// `announce:requester-settle:<agent>:<requester session>:<child runs>:yield-<n>`.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, mock, test } from "node:test";
import entry from "../dist/index.js";
import { inspectTurn, pairedHuman, textHash, userHash } from "../dist/policy.js";
import { API_KEY, createApi, emit, humanCtx, startMockPalace } from "./helpers.mjs";

let palace;
const setup = (extra = {}) => {
  const api = createApi({ url: palace.url, apiKey: API_KEY, ...extra });
  entry.register(api);
  return api;
};
const status = async (api) =>
  (await api.commands.get("mempalace_status").handler({ commandBody: "/mempalace_status", channel: "discord", isAuthorizedSender: true })).text;
const writes = () => palace.toolCalls("mempalace_add_drawer");
const drain = (api) => api.services[0].stop();

const SESSION = humanCtx.sessionKey;
const YIELD_RUN = "900bc6ff-1a2b-4c3d-8e4f-5a6b7c8d9e0f";
const CHILD_RUN = "d589008e-0f1e-4d2c-8b3a-49586a7b8c9d";
const settleRunId = (session = SESSION, gen = 1) => `announce:requester-settle:main:${session}:${CHILD_RUN}:yield-${gen}`;
const HUMAN = "Can you dig through the deploy logs and tell me why Tuesday's release failed?";
const ACK = "On it, I'll report back when the log search finishes.";
const ANSWER = "Tuesday's release failed because the migration step timed out after 300s.";
const T0 = 1763683200000;

const human = (text = HUMAN, ts = T0) => ({ role: "user", content: [{ type: "text", text }], timestamp: ts });
const toolCall = (name, args = {}) => ({
  role: "assistant",
  stopReason: "toolUse",
  content: [{ type: "toolCall", id: `call_${name}`, name, arguments: args }],
  timestamp: T0 + 1000,
});
const result = (name, payload) => ({
  role: "toolResult",
  toolCallId: `call_${name}`,
  toolName: name,
  content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  details: payload,
  isError: false,
  timestamp: T0 + 2000,
});
const nested = (toolName, payload) => ({
  role: "custom",
  customType: "openclaw.nested-tool.v1",
  display: true,
  excludeFromContext: true,
  content: JSON.stringify({ scopeId: "scope-1", toolCallId: "nested-1", toolName, isError: false }),
  details: {
    runId: YIELD_RUN,
    scopeId: "scope-1",
    afterEntryId: null,
    startOrder: 0,
    toolCallId: "nested-1",
    toolName,
    input: { acknowledgment: ACK },
    result: { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], details: payload },
    isError: false,
    startedAt: T0 + 1500,
    timestamp: T0 + 1500,
  },
  timestamp: T0 + 1500,
});
const yielded = (status = "yielded") => [
  toolCall("sessions_spawn", { task: "search the deploy logs" }),
  result("sessions_spawn", { status: "accepted", childSessionKey: "agent:codex:subagent:c1", runId: CHILD_RUN }),
  toolCall("sessions_yield", { acknowledgment: ACK }),
  result("sessions_yield", status === "yielded" ? { status, acknowledgment: ACK } : { status, message: "did not pause" }),
];
const settleInput = (sourceTool = "subagent_settle") => ({
  role: "user",
  content: "[Inter-session message] Subagent task finished. Findings: migration timeout.",
  display: false,
  provenance: { kind: "inter_session", sourceTool, sourceSessionKey: "agent:codex:subagent:c1", sourceChannel: "internal" },
  timestamp: T0 + 60_000,
});
const reply = (text = ANSWER) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }], timestamp: T0 + 61_000 });

const yieldTurn = (text = HUMAN, ts = T0) => [human(text, ts), ...yielded()];
// Interim text the agent writes before it yields: alongside the spawn call, then on its own.
const INTERIM = "Good question, let me get a helper to search the deploy logs.";
const INTERIM_2 = "Search started; I'll pause until it reports.";
const interimYielded = (status = "yielded") => {
  const [spawn, spawned, yieldCall, yieldResult] = yielded(status);
  return [
    { ...spawn, content: [{ type: "text", text: INTERIM }, ...spawn.content] },
    spawned,
    { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: INTERIM_2 }], timestamp: T0 + 2500 },
    yieldCall,
    yieldResult,
  ];
};
const interimTurn = (status) => [human(), ...interimYielded(status)];
const settleTurn = (before = yieldTurn(), text = ANSWER) => [
  ...before,
  settleInput(),
  toolCall("exec", { command: "grep timeout deploy.log" }),
  result("exec", { status: "ok" }),
  reply(text),
];

const releasedGuard = () => {
  throw new Error("memory audience was released by its owner");
};
/**
 * One embedded run: the plain prompt build sees the audience live and reports the run's provenance,
 * then agent_end runs after the host released the audience (the normal end of a run).
 */
async function run(api, runId, messages, { ctx = {}, provenance, guard = releasedGuard, promptBuild = true } = {}) {
  const base = { ...humanCtx, runId, ...ctx };
  if (promptBuild) await emit(api, "before_prompt_build", { prompt: "p", messages: [] }, { ...base, assertMemoryAudienceCurrent() {}, inputProvenance: provenance });
  await emit(api, "agent_end", { runId, messages, success: true }, { ...base, assertMemoryAudienceCurrent: guard });
}
const SETTLE = { kind: "inter_session", sourceTool: "subagent_settle", sourceSessionKey: "agent:codex:subagent:c1", sourceChannel: "internal" };
const yieldRun = (api, opts = {}) => run(api, YIELD_RUN, opts.messages ?? yieldTurn(), opts);
const settleRun = (api, opts = {}) => run(api, opts.runId ?? settleRunId(), opts.messages ?? settleTurn(), { provenance: SETTLE, ...opts });

before(async () => {
  palace = await startMockPalace();
});
after(async () => palace.close());
beforeEach(() => {
  palace.state.requests.length = 0;
  palace.state.drawers.clear();
});

describe("delegated turns: shapes", () => {
  test("inspectTurn tells a yielded human turn, a settle reply, a chained settle and a plain reply apart", () => {
    assert.deepEqual(inspectTurn(yieldTurn()), { kind: "yielded", human: { hash: userHash(HUMAN), at: new Date(T0).toISOString() } });
    const settle = settleTurn();
    assert.deepEqual(inspectTurn(settle), { kind: "settle", input: 5, outcome: "reply", reply: ANSWER });
    assert.deepEqual(inspectTurn([...yieldTurn(), settleInput(), ...yielded()]), { kind: "settle", input: 5, outcome: "yielded" });
    assert.deepEqual(inspectTurn([human(), reply()]).kind, "reply");
    // The acknowledgment lives only in the sessions_yield arguments and result: never a reply.
    assert.ok(!JSON.stringify(inspectTurn(yieldTurn())).includes("report back"));
  });

  test("interim text before a yield is still a hand-off; only its hashes are kept", () => {
    const shape = inspectTurn(interimTurn());
    assert.deepEqual(shape, {
      kind: "yielded",
      human: { hash: userHash(HUMAN), at: new Date(T0).toISOString() },
      interim: [textHash(INTERIM), textHash(INTERIM_2)],
    });
    assert.ok(!JSON.stringify(shape).includes("deploy logs"));
    // A settle run that writes interim text and yields again is a chained hand-off, not the answer.
    assert.deepEqual(inspectTurn([...yieldTurn(), settleInput(), ...interimYielded()]), {
      kind: "settle",
      input: 5,
      outcome: "yielded",
      interim: [textHash(INTERIM), textHash(INTERIM_2)],
    });
    // A yield that didn't pause the turn leaves the text as its reply.
    assert.deepEqual(inspectTurn(interimTurn("nothing_pending")).kind, "reply");
    // Pairing accepts the recorded interim text between the human message and the wake, nothing else.
    const ref = { hash: userHash(HUMAN), at: new Date(T0).toISOString() };
    const settle = [...interimTurn(), settleInput(), reply()];
    assert.deepEqual(pairedHuman(settle, 6, ref, [textHash(INTERIM), textHash(INTERIM_2)]), { user: HUMAN, timestamp: new Date(T0).toISOString() });
    assert.deepEqual(pairedHuman(settle, 6, ref, [textHash(INTERIM)]), { reason: "pair-ambiguous" });
    assert.deepEqual(pairedHuman(settle, 6, ref), { reason: "pair-ambiguous" });
  });

  test("a yield through dispatch_action shows up only as the appended nested-tool entry", () => {
    const viaDispatch = [
      human(),
      toolCall("dispatch_action", { action: "sessions_yield" }),
      result("dispatch_action", { status: "ok" }),
      nested("sessions_yield", { status: "yielded", acknowledgment: ACK }),
    ];
    assert.equal(inspectTurn(viaDispatch).kind, "yielded");
    assert.deepEqual(inspectTurn([...viaDispatch.slice(0, 3), nested("sessions_yield", { status: "nothing_pending" })]), { kind: "skip", reason: "no-reply" });
  });

  test("pairedHuman checks hash, timestamp and what lies between", () => {
    const ref = { hash: userHash(HUMAN), at: new Date(T0).toISOString() };
    const settle = settleTurn();
    assert.deepEqual(pairedHuman(settle, 5, ref), { user: HUMAN, timestamp: new Date(T0).toISOString() });
    assert.deepEqual(pairedHuman(settle, 5, { ...ref, at: new Date(T0 + 1).toISOString() }), { reason: "pair-ambiguous" });
    assert.deepEqual(pairedHuman(settleTurn(yieldTurn("something else entirely")), 5, ref), { reason: "pair-ambiguous" });
    assert.deepEqual(pairedHuman([...yielded(), settleInput(), reply()], 4, ref), { reason: "pair-missing" });
  });
});

describe("delegated turns: capture", () => {
  test("happy path: the human message and the settle reply become one drawer, marked via=settle", async () => {
    const api = setup({ logLevel: "debug" });
    await yieldRun(api);
    assert.equal(writes().length, 0);
    await settleRun(api);
    await drain(api);
    assert.equal(writes().length, 1);
    const { content } = writes()[0].args;
    const header = content.split("\n", 1)[0];
    assert.match(header, new RegExp(`^\\[openclaw conversation\\] agent=main source=private session=${SESSION} run=${YIELD_RUN} via=settle channel=discord at=`));
    assert.ok(!header.includes("announce:"), "the settle run id embeds the session key and stays out of the header");
    assert.match(content, new RegExp(`^User: ${HUMAN.replace(/[?']/g, ".")}$`, "m"));
    assert.match(content, new RegExp(`^Assistant: ${ANSWER}$`, "m"));
    assert.ok(!content.includes("Inter-session") && !content.includes("report back"), "neither the wake nor the acknowledgment is archived");
    const text = await status(api);
    assert.match(text, /capture: 1 queued, 1 paired, 1 written,.*skipped: yielded 1$/m);
    for (const secret of [SESSION, HUMAN, ANSWER, "announce:"]) {
      assert.ok(!api.logs.some(([, m]) => m.includes(secret)), `logs must not contain ${secret}`);
      assert.ok(!text.includes(secret));
    }
    assert.ok(api.logs.some(([, m]) => m.includes("paired a settle reply for agent main (audience owner-private)")));
  });

  test("a yield via dispatch_action pairs the same way", async () => {
    const api = setup();
    const viaDispatch = [human(), toolCall("dispatch_action"), result("dispatch_action", { status: "ok" }), nested("sessions_yield", { status: "yielded", acknowledgment: ACK })];
    await yieldRun(api, { messages: viaDispatch });
    await settleRun(api, { messages: [...viaDispatch.slice(0, 3), settleInput(), reply()] });
    await drain(api);
    assert.equal(writes().length, 1);
  });

  test("interim text + yield: nothing archived at the yield, then the settle reply pairs without the interim text", async () => {
    const api = setup();
    await yieldRun(api, { messages: interimTurn() });
    assert.equal(writes().length, 0);
    assert.match(await status(api), /skipped: yielded 1$/m);
    await settleRun(api, { messages: settleTurn(interimTurn()) });
    await drain(api);
    assert.equal(writes().length, 1);
    const { content } = writes()[0].args;
    assert.match(content, new RegExp(`run=${YIELD_RUN} via=settle`));
    assert.match(content, new RegExp(`^Assistant: ${ANSWER}$`, "m"));
    assert.ok(!content.includes(INTERIM) && !content.includes(INTERIM_2), "interim text is never archived");
    assert.match(await status(api), /capture: 1 queued, 1 paired, 1 written,.*skipped: yielded 1$/m);
  });

  test("interim text + yield with no settle archives nothing", async () => {
    const api = setup();
    await yieldRun(api, { messages: interimTurn() });
    await drain(api);
    assert.equal(writes().length, 0);
    assert.match(await status(api), /skipped: yielded 1$/m);
  });

  test("interim text in a chained hand-off pairs too", async () => {
    const api = setup();
    await yieldRun(api, { messages: interimTurn() });
    const first = [...interimTurn(), settleInput(), ...interimYielded()];
    await settleRun(api, { messages: first });
    await settleRun(api, { runId: settleRunId(SESSION, 2), messages: [...first, settleInput(), reply()] });
    await drain(api);
    assert.equal(writes().length, 1);
    assert.ok(!writes()[0].args.content.includes(INTERIM));
    assert.match(await status(api), /skipped: yielded 2$/m);
  });

  for (const outcome of ["nothing_pending", "already_pending", "deferred"]) {
    test(`text + sessions_yield ${outcome} is a normal reply, archived at once`, async () => {
      const api = setup();
      const messages = interimTurn(outcome);
      await yieldRun(api, { messages });
      await settleRun(api, { messages: [...messages, settleInput(), reply()] });
      await drain(api);
      assert.equal(writes().length, 1);
      assert.match(writes()[0].args.content, new RegExp(`^Assistant: ${INTERIM_2.replace(/[;']/g, ".")}$`, "m"));
      assert.ok(!writes()[0].args.content.includes("via=settle"));
      assert.match(await status(api), /skipped: pair-missing 1$/m);
    });
  }

  for (const outcome of ["nothing_pending", "already_pending", "deferred"]) {
    test(`sessions_yield ${outcome} doesn't pause the turn: no-reply, nothing to pair`, async () => {
      const api = setup();
      const messages = [human(), ...yielded(outcome)];
      await yieldRun(api, { messages });
      await settleRun(api, { messages: [...messages, settleInput(), reply()] });
      await drain(api);
      assert.equal(writes().length, 0);
      assert.match(await status(api), /skipped: no-reply 1, pair-missing 1$/m);
    });
  }

  test("a settle reply with no pending yield is pair-missing (plugin reload, restart)", async () => {
    const api = setup();
    await settleRun(api);
    await drain(api);
    assert.equal(writes().length, 0);
    assert.match(await status(api), /skipped: pair-missing 1$/m);
  });

  test("a settle run in a new session incarnation is pair-stale", async () => {
    const api = setup();
    await yieldRun(api);
    await settleRun(api, { ctx: { sessionId: "s2" } });
    await settleRun(api);
    await drain(api);
    assert.equal(writes().length, 0);
    assert.match(await status(api), /skipped: pair-missing 1, pair-stale 1, yielded 1$/m);
  });

  for (const [name, message, reason] of [
    ["revoked", "memory audience is no longer current", "audience-stale"],
    ["pending reset", "memory audience currency is unavailable; retry", "audience-unavailable"],
  ]) {
    test(`a settle run whose own audience is ${name} is refused (M2)`, async () => {
      const api = setup();
      await yieldRun(api);
      await settleRun(api, { guard: () => { throw new Error(message); } });
      await drain(api);
      assert.equal(writes().length, 0);
      assert.match(await status(api), new RegExp(`${reason} 1`));
    });
  }

  test("a settle run whose audience was never seen live is refused", async () => {
    const api = setup();
    await yieldRun(api);
    await settleRun(api, { promptBuild: false });
    await drain(api);
    assert.equal(writes().length, 0);
    assert.match(await status(api), /not-seen-live 1/);
  });

  for (const [name, conversation] of [
    ["no session id", { kind: "conversation", agentId: "main", sessionKey: SESSION }],
    ["an older incarnation", { kind: "conversation", agentId: "main", sessionKey: SESSION, sessionId: "s0" }],
    ["another root session", { kind: "conversation", agentId: "main", sessionKey: "agent:main:main", sessionId: "s1" }],
  ]) {
    test(`a conversation settle audience rooted at ${name} doesn't pair with an owner-private yield`, async () => {
      const api = setup({ conversations: [{ match: "agent:main:**", recall: false, capture: true }] });
      await yieldRun(api);
      await settleRun(api, { ctx: { memoryAudience: conversation } });
      await drain(api);
      assert.equal(writes().length, 0);
      assert.match(await status(api), /pair-audience 1/);
    });
  }

  test("an owner-private settle audience doesn't pair with a conversation-rule yield", async () => {
    const api = setup({ conversations: [{ match: SESSION, recall: false, capture: true }] });
    const conversation = { kind: "conversation", agentId: "main", sessionKey: SESSION, sessionId: "s1" };
    await yieldRun(api, { ctx: { memoryAudience: conversation } });
    await settleRun(api);
    await drain(api);
    assert.equal(writes().length, 0);
    assert.match(await status(api), /pair-audience 1/);
  });

  test("a yield whose own audience doesn't allow capture leaves nothing to pair", async () => {
    const api = setup();
    const group = { sessionKey: "agent:main:discord:channel:999", memoryAudience: { kind: "conversation", agentId: "main", sessionKey: "agent:main:discord:channel:999" } };
    await yieldRun(api, { ctx: group });
    await settleRun(api, { ctx: group, runId: settleRunId(group.sessionKey) });
    await drain(api);
    assert.equal(writes().length, 0);
    assert.match(await status(api), /skipped: conversation-not-allowed 1, pair-missing 1$/m);
  });

  test("a newer human turn supersedes the hand-off; that turn is captured normally", async () => {
    const api = setup();
    await yieldRun(api);
    const followUp = [...yieldTurn(), human("Also, is staging affected?", T0 + 30_000), reply("No, staging is fine.")];
    await run(api, "aaaaaaaa-0000-4000-8000-000000000001", followUp);
    await settleRun(api, { messages: settleTurn(followUp) });
    await drain(api);
    assert.equal(writes().length, 1);
    assert.match(writes()[0].args.content, /^User: Also, is staging affected\?$/m);
    assert.match(await status(api), /skipped: pair-missing 1, yielded 1$/m);
  });

  test("a human message the plugin never classified (failed turn) between yield and settle is pair-ambiguous", async () => {
    const api = setup();
    await yieldRun(api);
    const between = [...yieldTurn(), human("hello?", T0 + 30_000)];
    await emit(api, "agent_end", { runId: "aaaaaaaa-0000-4000-8000-000000000002", messages: between, success: false }, humanCtx);
    await settleRun(api, { messages: settleTurn(between) });
    // Assistant text between the human message and the wake is just as ambiguous.
    await yieldRun(api);
    await settleRun(api, { messages: settleTurn([...yieldTurn(), reply("partial answer")]) });
    await drain(api);
    assert.equal(writes().length, 0);
    assert.match(await status(api), /pair-ambiguous 2/);
  });

  test("chained hand-offs pair the final settle reply; the hop count is capped", async () => {
    const api = setup();
    await yieldRun(api);
    const first = [...yieldTurn(), settleInput(), ...yielded()];
    await settleRun(api, { messages: first });
    await settleRun(api, { runId: settleRunId(SESSION, 2), messages: [...first, settleInput(), reply()] });
    await drain(api);
    assert.equal(writes().length, 1);
    assert.match(writes()[0].args.content, new RegExp(`run=${YIELD_RUN} via=settle`));

    const capped = setup();
    await yieldRun(capped);
    for (let hop = 1; hop <= 9; hop++) await settleRun(capped, { runId: settleRunId(SESSION, hop), messages: first });
    await settleRun(capped, { runId: settleRunId(SESSION, 10), messages: [...first, settleInput(), reply()] });
    await drain(capped);
    assert.equal(writes().length, 1, "nothing more after the cap");
    assert.match(await status(capped), /pair-hops 1, pair-missing 1, yielded 9$/m);
  });

  test("a pending yield expires after 6 hours", async () => {
    mock.timers.enable({ apis: ["Date"], now: T0 });
    try {
      const api = setup();
      await yieldRun(api);
      mock.timers.tick(6 * 60 * 60_000 + 1);
      await settleRun(api);
      assert.match(await status(api), /pair-expired 1/);
      await drain(api);
    } finally {
      mock.timers.reset();
    }
    assert.equal(writes().length, 0);
  });

  test("pending yields are bounded at 256 sessions, oldest first", async () => {
    const api = setup();
    const key = (i) => `agent:main:discord:direct:${1000 + i}`;
    const audience = (i) => ({ kind: "owner-private", agentId: "main", sessionKey: key(i) });
    for (let i = 0; i <= 256; i++) await yieldRun(api, { ctx: { sessionKey: key(i), memoryAudience: audience(i) } });
    await settleRun(api, { runId: settleRunId(key(0)), ctx: { sessionKey: key(0), memoryAudience: audience(0) } });
    await settleRun(api, { runId: settleRunId(key(256)), ctx: { sessionKey: key(256), memoryAudience: audience(256) } });
    await drain(api);
    assert.equal(writes().length, 1);
    assert.match(await status(api), /pair-missing 1, yielded 257$/m);
  });

  test("subagent sessions never yield into the archive (their delegated audience is owner-private)", async () => {
    const api = setup();
    const sub = { sessionKey: "agent:main:subagent:orchestrator", memoryAudience: { kind: "owner-private", agentId: "main", sessionKey: "agent:main:subagent:orchestrator" } };
    await yieldRun(api, { ctx: sub });
    await settleRun(api, { ctx: sub, runId: settleRunId(sub.sessionKey) });
    await drain(api);
    assert.equal(writes().length, 0);
    assert.match(await status(api), /skipped: subagent 2$/m);
  });

  for (const hook of ["before_reset", "session_end"]) {
    test(`${hook} forgets the session's pending yield`, async () => {
      const api = setup();
      await yieldRun(api);
      if (hook === "before_reset") await emit(api, hook, { reason: "reset" }, humanCtx);
      else await emit(api, hook, { sessionId: "s1", sessionKey: SESSION, messageCount: 4 }, { sessionId: "s1", sessionKey: SESSION, agentId: "main" });
      await settleRun(api);
      await drain(api);
      assert.equal(writes().length, 0);
      assert.match(await status(api), /pair-missing 1/);
    });
  }

  test("a subagent_announce run is not-human and leaves the pending yield alone", async () => {
    const api = setup();
    await yieldRun(api);
    const announce = [...yieldTurn(), settleInput("subagent_announce"), reply("Child c2 finished.")];
    await run(api, "announce:a1b2c3:wake", announce, { provenance: { ...SETTLE, sourceTool: "subagent_announce" } });
    await settleRun(api, { messages: [...yieldTurn(), settleInput("subagent_announce"), toolCall("noop"), settleInput(), reply()] });
    await drain(api);
    assert.equal(writes().length, 1);
    assert.match(await status(api), /not-human 1/);
  });

  test("a silent settle (NO_REPLY) drops the pending yield", async () => {
    const api = setup();
    await yieldRun(api);
    await settleRun(api, { messages: settleTurn(yieldTurn(), "NO_REPLY") });
    await settleRun(api);
    await drain(api);
    assert.equal(writes().length, 0);
    assert.match(await status(api), /pair-missing 1, silent-reply 1, yielded 1$/m);
  });

  test("a human message compacted out of the settle snapshot is pair-missing", async () => {
    const api = setup();
    await yieldRun(api);
    await settleRun(api, { messages: [{ role: "compactionSummary", summary: "…" }, ...yielded(), settleInput(), reply()] });
    await drain(api);
    assert.equal(writes().length, 0);
    assert.match(await status(api), /pair-missing 1/);
  });

  test("settle-shaped input is refused without the announce: run id, on the CLI runtime, or against the prompt build", async () => {
    const api = setup();
    await yieldRun(api);
    await settleRun(api, { runId: "bbbbbbbb-0000-4000-8000-000000000003" });
    await settleRun(api, { ctx: { sandboxed: undefined } });
    // The prompt build reported a channel message for this run, but the transcript says settle.
    await settleRun(api, { provenance: undefined });
    assert.match(await status(api), /skipped: not-human 3, yielded 1$/m);
    // None of these consumed the pending yield; the real settle run still pairs.
    await settleRun(api);
    await drain(api);
    assert.equal(writes().length, 1);
  });

  test("with allowPromptInjection: false the wake's message provenance selects the settle path", async () => {
    const api = setup();
    await run(api, YIELD_RUN, yieldTurn(), { promptBuild: false, guard() {} });
    await run(api, settleRunId(), settleTurn(), { promptBuild: false, guard() {} });
    await drain(api);
    assert.equal(writes().length, 1);
  });
});

// OpenClaw 2026.11.5 dispatches the settle wake from a synthetic operator.write client, so the
// settle run resolves senderIsOwner=false and the host mints a frozen conversation audience rooted
// at the owner's direct chat ({ kind, agentId, sessionKey, sessionId }), the same object in every
// hook of the run (buildEmbeddedAgentHookContext). The yielding human turn had an owner-private one.
describe("delegated turns: host settle audience", () => {
  const settleAudience = (sessionId = humanCtx.sessionId) => Object.freeze({ kind: "conversation", agentId: "main", sessionKey: SESSION, sessionId });
  const liveSettle = async (api, { audience = settleAudience(), promptBuild = true, llmInput = true, endAudience = audience, guard = releasedGuard } = {}) => {
    const runId = settleRunId();
    const base = { ...humanCtx, runId, memoryAudience: audience };
    const live = { ...base, assertMemoryAudienceCurrent() {} };
    if (promptBuild) {
      // The authorized build skips recall on the settle run's tool policy; both builds see the audience.
      const denied = { fingerprint: "t", allows: () => false, assertActive() {} };
      await emit(api, "before_prompt_build", { prompt: "p", messages: [] }, { ...live, inputProvenance: SETTLE, toolAuthority: denied });
    }
    if (llmInput) await emit(api, "llm_input", {}, live);
    await emit(api, "agent_end", { runId, messages: settleTurn(), success: true }, { ...base, memoryAudience: endAudience, assertMemoryAudienceCurrent: guard });
  };

  test("pairs the settle reply as owner-private when its conversation audience was seen live (no conversation rule)", async () => {
    const api = setup();
    await yieldRun(api);
    await liveSettle(api);
    await drain(api);
    const [write] = writes();
    assert.equal(writes().length, 1);
    assert.equal(write.args.room, "main");
    assert.match(write.args.content, new RegExp(`source=private session=${SESSION} run=${YIELD_RUN} via=settle`));
    assert.match(await status(api), /1 paired, 1 written.*skipped: yielded 1$/m);
  });

  test("llm_input alone is enough to see the settle audience live", async () => {
    const api = setup();
    await yieldRun(api);
    await liveSettle(api, { promptBuild: false });
    await drain(api);
    assert.equal(writes().length, 1);
  });

  test("a settle conversation audience never seen live is still not-seen-live (M2)", async () => {
    const api = setup();
    await yieldRun(api);
    await liveSettle(api, { promptBuild: false, llmInput: false });
    await drain(api);
    assert.equal(writes().length, 0);
    assert.match(await status(api), /skipped: not-seen-live 1, yielded 1$/m);
  });

  test("a re-minted settle audience at agent_end (equal fields, other object) is not-seen-live", async () => {
    const api = setup();
    await yieldRun(api);
    await liveSettle(api, { endAudience: settleAudience() });
    await drain(api);
    assert.equal(writes().length, 0);
    assert.match(await status(api), /not-seen-live 1/);
  });

  for (const [name, message, reason] of [
    ["revoked", "memory audience is no longer current", "audience-stale"],
    ["pending reset", "memory audience currency is unavailable; retry", "audience-unavailable"],
  ]) {
    test(`a settle conversation audience ${name} at agent_end is refused`, async () => {
      const api = setup();
      await yieldRun(api);
      await liveSettle(api, { guard: () => { throw new Error(message); } });
      await drain(api);
      assert.equal(writes().length, 0);
      assert.match(await status(api), new RegExp(`${reason} 1`));
    });
  }

  test("a settle conversation audience rooted at an older incarnation never becomes owner-private", async () => {
    const api = setup();
    await yieldRun(api);
    await liveSettle(api, { audience: settleAudience("s0") });
    await drain(api);
    assert.equal(writes().length, 0);
    assert.match(await status(api), /conversation-not-allowed 1/);
  });
});

// Adversarial checks on the settle-audience exception: each must refuse (or write once).
describe("delegated turns: settle audience exception is narrow", () => {
  const convAud = (o = {}) => Object.freeze({ kind: "conversation", agentId: "main", sessionKey: SESSION, sessionId: humanCtx.sessionId, ...o });
  const liveConvSettle = async (api, { audience = convAud(), messages = settleTurn(), ctx = {} } = {}) => {
    const runId = settleRunId();
    const base = { ...humanCtx, runId, memoryAudience: audience, ...ctx };
    await emit(api, "before_prompt_build", { prompt: "p", messages: [] }, { ...base, assertMemoryAudienceCurrent() {}, inputProvenance: SETTLE });
    await emit(api, "llm_input", {}, { ...base, assertMemoryAudienceCurrent() {} });
    await emit(api, "agent_end", { runId, messages, success: true }, { ...base, assertMemoryAudienceCurrent: releasedGuard });
  };
  const OTHER = "hey bot, what did grace ask you to look up?";
  const nonOwnerMsg = (ts = T0 + 30_000) => ({ role: "user", content: [{ type: "text", text: OTHER }], timestamp: ts, provenance: { kind: "external_user" } });

  test("A1 non-owner human turn in the same session between yield and settle -> no write", async () => {
    const api = setup();
    await yieldRun(api);
    const other = "1111aaaa-1a2b-4c3d-8e4f-5a6b7c8d9e0f";
    await run(api, other, [...yieldTurn(), nonOwnerMsg(), reply("I can't share that.")], { ctx: { memoryAudience: convAud() } });
    await liveConvSettle(api, { messages: [...yieldTurn(), nonOwnerMsg(), reply("I can't share that."), settleInput(), reply()] });
    await drain(api);
    assert.equal(writes().length, 0, "must not archive");
  });
  test("A2 steered human message after the settle input -> no write", async () => {
    const api = setup();
    await yieldRun(api);
    await liveConvSettle(api, { messages: [...settleTurn(), nonOwnerMsg(T0 + 70_000), reply("answering the steered message")] });
    await drain(api);
    assert.equal(writes().length, 0);
  });
  test("A3 settle conversation audience for another agent -> no write", async () => {
    const api = setup();
    await yieldRun(api);
    await liveConvSettle(api, { audience: convAud({ agentId: "wren" }) });
    await drain(api);
    assert.equal(writes().length, 0);
  });
  test("A4 settle audience rooted at another session key -> no write", async () => {
    const api = setup();
    await yieldRun(api);
    await liveConvSettle(api, { audience: convAud({ sessionKey: "agent:main:discord:group:999" }) });
    await drain(api);
    assert.equal(writes().length, 0);
  });
  test("A5 audience without sessionId -> no write", async () => {
    const api = setup();
    await yieldRun(api);
    await liveConvSettle(api, { audience: convAud({ sessionId: undefined }) });
    await drain(api);
    assert.equal(writes().length, 0);
  });
  test("A6 settle with a different/forged human message in transcript -> no write", async () => {
    const api = setup();
    await yieldRun(api);
    await liveConvSettle(api, { messages: settleTurn(yieldTurn("totally different question")) });
    await drain(api);
    assert.equal(writes().length, 0);
  });
  test("A7 no pending owner yield (fresh plugin) -> conversation settle never elevates", async () => {
    const api = setup();
    await liveConvSettle(api);
    await drain(api);
    assert.equal(writes().length, 0);
  });
  test("A8 revoked (not released) settle audience -> no write", async () => {
    const api = setup();
    await yieldRun(api);
    const runId = settleRunId();
    const base = { ...humanCtx, runId, memoryAudience: convAud() };
    await emit(api, "before_prompt_build", { prompt: "p", messages: [] }, { ...base, assertMemoryAudienceCurrent() {}, inputProvenance: SETTLE });
    await emit(api, "agent_end", { runId, messages: settleTurn(), success: true }, { ...base, assertMemoryAudienceCurrent() { throw new Error("memory audience is no longer current"); } });
    await drain(api);
    assert.equal(writes().length, 0);
  });
  test("A9 second settle after a successful pair (replay) -> only one write", async () => {
    const api = setup();
    await yieldRun(api);
    await liveConvSettle(api);
    await liveConvSettle(api);
    await drain(api);
    assert.equal(writes().length, 1);
  });
});

// OpenClaw 2026.11.5 writes a scheduled job's delivery into the target session as a host assistant
// entry (api "openclaw-transcript", provider "openclaw", model "automation-result", openclawAutomation).
describe("delegated turns: host automation results between hand-off and settle", () => {
  const automationResult = (text = "All four upstream checks passed.") => ({
    role: "assistant",
    api: "openclaw-transcript",
    provider: "openclaw",
    model: "automation-result",
    stopReason: "stop",
    content: [{ type: "text", text }],
    timestamp: T0 + 30_000,
    openclawAutomation: { kind: "cron", jobId: "job-1", runId: "cron:job-1:1" },
  });
  test("an automation result in the gap still pairs", async () => {
    const api = setup();
    await yieldRun(api);
    await settleRun(api, { messages: [...yieldTurn(), automationResult(), settleInput(), reply()] });
    await drain(api);
    assert.equal(writes().length, 1);
  });
  test("the same text without the host automation stamp is still pair-ambiguous", async () => {
    const api = setup();
    await yieldRun(api);
    const forged = { ...automationResult(), openclawAutomation: undefined, provider: "openai" };
    await settleRun(api, { messages: [...yieldTurn(), forged, settleInput(), reply()] });
    await drain(api);
    assert.equal(writes().length, 0);
    assert.match(await status(api), /pair-ambiguous 1/);
  });
  test("an automation stamp on a non-openclaw provider entry is not trusted", async () => {
    const api = setup();
    await yieldRun(api);
    const spoof = { ...automationResult(), provider: "openai" };
    await settleRun(api, { messages: [...yieldTurn(), spoof, settleInput(), reply()] });
    await drain(api);
    assert.equal(writes().length, 0);
  });
});
