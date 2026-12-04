// Opt-in capture of automation runs (captureAutomation, issue #2).
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import entry from "../dist/index.js";
import { archiveAllowed, archiveScope, automationRoom, automationRoomCollides, parseConfig, roomIndex } from "../dist/config.js";
import { automationKind, automationTurn, captureHeader } from "../dist/policy.js";
import { API_KEY, createApi, emit, hit, startMockPalace, toolAuthority } from "./helpers.mjs";

let palace;
before(async () => {
  palace = await startMockPalace();
});
after(async () => palace.close());
beforeEach(async () => {
  await palace.settle();
  palace.state.requests.length = 0;
  palace.state.drawers.clear();
  palace.state.searchResults = [];
});

const setup = (extra = {}) => {
  const api = createApi({ url: palace.url, apiKey: API_KEY, ...extra });
  entry.register(api);
  return api;
};
const drain = (api) => api.services[0].stop();
const writes = () => palace.toolCalls("mempalace_add_drawer").map((w) => w.args);
const status = async (api) =>
  (await api.commands.get("mempalace_status").handler({ commandBody: "/mempalace_status", channel: "discord", isAuthorizedSender: true })).text;
const released = () => {
  throw new Error("memory audience was released by its owner");
};

const PROMPT = "Run the daily deploy report. Use token=abcdef1234567890 for the API.";
const REPLY = "Daily report: 3 deploys, 0 rollbacks.";
const automationRun = (prompt = PROMPT, reply = REPLY) => [
  { role: "user", content: prompt, timestamp: 1763683200000 },
  { role: "assistant", content: [{ type: "text", text: reply }] },
];

const OWNER = { kind: "owner-private", agentId: "main" };
const CRON = { sessionKey: "agent:main:cron:daily-report", jobId: "daily-report", trigger: "cron" };
const HEARTBEAT = { sessionKey: "agent:main:discord:direct:123", trigger: "heartbeat" };
const SUBAGENT = { sessionKey: "agent:main:subagent:3f1c", trigger: "user", inputProvenance: { kind: "inter_session", sourceTool: "sessions_spawn" } };

let runs = 0;
/** One embedded run: prompt build and llm_input with a current audience, agent_end with it released. */
async function run(api, kind, { messages = automationRun(), audience = OWNER, live = true, ctx = {} } = {}) {
  const runId = `run-${++runs}`;
  const base = { agentId: "main", sessionId: "s1", runId, channel: "discord", sandboxed: false, memoryAudience: audience, ...kind, ...ctx };
  if (live) await emit(api, "llm_input", {}, { ...base, assertMemoryAudienceCurrent() {} });
  await emit(api, "agent_end", { runId, messages, success: true }, { ...base, assertMemoryAudienceCurrent: released });
  return runId;
}

describe("captureAutomation config", () => {
  const base = { url: "https://p.example/mcp", apiKey: "k" };
  test("defaults to off for every kind", () => {
    assert.deepEqual(parseConfig(base).captureAutomation, { cron: false, heartbeat: false, subagents: false });
    assert.deepEqual(parseConfig({ ...base, captureAutomation: { cron: true } }).captureAutomation, { cron: true, heartbeat: false, subagents: false });
  });
  test("rejects unknown kinds and non-booleans", () => {
    assert.throws(() => parseConfig({ ...base, captureAutomation: { acp: true } }), /unknown key "acp"/);
    assert.throws(() => parseConfig({ ...base, captureAutomation: { cron: "yes" } }), /captureAutomation\.cron must be a boolean/);
    assert.throws(() => parseConfig({ ...base, captureAutomation: true }), /must be an object/);
  });
});

describe("automationKind", () => {
  test("mirrors classifyTurn's order; ACP, incognito and other triggers are never automation", () => {
    assert.equal(automationKind({ sessionKey: "agent:main:subagent:x", jobId: "j" }), "subagents");
    assert.equal(automationKind({ sessionKey: "agent:main:cron:j" }), "cron");
    assert.equal(automationKind({ sessionKey: "agent:main:discord:direct:1", jobId: "j" }), "cron");
    assert.equal(automationKind({ sessionKey: "agent:main:discord:direct:1", trigger: "cron" }), "cron");
    assert.equal(automationKind({ sessionKey: "agent:main:main:heartbeat" }), "heartbeat");
    assert.equal(automationKind({ sessionKey: "agent:main:main", trigger: "heartbeat" }), "heartbeat");
    assert.equal(automationKind({ sessionKey: "agent:main:acp:x", trigger: "heartbeat" }), undefined);
    assert.equal(automationKind({ sessionKey: "agent:main:dashboard:incognito-abc", trigger: "cron" }), undefined);
    for (const trigger of ["user", "memory", "event", "manual", undefined]) {
      assert.equal(automationKind({ sessionKey: "agent:main:main", trigger }), undefined, String(trigger));
    }
  });
});

describe("automationTurn", () => {
  test("returns the reply and the input's timestamp, never the input", () => {
    const shape = automationTurn(automationRun());
    assert.deepEqual(shape, { kind: "reply", reply: REPLY, timestamp: new Date(1763683200000).toISOString() });
  });
  test("fails closed when another input joined the run", () => {
    const steered = [{ role: "user", content: "scheduled prompt" }, { role: "user", content: "a person typing" }, { role: "assistant", content: "ok then" }];
    assert.deepEqual(automationTurn(steered), { kind: "skip", reason: "steered" });
    // A reply inside this run that isn't a recorded run end means input arrived after it.
    const midRun = [
      { role: "user", content: "scheduled prompt" },
      { role: "assistant", content: "first answer", timestamp: 5 },
      { role: "user", content: "steered in" },
      { role: "assistant", content: "second answer" },
    ];
    assert.deepEqual(automationTurn(midRun, { runEnds: new Set(["t:1970-01-01T00:00:00.001Z"]) }), { kind: "skip", reason: "steered" });
    // The previous run's recorded end bounds the run.
    const prior = [{ role: "user", content: "earlier" }, { role: "assistant", content: "earlier answer" }, ...automationRun()];
    assert.equal(automationTurn(prior).kind, "reply");
  });
  test("silent, empty and yielded runs have nothing to archive", () => {
    assert.deepEqual(automationTurn(automationRun("hb", "HEARTBEAT_OK")), { kind: "skip", reason: "silent-reply" });
    assert.deepEqual(automationTurn([{ role: "user", content: "x" }]), { kind: "skip", reason: "no-reply" });
    assert.deepEqual(automationTurn([{ role: "assistant", content: "x" }]), { kind: "skip", reason: "no-input" });
    const yielded = [
      { role: "user", content: "x" },
      { role: "assistant", content: [{ type: "toolCall", name: "sessions_yield" }], stopReason: "toolUse" },
      { role: "toolResult", toolName: "sessions_yield", details: { status: "yielded" }, content: [] },
    ];
    assert.deepEqual(automationTurn(yielded), { kind: "skip", reason: "yielded" });
  });
});

describe("automation capture", () => {
  test("off by default: automation runs are skipped with their usual reasons", async () => {
    const api = setup();
    await run(api, CRON);
    await run(api, HEARTBEAT);
    await run(api, SUBAGENT);
    await drain(api);
    assert.equal(writes().length, 0);
    const text = await status(api);
    assert.match(text, /^mempalace-memory 9\.9\.9-test \(auto-recall on, auto-capture on\)$/m);
    assert.match(text, /skipped: automation 1, subagent 1, trigger:heartbeat 1$/m);
  });

  test("cron: archives the reply with a label, never the prompt, in <owner room>-cron", async () => {
    const api = setup({ captureAutomation: { cron: true } });
    const runId = await run(api, CRON);
    await drain(api);
    const [w] = writes();
    assert.equal(writes().length, 1);
    assert.equal(w.wing, "openclaw_conversations");
    assert.equal(w.room, "main-cron");
    const header = captureHeader(w.content);
    assert.equal(header.automation, "cron");
    assert.equal(header.source, "private");
    assert.equal(header.run, runId);
    assert.match(w.content, /\nUser: \[cron job daily-report\]\n/);
    assert.match(w.content, /\nAssistant: Daily report: 3 deploys, 0 rollbacks\.$/);
    assert.ok(!w.content.includes("daily deploy report") && !w.content.includes("abcdef1234567890"), "no prompt text");
    assert.match(await status(api), /^mempalace-memory 9\.9\.9-test \(auto-recall on, auto-capture on, automation capture: cron\)$/m);
  });

  test("each kind is switched on its own and goes to its own room", async () => {
    const api = setup({ captureAutomation: { cron: true } });
    await run(api, HEARTBEAT);
    await run(api, SUBAGENT);
    await drain(api);
    assert.equal(writes().length, 0);

    const all = setup({ captureAutomation: { cron: true, heartbeat: true, subagents: true } });
    await run(all, CRON);
    await run(all, HEARTBEAT);
    await run(all, SUBAGENT);
    await run(all, HEARTBEAT, { messages: automationRun("Read HEARTBEAT.md", "HEARTBEAT_OK") });
    await run(all, { sessionKey: "agent:main:acp:x", trigger: "user" });
    await drain(all);
    assert.deepEqual(writes().map((w) => w.room), ["main-cron", "main-heartbeat", "main-subagents"]);
    assert.match(writes()[1].content, /\nUser: \[heartbeat run\]\n/);
    assert.match(writes()[2].content, /\nUser: \[subagent run\]\n/);
    assert.match(await status(all), /skipped: acp 1, silent-reply 1$/m);
  });

  test("a cron run without a usable job id gets a generic label", async () => {
    const api = setup({ captureAutomation: { cron: true } });
    await run(api, { ...CRON, jobId: "has spaces\nand newline" });
    await drain(api);
    assert.match(writes()[0].content, /\nUser: \[cron run\]\n/);
  });

  test("needs the run's own owner-private audience; conversation rules never opt automation in", async () => {
    const api = setup({
      captureAutomation: { cron: true, heartbeat: true, subagents: true },
      conversations: [{ match: "agent:main:discord:channel:999", recall: true, capture: true }],
    });
    // A host-started run in a shared channel whose rule captures human turns.
    await run(api, CRON, { audience: { kind: "conversation", agentId: "main", sessionKey: "agent:main:discord:channel:999", sessionId: "s9" } });
    // A run rooted at the owner's chat that the host didn't attribute to the owner (like a settle run).
    await run(api, HEARTBEAT, { audience: { kind: "conversation", agentId: "main", sessionKey: HEARTBEAT.sessionKey, sessionId: "s1" } });
    await run(api, SUBAGENT, { audience: null });
    await run(api, SUBAGENT, { audience: { kind: "owner-private", agentId: "ops" } });
    // Released before the plugin ever saw it current: can't tell a normal end from a revocation.
    await run(api, CRON, { live: false });
    await drain(api);
    assert.equal(writes().length, 0);
    assert.match(
      await status(api),
      /skipped: audience-missing 1, audience-other-agent 1, automation-shared 1, conversation-not-allowed 1, not-seen-live 1$/m,
    );
  });

  test("redacts secrets in the reply", async () => {
    const api = setup({ captureAutomation: { cron: true } });
    await run(api, CRON, { messages: automationRun(PROMPT, "Rotated the key; new one is sk-abcdefghijklmnopqrstuvwxyz123456.") });
    await drain(api);
    assert.match(writes()[0].content, /new one is \[REDACTED]\.$/);
  });

  test("a run another input joined is not archived", async () => {
    const api = setup({ captureAutomation: { heartbeat: true } });
    const steered = [{ role: "user", content: "heartbeat prompt" }, { role: "user", content: "someone else's DM" }, { role: "assistant", content: "Sure, here it is." }];
    await run(api, HEARTBEAT, { messages: steered });
    await drain(api);
    assert.equal(writes().length, 0);
    assert.match(await status(api), /skipped: steered 1$/m);
  });

  test("fails closed when the automation room is an owner, notes or shared room", async () => {
    const cases = [
      { agentRooms: { ops: "main-cron" } },
      { conversations: [{ match: "agent:main:discord:channel:1", capture: true, archiveRoom: "main-cron" }] },
      { agentRooms: { main: "team", ops: "team-cron" } },
      // The owner room is a notes room, so <room>-cron would be a notes topic.
      { archiveRoom: "main-notes" },
    ];
    for (const extra of cases) {
      palace.state.requests.length = 0;
      const api = setup({ captureAutomation: { cron: true }, ...extra });
      await run(api, CRON);
      await drain(api);
      assert.equal(writes().length, 0, JSON.stringify(extra));
      assert.match(await status(api), /skipped: room-collision 1$/m, JSON.stringify(extra));
    }
  });

  test("a long owner room is cut so the kind suffix survives", () => {
    const cfg = parseConfig({ url: "https://p.example/mcp", apiKey: "k", agentRooms: { main: "a".repeat(70) } });
    for (const kind of ["cron", "heartbeat", "subagents"]) {
      const room = automationRoom(cfg, "main", kind);
      assert.ok(room.length <= 60 && room.endsWith(`-${kind}`), room);
      assert.equal(automationRoomCollides(cfg, "main", room), false);
    }
    // A notes topic or a *-shared room is never an automation room.
    const plain = parseConfig({ url: "https://p.example/mcp", apiKey: "k", archiveRoom: "main-notes" });
    assert.equal(automationRoom(plain, "main", "cron"), "main-notes-cron");
    assert.equal(automationRoomCollides(plain, "main", "main-notes-cron"), true);
    assert.equal(automationRoomCollides(plain, "main", "y-shared"), true);
  });

  test("the owner recalls automation rooms; other agents don't", async () => {
    const cfg = parseConfig({ url: "https://p.example/mcp", apiKey: "k" });
    const own = archiveScope(cfg, "main", roomIndex(cfg, ["main"]), { shared: false });
    for (const room of ["main-cron", "main-heartbeat", "main-subagents"]) {
      assert.equal(archiveAllowed(own, "openclaw_conversations", room), true, room);
      assert.equal(archiveAllowed(archiveScope(cfg, "wren", roomIndex(cfg, ["wren"]), { shared: false }), "openclaw_conversations", room), false, room);
    }
    palace.state.searchResults = [hit("drawer_openclaw_conversations_main-cron_1", "openclaw_conversations", 0.2, "Daily report: 3 deploys", "main-cron")];
    const api = setup();
    const result = await api.hooks.get("before_prompt_build").handler(
      { prompt: "how many deploys yesterday", messages: [] },
      { agentId: "main", sessionKey: "agent:main:discord:direct:123", sessionId: "s1", runId: "r", trigger: "user", inputProvenance: undefined, memoryAudience: OWNER, toolAuthority },
    );
    assert.match(result.prependContext, /openclaw_conversations\/main-cron/);
  });
});
