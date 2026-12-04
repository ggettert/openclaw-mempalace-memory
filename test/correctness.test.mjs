import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import entry from "../dist/index.js";
import { McpHttpClient } from "../dist/mcp-client.js";
import { MIN_QUERY_WORDS, lastExchange, queryWords } from "../dist/policy.js";
import { API_KEY, createApi, hit, humanCtx, startMockPalace, toolAuthority, turn, until } from "./helpers.mjs";

let palace;
const setup = (extra = {}) => {
  const api = createApi({ url: palace.url, apiKey: API_KEY, ...extra });
  entry.register(api);
  return api;
};
const recall = (api, prompt = "deploy window decision", ctx = {}, event = {}) =>
  api.hooks.get("before_prompt_build").handler({ prompt, messages: [], ...event }, { ...humanCtx, toolAuthority, ...ctx });
const llmInput = (api, ctx) => api.hooks.get("llm_input").handler({ runId: ctx.runId, prompt: "x", historyMessages: [] }, ctx);
const capture = (api, ctx = humanCtx, messages = turn(), success = true) =>
  api.hooks.get("agent_end").handler({ runId: ctx.runId, messages, success }, ctx);
const status = (api) => api.commands.get("mempalace_status").handler({}).text;
const ownerTool = { agentId: "main", sessionKey: humanCtx.sessionKey, memoryAudience: humanCtx.memoryAudience };
const RELEASED = "memory audience was released by its owner";

/** A turn context whose audience the test can release like the host does at the end of a run. */
const releasable = (runId = `run-${Math.random()}`) => {
  const box = { released: false };
  const ctx = {
    ...humanCtx,
    runId,
    memoryAudience: Object.freeze({ kind: "owner-private", agentId: "main" }),
    assertMemoryAudienceCurrent: () => {
      if (box.released) throw new Error(RELEASED);
    },
  };
  return { box, ctx };
};

before(async () => {
  palace = await startMockPalace();
});
after(async () => palace.close());
beforeEach(async () => {
  await palace.settle();
  palace.state.requests.length = 0;
  palace.state.drawers.clear();
  palace.state.failNext = 0;
  palace.state.delayMs = 0;
  palace.state.toolDelays = {};
  palace.state.toolErrors = {};
  palace.state.sessions = false;
  palace.state.liveSessions.clear();
  palace.state.searchResults = [hit("drawer_decisions_r_1", "decisions", 0.4, "Deploy window is Tuesday.")];
});

describe("capture without prompt injection (S1)", () => {
  test("llm_input remembers the live audience, so capture works without before_prompt_build", async () => {
    const api = setup();
    assert.ok(api.hooks.has("llm_input"));
    const { box, ctx } = releasable();
    await llmInput(api, ctx); // allowPromptInjection: false unregisters before_prompt_build
    box.released = true;
    await capture(api, ctx);
    await api.services[0].stop();
    assert.equal(palace.toolCalls("mempalace_add_drawer").length, 1);
  });

  test("a released audience never seen live is reported as not-seen-live", async () => {
    const api = setup();
    const { box, ctx } = releasable();
    box.released = true;
    await capture(api, ctx);
    await api.services[0].stop();
    assert.equal(palace.toolCalls("mempalace_add_drawer").length, 0);
    assert.match(status(api), /capture: 0 queued.*skipped: not-seen-live 1$/m);
  });

  test("a transient currency failure has its own reason", async () => {
    const api = setup();
    await recall(api, "deploy window decision", {
      assertMemoryAudienceCurrent: () => {
        throw new Error("memory audience currency is unavailable; retry the operation");
      },
    });
    assert.match(status(api), /recall: .*skipped: audience-unavailable 1$/m);
  });
});

describe("own-session filtering across chunks (S2)", () => {
  test("later chunks of this session's captured turns are not recalled into it", async () => {
    const api = setup();
    await capture(api);
    assert.ok(await until(() => palace.state.drawers.size === 1));
    const [id] = palace.state.drawers.keys();
    // A later chunk: same logical drawer id, no header.
    palace.state.searchResults = [
      hit(id, "openclaw_conversations", 0.1, "…middle of the assistant's long answer about deploys", "main"),
      hit("drawer_decisions_r_1", "decisions", 0.4, "Deploy window is Tuesday."),
    ];
    const own = await recall(api);
    assert.doesNotMatch(own.prependContext, /middle of the assistant/);
    const other = await recall(api, "deploy window decision", { sessionKey: "agent:main:telegram:direct:9" });
    assert.match(other.prependContext, /middle of the assistant/, "other sessions still see it");
    await api.services[0].stop();
  });
});

describe("skip accounting (S3)", () => {
  test("every skip path is counted", async () => {
    const api = setup();
    await capture(api, humanCtx, turn(), false);
    await capture(api, humanCtx, []);
    await capture(api, { ...humanCtx, agentId: undefined });
    await capture(api, { ...humanCtx, sessionKey: "agent:main:dashboard:incognito-abc" }, []);
    await recall(api, "ok?!");
    await recall(api, "deploy window decision", { sessionKey: "agent:main:dashboard:incognito-abc" });
    await api.services[0].stop();
    await capture(api);
    await recall(api);
    const text = status(api);
    assert.match(text, /^agent main: memory enabled$/m);
    assert.match(text, /recall: .*skipped: incognito 1, short-query 1, stopped 1$/m);
    assert.match(text, /capture: .*skipped: failed-turn 1, incognito 1, no-messages 1, stopped 1$/m);
    assert.match(text, /^agent unknown: /m);
    assert.match(text, /capture: .*skipped: no-agent-id 1$/m);
  });

  test("autoRecall/autoCapture off stay uncounted (the status header shows them)", async () => {
    const api = setup({ autoRecall: false, autoCapture: false });
    await recall(api);
    await capture(api);
    assert.match(status(api), /auto-recall off, auto-capture off/);
    assert.match(status(api), /no recall or capture activity/);
  });
});

describe("recall query (S4)", () => {
  test("a turn without text doesn't fall back to the prepared prompt", async () => {
    const api = setup();
    const envelope = "Conversation info (untrusted metadata):\n{\"sender\":\"Alice\",\"message_id\":\"123\"}\n[media attached: image/png]";
    assert.equal(await recall(api, envelope, {}, { currentUserMessage: "" }), undefined);
    assert.equal(palace.toolCalls("mempalace_search").length, 0);
    assert.match(status(api), /skipped: no-text 1$/m);
    // Legacy hosts that omit the field still use the prompt.
    assert.ok(await recall(api, "deploy window decision", {}, {}));
  });

  test("scripts without spaces count two characters per word", async () => {
    const api = setup();
    await recall(api, "部署窗口", {}, { currentUserMessage: "部署窗口" });
    await recall(api, "はい", {}, { currentUserMessage: "はい" });
    assert.equal(palace.toolCalls("mempalace_search").length, 0);
    await recall(api, "部署窗口是哪天", {}, { currentUserMessage: "部署窗口是哪天" });
    assert.equal(palace.toolCalls("mempalace_search")[0].args.query, "部署窗口是哪天");
    assert.match(status(api), /skipped: short-query 2$/m);
  });

  test("queryWords counts words across scripts and stops early", () => {
    for (const [text, words] of [
      ["", 0], ["ok", 1], ["status?", 1], ["yes please", 2], ["is it up?", 3], ["what's the deploy-window", 3],
      ["?!? ... --", 0], ["部署", 1], ["部署窗口", 2], ["部署窗口是", 3], ["API设定", 2], ["ตั้งค่า", 2], ["ตั้งค่าเซิร์ฟเวอร์", 6],
      ["Как дела?", 2], ["что мы решили?", 3], ["배포 일정은 언제", 3], ["v2.0 release", 3],
    ]) {
      assert.equal(queryWords(text, 10), words, JSON.stringify(text));
    }
    assert.equal(queryWords("one two three four five"), MIN_QUERY_WORDS, "stops at the minimum");
  });
});

describe("back-off (S8)", () => {
  test("tool errors from the server don't count toward the back-off; transport errors do", async () => {
    const api = setup();
    const t = api.tools.get("memory_recall")(ownerTool);
    palace.state.toolErrors = { mempalace_search: "wing name rejected" };
    const failed = await t.execute("x", { query: "deploys" });
    assert.equal(failed.details.unavailable, true);
    assert.equal(failed.details.error, "tool");
    palace.state.toolErrors = {};
    assert.ok(await recall(api), "auto-recall isn't backing off");
    // The breaker trips on the third transport failure in a row.
    palace.state.failNext = 1_000_000;
    for (let i = 0; i < 3; i++) assert.equal((await t.execute("x", { query: "deploys" })).details.error, "http");
    palace.state.failNext = 0;
    assert.equal(await recall(api), undefined);
    assert.match(status(api), /skipped: back-off 1$/m);
  });
});

describe("MCP session expiry (S9)", () => {
  test("a 404 on a stale session re-initializes and retries within the same call", async () => {
    palace.state.sessions = true;
    const client = new McpHttpClient({ url: palace.url, apiKey: async () => API_KEY });
    assert.equal((await client.callTool("mempalace_status", {}, 2000)).total_drawers, 42);
    palace.state.liveSessions.clear(); // the palace restarted
    assert.equal((await client.callTool("mempalace_status", {}, 2000)).total_drawers, 42);
    assert.equal(palace.state.requests.filter((r) => r.method === "initialize").length, 2);
    // A server that keeps answering 404 fails after one retry instead of looping.
    let calls = 0;
    const always404 = async (url, init) => {
      calls++;
      const body = JSON.parse(init.body);
      const headers = new Headers({ "content-type": "application/json", "mcp-session-id": "s1" });
      if (body.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), { headers });
      if (body.method === "notifications/initialized") return new Response("", { status: 202, headers });
      return new Response("", { status: 404 });
    };
    const stubborn = new McpHttpClient({ url: "https://x/mcp", apiKey: async () => "k", fetch: always404 });
    await assert.rejects(stubborn.callTool("mempalace_status", {}, 1000), /session expired/);
    assert.equal(calls, 6);
    client.close();
  });
});

describe("exchange extraction (S11, silent replies)", () => {
  test("Anthropic-shaped tool results don't hide the exchange", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "What is in the repo?" }] },
      { role: "assistant", content: [{ type: "text", text: "Let me look." }, { type: "tool_use", id: "t1", name: "ls", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a b c" }] },
      { role: "assistant", content: [{ type: "text", text: "It has a, b and c." }] },
    ];
    assert.deepEqual(lastExchange(messages), { user: "What is in the repo?", assistant: "It has a, b and c." });
  });

  test("silent-reply sentinels are not archived", async () => {
    assert.equal(lastExchange(turn("anyone around?", "NO_REPLY")), undefined);
    assert.equal(lastExchange(turn("ping", "HEARTBEAT_OK")), undefined);
    const api = setup();
    await capture(api, humanCtx, turn("anyone around?", "NO_REPLY"));
    await api.services[0].stop();
    assert.equal(palace.toolCalls("mempalace_add_drawer").length, 0);
  });
});

describe("ranking", () => {
  test("the server's effective_distance orders hits", async () => {
    palace.state.searchResults = [
      { ...hit("drawer_a", "decisions", 0.3, "raw closer"), effective_distance: 0.5 },
      { ...hit("drawer_b", "decisions", 0.4, "boosted by the server"), effective_distance: 0.2 },
    ];
    const res = await recall(setup());
    assert.match(res.prependContext, /1\. \[decisions\/r\] boosted by the server/);
  });
});
