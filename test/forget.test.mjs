import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import entry from "../dist/index.js";
import { forgetKind, parseConfig, roomOwners } from "../dist/config.js";
import { FORGET_AUTO_DELETE_MAX_DISTANCE, FORGET_CANDIDATE_MAX_DISTANCE } from "../dist/palace.js";
import { captureContent, noteContent } from "../dist/policy.js";
import { API_KEY, createApi, hit, humanCtx, startMockPalace, toolAuthority } from "./helpers.mjs";

const WING = "openclaw_conversations";
let palace;
const config = (extra = {}) => ({ url: palace.url, apiKey: API_KEY, ...extra });
const setup = (extra = {}, host = {}) => {
  const api = createApi(config(extra), host);
  entry.register(api);
  return api;
};
const ownerCtx = { agentId: "main", sessionKey: humanCtx.sessionKey, memoryAudience: humanCtx.memoryAudience };
const forgetTool = (api, ctx = ownerCtx) => api.tools.get("memory_forget")(ctx);
const forget = (api, params, ctx) => forgetTool(api, ctx).execute("t", params);
const deletes = () => palace.toolCalls("mempalace_delete_drawer").map((r) => r.args.drawer_id);

/** A captured turn as the plugin writes it (header first). */
const captured = (agentId = "main", source = "private", reply = "We chose Tuesdays.") =>
  captureContent({
    agentId,
    source,
    sessionKey: `agent:${agentId}:discord:direct:1`,
    runId: "r1",
    exchange: { user: "What did we decide about the deploy window?", assistant: reply },
  });
const put = (id, room, content, { wing = WING, ...extra } = {}) => palace.state.drawers.set(id, { wing, room, content, ...extra });

before(async () => {
  palace = await startMockPalace();
});
after(async () => palace.close());
beforeEach(async () => {
  await palace.settle();
  palace.state.requests.length = 0;
  palace.state.drawers.clear();
  palace.state.failNext = 0;
  palace.state.toolDelays = {};
  palace.state.searchResults = [];
});

describe("memory_forget: audience", () => {
  const groupKey = "agent:main:discord:channel:999";
  const group = { agentId: "main", sessionKey: groupKey, memoryAudience: { kind: "conversation", agentId: "main", sessionKey: groupKey, sessionId: "g" } };

  test("registered and declared like memory_store", () => {
    const api = setup();
    assert.ok(api.tools.has("memory_forget"));
    assert.ok(forgetTool(api));
  });

  test("not offered in shared conversations, even with a recall+capture rule", () => {
    const api = setup({ conversations: [{ match: "agent:*:discord:channel:999", recall: true, capture: true }] });
    assert.ok(api.tools.get("memory_recall")(group), "the rule grants recall");
    assert.equal(forgetTool(api, group), null);
    assert.equal(forgetTool(api, { agentId: "main", sessionKey: groupKey }), null);
    assert.equal(forgetTool(api, { ...ownerCtx, memoryAudience: { kind: "owner-private", agentId: "other" } }), null);
  });

  test("not offered in subagent, cron, ACP or heartbeat sessions, even with an owner-private audience", () => {
    const api = setup();
    for (const sessionKey of ["agent:main:subagent:abc", "agent:main:cron:job-1", "agent:main:acp:x", "agent:main:heartbeat", undefined]) {
      assert.equal(forgetTool(api, { ...ownerCtx, sessionKey }), null, String(sessionKey));
    }
    // memory_store keeps its own gating (owner-private audience only).
    assert.ok(api.tools.get("memory_store")({ ...ownerCtx, sessionKey: "agent:main:subagent:abc" }));
  });

  test("not offered when memory is disabled or the live config is invalid", () => {
    const disabled = setup({}, { config: { memory: { search: { enabled: false } } } });
    assert.equal(forgetTool(disabled), null);
    const api = setup();
    api.pluginConfig = { url: palace.url, apiKey: API_KEY, bogus: true };
    assert.equal(forgetTool(api), null);
  });

  test("a tool fetched owner-private refuses once the audience is gone", async () => {
    const api = setup();
    let current = true;
    const ctx = { ...ownerCtx, assertMemoryAudienceCurrent: () => { if (!current) throw new Error("stale"); } };
    const t = forgetTool(api, ctx);
    current = false;
    put("drawer_n1", "main-notes", "a note");
    await assert.rejects(t.execute("t", { memoryId: "drawer_n1" }), /not available/);
    assert.deepEqual(deletes(), []);
  });
});

describe("memory_forget: by id", () => {
  test("deletes this agent's own note, topic note and legacy notes room", async () => {
    const api = setup({ agentRooms: { main: "assistant" } });
    put("drawer_n1", "assistant-notes", "Grace likes tea");
    put("drawer_n2", "assistant-notes-travel", noteContent("main", "Window seat"));
    put("drawer_n3", "main-notes", "Old note before agentRooms");
    put("drawer_n4", "assistant-notes-travel", "Aisle seat, stored before notes had a header");
    for (const id of ["drawer_n1", "drawer_n2", "drawer_n3"]) {
      const res = await forget(api, { memoryId: id });
      assert.equal(res.details.action, "deleted", id);
      assert.equal(res.details.id, id);
    }
    // A topic room matches only by prefix: a headerless note there has no provable owner.
    assert.equal((await forget(api, { memoryId: "drawer_n4" })).details.action, "refused");
    assert.deepEqual(deletes(), ["drawer_n1", "drawer_n2", "drawer_n3"]);
    assert.equal(palace.state.drawers.size, 1);
  });

  test("deletes this agent's own captured turn and automation capture", async () => {
    const api = setup();
    put("drawer_c1", "main", captured());
    put("drawer_c2", "main-cron", captured());
    assert.equal((await forget(api, { memoryId: "drawer_c1" })).details.action, "deleted");
    assert.equal((await forget(api, { memoryId: "drawer_c2" })).details.action, "deleted");
    assert.deepEqual(deletes(), ["drawer_c1", "drawer_c2"]);
  });

  test("a chunk id resolves to its parent and the whole drawer goes", async () => {
    const api = setup();
    const chunks = ["drawer_big_chunk_000000", "drawer_big_chunk_000001"];
    put("drawer_big", "main", `${captured()} ${"x".repeat(900)}`, { chunk_ids: chunks });
    put(chunks[0], "main", captured(), { metadata: { parent_drawer_id: "drawer_big", chunk_index: 0 } });
    put(chunks[1], "main", "x".repeat(900), { metadata: { parent_drawer_id: "drawer_big", chunk_index: 1 } });
    const res = await forget(api, { memoryId: chunks[1] });
    assert.equal(res.details.action, "deleted");
    assert.equal(res.details.id, "drawer_big");
    assert.deepEqual(deletes(), ["drawer_big"]);
    assert.equal(palace.state.drawers.size, 0, "parent and every chunk are gone");
  });

  test("a chunk id with no parent metadata falls back to the _chunk_ suffix", async () => {
    const api = setup();
    put("drawer_old", "main-notes", "a long note", { chunk_ids: ["drawer_old_chunk_000001"] });
    put("drawer_old_chunk_000001", "main-notes", "…rest of the note");
    assert.equal((await forget(api, { memoryId: "drawer_old_chunk_000001" })).details.id, "drawer_old");
    assert.deepEqual(deletes(), ["drawer_old"]);
  });

  test("refuses other agents' rooms, shared rooms and other wings without deleting", async () => {
    const api = setup({
      agentRooms: { helper: "main-notes-helper" },
      conversations: [{ match: "agent:*:discord:channel:1", capture: true, archiveRoom: "team" }],
    });
    put("drawer_o1", "other", captured("other"));
    put("drawer_o2", "other-notes", "their note");
    put("drawer_s1", "main-shared", captured("main", "shared"));
    put("drawer_s2", "team", captured("main", "shared"));
    put("drawer_w1", "main-notes", "a note in another wing", { wing: "grace" });
    put("drawer_h1", "main-notes-helper", "helper's owner room inside main's notes space");
    put("drawer_h2", "main-notes-helper-notes", "helper's notes inside main's notes space");
    for (const id of ["drawer_o1", "drawer_o2", "drawer_s1", "drawer_s2", "drawer_w1", "drawer_h1", "drawer_h2"]) {
      const res = await forget(api, { memoryId: id });
      assert.equal(res.details.action, "refused", id);
      assert.doesNotMatch(res.content[0].text, /their note|Tuesday|helper|deploy|another wing/i, "refusals carry no content");
    }
    assert.deepEqual(deletes(), []);
    assert.equal(palace.state.drawers.size, 7);
  });

  test("in a capture room shared through archiveRoom, only this agent's own private turns go", async () => {
    const api = setup({ archiveRoom: "family" });
    put("drawer_mine", "family", captured("main"));
    put("drawer_theirs", "family", captured("other"));
    put("drawer_sharedsrc", "family", captured("main", "shared"));
    put("drawer_noheader", "family", "something someone filed by hand");
    assert.equal((await forget(api, { memoryId: "drawer_theirs" })).details.action, "refused");
    assert.equal((await forget(api, { memoryId: "drawer_sharedsrc" })).details.action, "refused");
    assert.equal((await forget(api, { memoryId: "drawer_noheader" })).details.action, "refused");
    assert.equal((await forget(api, { memoryId: "drawer_mine" })).details.action, "deleted");
    assert.deepEqual(deletes(), ["drawer_mine"]);
  });

  test("a captured-turn header planted in a notes room doesn't make another agent's turn deletable", async () => {
    const api = setup();
    put("drawer_n1", "main-notes", captured("other"));
    assert.equal((await forget(api, { memoryId: "drawer_n1" })).details.action, "refused");
    assert.deepEqual(deletes(), []);
  });

  test("unknown or malformed ids are not found; nothing is deleted", async () => {
    const api = setup();
    assert.equal((await forget(api, { memoryId: "drawer_missing" })).details.action, "not_found");
    assert.equal((await forget(api, { memoryId: "../../etc" })).details.action, "not_found");
    assert.equal(palace.toolCalls("mempalace_get_drawer").length, 1, "a malformed id never reaches the palace");
    assert.deepEqual(deletes(), []);
  });

  test("needs exactly one of memoryId and query", async () => {
    const api = setup();
    assert.equal((await forget(api, {})).details.error, "missing_param");
    assert.equal((await forget(api, { memoryId: "drawer_a", query: "tea" })).details.error, "conflicting_params");
    assert.equal(palace.state.requests.filter((r) => r.method === "tools/call").length, 0);
  });

  test("a palace failure returns a fixed message and logs no content", async () => {
    const api = setup();
    put("drawer_n1", "main-notes", "secret-ish note text");
    palace.state.toolErrors = { mempalace_delete_drawer: "disk full at /var/lib/palace secret-ish" };
    try {
      const res = await forget(api, { memoryId: "drawer_n1" });
      assert.equal(res.details.status, "failed");
      assert.equal(res.details.error, "tool");
      assert.doesNotMatch(res.content[0].text, /disk|secret/);
      assert.ok(!api.logs.some(([, m]) => /disk full|secret-ish/.test(m)));
    } finally {
      palace.state.toolErrors = {};
    }
  });
});

describe("memory_forget: by query", () => {
  test("thresholds mirror memory-lancedb (score > 0.9 deletes, >= 0.7 lists)", () => {
    assert.equal(FORGET_AUTO_DELETE_MAX_DISTANCE, 0.1);
    assert.equal(FORGET_CANDIDATE_MAX_DISTANCE, 0.3);
  });

  test("a single near-exact match in this agent's own rooms is deleted", async () => {
    const api = setup();
    put("drawer_n1", "main-notes", "Grace prefers green tea");
    palace.state.searchResults = [
      hit("drawer_n1", WING, 0.05, "Grace prefers green tea", "main-notes"),
      // Out of scope: never counts as a second match, never listed.
      hit("drawer_o1", WING, 0.04, "other agent's tea note", "other-notes"),
      hit("drawer_s1", WING, 0.04, captured("main", "shared"), "main-shared"),
      hit("drawer_w1", "grace", 0.02, "tea in another wing", "preferences"),
    ];
    const res = await forget(api, { query: "green tea preference" });
    assert.equal(res.details.action, "deleted");
    assert.equal(res.details.id, "drawer_n1");
    assert.match(res.content[0].text, /^Forgotten: "Grace prefers green tea"/);
    assert.deepEqual(deletes(), ["drawer_n1"]);
    // The search stays in the archive wing, at the candidate cut-off.
    for (const call of palace.toolCalls("mempalace_search")) {
      assert.equal(call.args.wing, WING);
      assert.equal(call.args.max_distance, FORGET_CANDIDATE_MAX_DISTANCE);
    }
  });

  test("a single match that isn't near-exact is listed, not deleted", async () => {
    const api = setup();
    put("drawer_n1", "main-notes", "Grace prefers green tea");
    palace.state.searchResults = [hit("drawer_n1", WING, 0.2, "Grace prefers green tea", "main-notes")];
    const res = await forget(api, { query: "tea" });
    assert.equal(res.details.action, "candidates");
    assert.deepEqual(res.details.candidates.map((c) => c.id), ["drawer_n1"]);
    assert.deepEqual(deletes(), []);
  });

  test("several matches are listed with ids, rooms and short previews; nothing is deleted", async () => {
    const api = setup();
    palace.state.searchResults = [
      hit("drawer_n1", WING, 0.05, "Grace prefers green tea", "main-notes"),
      hit("drawer_c1", WING, 0.08, captured("main", "private", "Green tea, no sugar."), "main"),
      hit("drawer_c2", WING, 0.25, "later chunk without a header", "main-heartbeat"),
      hit("drawer_far", WING, 0.5, "too far to be a candidate", "main-notes"),
    ];
    const res = await forget(api, { query: "green tea" });
    assert.equal(res.details.action, "candidates");
    assert.deepEqual(res.details.candidates.map((c) => c.id), ["drawer_n1", "drawer_c1", "drawer_c2"]);
    const text = res.content[0].text;
    assert.match(text, /nothing was deleted/);
    assert.match(text, /- \[drawer_c1\] \(main\) User: What did we decide/, "captured turns preview the exchange, not the header");
    assert.doesNotMatch(text, /openclaw conversation|session=/);
    assert.doesNotMatch(text, /too far/);
    assert.deepEqual(deletes(), []);
  });

  test("another agent's captured turn in a shared archiveRoom is never a candidate", async () => {
    const api = setup({ archiveRoom: "family" });
    palace.state.searchResults = [
      hit("drawer_theirs", WING, 0.03, captured("other"), "family"),
      hit("drawer_mine", WING, 0.04, captured("main"), "family"),
    ];
    put("drawer_mine", "family", captured("main"));
    const res = await forget(api, { query: "deploy window" });
    assert.equal(res.details.action, "deleted");
    assert.deepEqual(deletes(), ["drawer_mine"]);
  });

  test("no match returns none and deletes nothing", async () => {
    const api = setup();
    palace.state.searchResults = [hit("drawer_o1", WING, 0.01, "not mine", "other")];
    const res = await forget(api, { query: "anything at all" });
    assert.equal(res.details.action, "none");
    assert.deepEqual(deletes(), []);
  });
});

describe("memory_forget: rooms and status", () => {
  test("forgetKind", () => {
    const cfg = parseConfig({
      url: "https://p.example/mcp",
      apiKey: "k",
      agentRooms: { main: "assistant", helper: "assistant-notes-helper" },
      conversations: [{ match: "agent:*:discord:channel:1", capture: true, archiveRoom: "assistant-notes-team" }],
    });
    const owners = roomOwners(cfg, "main", ["main", "helper"]);
    // Headerless: exact rooms only, and only notes (capture rooms need a capture header).
    const kind = (room) => forgetKind(cfg, owners, room, undefined, { candidate: true });
    const own = (room, source = "note") => forgetKind(cfg, owners, room, { agent: "main", source });
    assert.equal(kind("assistant"), "capture");
    assert.equal(kind("assistant-cron"), "capture");
    assert.equal(kind("assistant-subagents"), "capture");
    assert.equal(kind("assistant-notes"), "notes");
    assert.equal(kind("assistant-notes-travel"), undefined, "a topic needs a header");
    assert.equal(own("assistant-notes-travel"), "notes");
    assert.equal(own("assistant-notes-travel", "shared"), undefined);
    assert.equal(own("assistant", "note"), undefined, "a note header doesn't make a capture room's drawer forgettable");
    assert.equal(own("assistant", "private"), "capture");
    assert.equal(forgetKind(cfg, owners, "assistant", undefined), undefined, "a headerless drawer in a capture room");
    assert.equal(forgetKind(cfg, owners, "assistant-notes-travel", { agent: "helper", source: "note" }), undefined);
    assert.equal(kind("main-notes"), "notes", "legacy <agent id>-notes");
    assert.equal(kind("assistant-shared"), undefined);
    assert.equal(kind("assistant-notes-team-shared"), undefined, "a rule's pre-beta.2 shared room inside the notes space");
    // Another agent's rooms inside main's notes space: only drawers whose header names main.
    for (const room of ["assistant-notes-helper", "assistant-notes-helper-notes-x"]) {
      assert.equal(kind(room), undefined, room);
      assert.equal(own(room), "notes", room);
      assert.equal(owners.ambiguous(room), true, room);
    }
    assert.equal(owners.ambiguous("assistant-notes-travel"), false);
    assert.equal(kind("helper"), undefined);
    assert.equal(kind("main"), undefined, "agentRooms moved the owner room");
  });

  test("/mempalace_status counts deleted, candidates, refused and not found", async () => {
    const api = setup();
    put("drawer_n1", "main-notes", "note");
    put("drawer_o1", "other", captured("other"));
    await forget(api, { memoryId: "drawer_n1" });
    await forget(api, { memoryId: "drawer_o1" });
    await forget(api, { memoryId: "drawer_gone" });
    palace.state.searchResults = [hit("drawer_a", WING, 0.05, "a", "main-notes"), hit("drawer_b", WING, 0.06, "b", "main-notes")];
    await forget(api, { query: "letters" });
    const status = api.commands.get("mempalace_status").handler().text;
    assert.match(status, /forget: 1 deleted, 1 candidate lists, 1 refused, 1 not found, 0 failed/);
    assert.doesNotMatch(status, /drawer_|note/);
  });

  test("status has no forget line until memory_forget runs", () => {
    const api = setup();
    api.commands.get("mempalace_status").handler();
    assert.doesNotMatch(api.commands.get("mempalace_status").handler().text, /forget:/);
  });
});

describe("drawer ids in recall", () => {
  test("memory_recall shows each hit's drawer id; auto-recall doesn't", async () => {
    const api = setup();
    palace.state.searchResults = [hit("drawer_decisions_r_1", "decisions", 0.3, "Deploy window is Tuesday")];
    const res = await api.tools.get("memory_recall")(ownerCtx).execute("t", { query: "deploy window" });
    assert.match(res.content[0].text, /1\. \[decisions\/r\] \(id drawer_decisions_r_1\) Deploy window is Tuesday/);
    assert.equal(res.details.memories[0].id, "drawer_decisions_r_1");
    const auto = await api.hooks.get("before_prompt_build").handler(
      { prompt: "what is the deploy window decision", messages: [] },
      { ...humanCtx, toolAuthority },
    );
    assert.match(auto.prependContext, /Deploy window is Tuesday/);
    assert.doesNotMatch(auto.prependContext, /\(id /);
  });

  test("a chunked drawer shows its logical id once", async () => {
    const api = setup();
    // MemPalace search reports the logical id for every chunk of a chunked drawer.
    palace.state.searchResults = [
      hit("drawer_big", "decisions", 0.2, "first chunk"),
      hit("drawer_big", "decisions", 0.3, "second chunk"),
    ];
    const res = await api.tools.get("memory_recall")(ownerCtx).execute("t", { query: "deploy window" });
    assert.equal(res.details.count, 1);
    assert.equal((res.content[0].text.match(/\(id drawer_big\)/g) ?? []).length, 1);
  });
});
