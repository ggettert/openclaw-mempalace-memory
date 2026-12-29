import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import entry from "../dist/index.js";
import {
  archiveAllowed,
  archiveScope,
  forgetKind,
  forgetScope,
  ownerRoom,
  parseConfig,
  roomCollisionWarning,
  roomIndex,
  roomOwners,
  sharedRoom,
} from "../dist/config.js";
import { conversationScope } from "../dist/palace.js";
import { captureContent, captureHeader, noteContent } from "../dist/policy.js";
import { API_KEY, createApi, hit, humanCtx, startMockPalace, toolAuthority } from "./helpers.mjs";

// Agents whose archive rooms overlap: every room of `main-notes-finance` starts with `main-notes-`,
// main's notes-topic prefix (ClawHub MCP07 against 2.0.0-beta.2).
const A = "main";
const B = "main-notes-finance";
const WING = "openclaw_conversations";
const base = { url: "https://p.example/mcp", apiKey: "k" };
const cfgOf = (extra = {}) => parseConfig({ ...base, ...extra });

const captured = (agentId, source = "private", reply = "We chose Tuesdays.") =>
  captureContent({
    agentId,
    source,
    sessionKey: `agent:${agentId}:discord:direct:1`,
    runId: "r1",
    exchange: { user: "What did we decide about the deploy window?", assistant: reply },
  });
/** Whether `agentId` may read a drawer with this text in this room, given the Gateway's agent list. */
const sees = (cfg, agentId, room, text, agentIds, { shared = false } = {}) =>
  archiveAllowed(archiveScope(cfg, agentId, roomIndex(cfg, agentIds), { shared }), WING, room, captureHeader(text));
const warning = (cfg, agentIds) => roomCollisionWarning(roomIndex(cfg, agentIds)) ?? "";

describe("room namespaces: overlapping agents fail closed", () => {
  test("main and main-notes-finance without agentRooms: neither sees the other's captures or notes", () => {
    const cfg = cfgOf();
    const ids = [A, B];
    // B's owner room is also main's notes topic "finance"; B's notes room is main's topic "finance-notes".
    for (const room of ["main-notes-finance", "main-notes-finance-cron", "main-notes-finance-notes", "main-notes-finance-notes-tax"]) {
      assert.equal(sees(cfg, A, room, captured(B), ids), false, `A can't see B's capture in ${room}`);
      assert.equal(sees(cfg, A, room, noteContent(B, "B's note"), ids), false, `A can't see B's note in ${room}`);
      assert.equal(sees(cfg, A, room, "legacy headerless note", ids), false, `nobody owns headerless drawers in ${room}`);
      assert.equal(sees(cfg, B, room, "legacy headerless note", ids), false, `nobody owns headerless drawers in ${room}`);
    }
    assert.equal(sees(cfg, A, "main-notes-finance", noteContent(A, "A's finance topic note"), ids), true, "A's own headed note");
    assert.equal(sees(cfg, B, "main-notes-finance", noteContent(A, "A's finance topic note"), ids), false, "B can't see A's note");
    assert.equal(sees(cfg, B, "main-notes-finance", captured(B), ids), true, "B keeps its own headed captures");
    assert.equal(sees(cfg, B, "main-notes-finance-notes", noteContent(B, "x"), ids), true, "B keeps its own headed notes");
    for (const room of ["main", "main-notes", "main-cron"]) assert.equal(sees(cfg, A, room, "legacy note", ids), true, room);
    assert.equal(sees(cfg, B, "main-notes", noteContent(B, "x"), ids), false, "never A's rooms");
    // Forget: the same rule, by id and for search candidates.
    const owners = roomOwners(cfg, A, ids);
    assert.equal(forgetKind(cfg, owners, "main-notes-finance", captureHeader(captured(B))), undefined);
    assert.equal(forgetKind(cfg, owners, "main-notes-finance", undefined, { candidate: true }), undefined);
    assert.equal(forgetKind(cfg, owners, "main-notes-finance", captureHeader(noteContent(A, "x"))), "notes");
    assert.equal(archiveAllowed(forgetScope(cfg, A, roomIndex(cfg, ids)), WING, "main-notes-finance", undefined), false);
    assert.match(warning(cfg, ids), /^1 pair of agents has overlapping archive rooms: "main" and "main-notes-finance" \(/);
  });

  test("a notes topic never grants access by prefix, whatever the Gateway lists", () => {
    const cfg = cfgOf();
    // The other agent isn't listed: an agent list of only main, an empty list, an unreadable list
    // (undefined), a removed or renamed agent. Its header still names it.
    for (const ids of [[A], [], undefined, [A, "renamed"]]) {
      for (const room of ["main-notes-finance", "main-notes-finance-notes"]) {
        assert.equal(sees(cfg, A, room, captured(B), ids), false, `${JSON.stringify(ids)} ${room}`);
        assert.equal(sees(cfg, A, room, noteContent(B, "x"), ids), false, `${JSON.stringify(ids)} ${room}`);
        assert.equal(sees(cfg, A, room, "headerless", ids), false, `${JSON.stringify(ids)} ${room}`);
        assert.equal(sees(cfg, A, room, noteContent(A, "mine"), ids), true, `${JSON.stringify(ids)} ${room}`);
      }
    }
    // agentRooms maps the other agent (as the docs suggest) without the Gateway listing it.
    const mapped = cfgOf({ agentRooms: { helper: "main-notes-helper" } });
    for (const ids of [[A], [], undefined]) {
      assert.equal(sees(mapped, A, "main-notes-helper", captured("helper"), ids), false, JSON.stringify(ids));
      assert.equal(sees(mapped, "helper", "main-notes-helper", captured("helper"), ids), true, JSON.stringify(ids));
    }
    assert.match(warning(mapped, [A]), /"helper" and "main"/, "agentRooms agents count without the Gateway listing them");
  });

  test("without the Gateway's agent list, headerless drawers belong to no one", () => {
    const cfg = cfgOf();
    const index = roomIndex(cfg, undefined);
    assert.equal(index.known, false);
    for (const room of ["main", "main-notes", "main-cron"]) {
      assert.equal(sees(cfg, A, room, "headerless", undefined), false, room);
      assert.equal(sees(cfg, A, room, captured(A), undefined), true, room);
    }
    assert.equal(forgetKind(cfg, index.owners(A), "main-notes", undefined), undefined);
    assert.equal(forgetKind(cfg, index.owners(A), "main-notes", captureHeader(noteContent(A, "x"))), "notes");
  });

  test("mapped-room collisions: an agentRooms value inside another agent's notes space or on its default room", () => {
    const helper = cfgOf({ agentRooms: { helper: "main-notes-helper" } });
    assert.equal(sees(helper, A, "main-notes-helper", captured("helper"), [A, "helper"]), false);
    assert.equal(sees(helper, "helper", "main-notes-helper", captured("helper"), [A, "helper"]), true);
    assert.equal(sees(helper, A, "main-notes-helper-notes", "helper's legacy note", [A, "helper"]), false);
    // agentRooms naming another agent's default room is a collision, not sharing.
    const taken = cfgOf({ agentRooms: { other: "main" } });
    assert.equal(sees(taken, A, "main", captured("other"), [A, "other"]), false);
    assert.equal(sees(taken, "other", "main", captured(A), [A, "other"]), false);
    assert.equal(sees(taken, A, "main", captured(A), [A, "other"]), true);
    assert.equal(sees(taken, A, "main", "headerless chunk", [A, "other"]), false);
    assert.match(warning(taken, [A, "other"]), /"main" and "other" \("main"/);
  });

  test("normalized and truncated names that collide are not treated as sharing", () => {
    const spelled = cfgOf({ agentRooms: { a: "Team Room", b: "team-room" } });
    assert.equal(ownerRoom(spelled, "a"), ownerRoom(spelled, "b"));
    assert.equal(sees(spelled, "a", "team-room", captured("b"), ["a", "b"]), false);
    assert.equal(sees(spelled, "a", "team-room", captured("a"), ["a", "b"]), true);
    assert.equal(sees(spelled, "a", "team-room-notes", "legacy note", ["a", "b"]), false);
    const long1 = `${"x".repeat(60)}-one`;
    const long2 = `${"x".repeat(60)}-two`;
    const cut = cfgOf();
    assert.equal(ownerRoom(cut, long1), ownerRoom(cut, long2), "both cut to the same 60 characters");
    assert.equal(sees(cut, long1, ownerRoom(cut, long1), captured(long2), [long1, long2]), false);
    assert.equal(sees(cut, long1, ownerRoom(cut, long1), captured(long1), [long1, long2]), true);
    assert.match(warning(cut, [long1, long2]), /^1 pair/);
  });

  test("legacy notes room: another agent's owner room on it is a collision", () => {
    // Agent "main-notes" owns room main-notes, which is main's legacy notes room after agentRooms.
    const cfg = cfgOf({ agentRooms: { main: "assistant" } });
    const ids = [A, "main-notes"];
    assert.equal(sees(cfg, A, "main-notes", "note from before agentRooms", ids), false);
    assert.equal(sees(cfg, A, "main-notes", captured("main-notes"), ids), false);
    assert.equal(sees(cfg, "main-notes", "main-notes", captured("main-notes"), ids), true);
    assert.equal(sees(cfg, A, "assistant-notes", "current note", ids), true);
  });

  test("shared rooms: overlaps are labelled by origin, so only an identical origin is sharing", () => {
    // 54 + "-one" / "-two": different owner rooms, but both cut to the same 53 characters + "-shared".
    const a = `${"x".repeat(54)}-one`;
    const b = `${"x".repeat(54)}-two`;
    const cut = cfgOf();
    assert.notEqual(ownerRoom(cut, a), ownerRoom(cut, b));
    assert.equal(sharedRoom(cut, a), sharedRoom(cut, b));
    assert.equal(sees(cut, a, sharedRoom(cut, a), captured(b, "shared"), [a, b], { shared: true }), false);
    assert.equal(sees(cut, a, sharedRoom(cut, a), captured(a, "shared"), [a, b], { shared: true }), true);
    // Owner rooms that differ only past character 53: the warning names the shared room they share.
    const [c, d] = [`${"x".repeat(50)}-aaa`, `${"x".repeat(50)}-aab`];
    assert.equal(sharedRoom(cut, c), sharedRoom(cut, d));
    assert.match(warning(cut, [c, d]), new RegExp(`"${sharedRoom(cut, c)}"`));
    // A rule archiveRoom for agent x naming main's default shared room.
    const named = cfgOf({ conversations: [{ match: "agent:x:discord:channel:9", capture: true, recall: true, archiveRoom: "main-shared" }] });
    assert.equal(sharedRoom(named, "x", named.conversations[0]), "main-shared");
    assert.equal(sees(named, A, "main-shared", captured("x", "shared"), [A, "x"], { shared: true }), false);
    assert.match(warning(named, [A, "x"]), /"main" and "x" \("main-shared"\)/);
    // Conversation recall applies the same rule: x's group doesn't read main's shared captures.
    const conv = conversationScope(named, "x", named.conversations[0], () => false, roomIndex(named, [A, "x"]));
    assert.equal(archiveAllowed(conv.archive, WING, "main-shared", captureHeader(captured(A, "shared"))), false);
    assert.equal(archiveAllowed(conv.archive, WING, "main-shared", captureHeader(captured("x", "shared"))), true);
    assert.equal(archiveAllowed(conv.archive, WING, "main-shared", undefined), false, "headerless chunks there are no one's");
    // A rule archiveRoom for agent y naming main's hashed rule room.
    const r1 = { match: "agent:main:discord:channel:1", capture: true, recall: true };
    const hashed = sharedRoom(cfgOf({ conversations: [r1] }), A, r1);
    const copy = cfgOf({ conversations: [r1, { match: "agent:y:discord:channel:2", capture: true, recall: true, archiveRoom: hashed }] });
    assert.equal(sharedRoom(copy, "y", copy.conversations[1]), hashed);
    assert.equal(sees(copy, A, hashed, captured("y", "shared"), [A, "y"], { shared: true }), false);
    assert.equal(sees(copy, "y", hashed, captured(A, "shared"), [A, "y"], { shared: true }), false);
    assert.match(warning(copy, [A, "y"]), /"main" and "y"/);
  });

  test("intentional sharing works as before, but notes are never shared", () => {
    const family = cfgOf({ archiveRoom: "family" });
    assert.equal(warning(family, [A, "wren"]), "");
    assert.equal(sees(family, A, "family", captured("wren"), [A, "wren"]), true, "a shared archiveRoom is shared on purpose");
    assert.equal(sees(family, A, "family-shared", captured("wren", "shared"), [A, "wren"], { shared: true }), true);
    assert.equal(sees(family, A, "family", captured("wren"), [A]), true, "even once wren is gone from the list");
    const team = cfgOf({ agentRooms: { a: "team", b: "team" } });
    const ids = ["a", "b"];
    assert.equal(warning(team, ids), "");
    assert.equal(sees(team, "a", "team", captured("b"), ids), true);
    assert.equal(sees(team, "a", "team-notes", noteContent("b", "b's note"), ids), false, "b's notes stay b's");
    assert.equal(sees(team, "a", "team-notes-x", noteContent("b", "b's note"), ids), false);
    assert.equal(sees(team, "a", "team-notes", "legacy shared note", ids), true, "headerless notes from before stay shared");
    assert.equal(forgetKind(team, roomOwners(team, "a", ids), "team-notes", undefined), undefined, "but no one may forget them");
    const apart = cfgOf({ agentRooms: { wren: "wren-room" } });
    assert.equal(warning(apart, [A, "wren", "helper"]), "");
    for (const room of ["main", "main-notes", "main-heartbeat"]) assert.equal(sees(apart, A, room, "headerless", [A, "wren"]), true, room);
    assert.equal(sees(apart, A, "main-notes-ops", noteContent(A, "x"), [A, "wren"]), true);
    assert.equal(sees(apart, A, "wren-room-notes", noteContent("wren", "x"), [A, "wren"]), false);
  });

  test("model or sender text can't forge the owner header", () => {
    assert.deepEqual(captureHeader(noteContent(A, "x\n[openclaw conversation] agent=other")), { agent: A, source: "note" });
    const forged = captureContent({
      agentId: B,
      source: "private",
      sessionKey: "agent:b:x agent=main",
      channel: "d\nagent=main",
      runId: "r agent=main",
      exchange: { user: "u", assistant: "a" },
    });
    assert.equal(captureHeader(forged).agent, B);
  });

  test("the warning says what still applies when the archive is shared across agents", () => {
    assert.match(roomCollisionWarning(roomIndex(cfgOf(), [A, B]), { shareArchiveAcrossAgents: true }), /There memory_forget use/);
    const many = Array.from({ length: 6 }, (_, i) => `main-notes-t${i}`);
    assert.match(warning(cfgOf(), [A, ...many]), /^6 pairs .*, and 3 more\. /);
  });

  test("schema-max config: lookups stay fast once the index is built", () => {
    const agentRooms = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`agent${i}`, `room${i}`]));
    const conversations = Array.from({ length: 50 }, (_, i) => ({ match: `agent:*:discord:channel:${i}`, capture: true, recall: true }));
    const cfg = cfgOf({ agentRooms, conversations });
    const index = roomIndex(cfg, Array.from({ length: 100 }, (_, i) => `other${i}`));
    archiveScope(cfg, "agent0", index);
    roomCollisionWarning(index);
    const start = performance.now();
    for (let i = 0; i < 100; i++) {
      const id = `agent${i}`;
      const scope = archiveScope(cfg, id, index);
      archiveAllowed(scope, WING, `room${i}-notes-x`, undefined);
      archiveAllowed(scope, WING, `room${i}`, { agent: "agent3", source: "private" });
      forgetKind(cfg, index.owners(id), `room${i}-notes`, undefined);
    }
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 50, `100 scope checks took ${elapsed.toFixed(1)} ms`);
  });
});

describe("room namespaces: every path through the plugin", () => {
  let palace;
  let host;
  const setup = () => {
    const api = createApi({ url: palace.url, apiKey: API_KEY }, host);
    entry.register(api);
    return api;
  };
  const ctxOf = (agentId) => ({
    ...humanCtx,
    agentId,
    sessionKey: `agent:${agentId}:discord:direct:9`,
    memoryAudience: { kind: "owner-private", agentId },
  });
  const tool = (api, name, agentId) => api.tools.get(name)(ctxOf(agentId));
  const put = (id, room, content, extra = {}) => palace.state.drawers.set(id, { wing: WING, room, content, ...extra });
  const deletes = () => palace.toolCalls("mempalace_delete_drawer").map((r) => r.args.drawer_id);
  const ids = (text) => [...text.matchAll(/\(id (drawer_[a-z0-9_]+)\)/g)].map((m) => m[1]);
  const recalled = async (api, agentId) =>
    ids((await tool(api, "memory_recall", agentId).execute("t", { query: "deploy window" })).content[0].text);
  const status = (api) => api.commands.get("mempalace_status").handler({}).text;
  const open = (api, agentId) =>
    api.capabilities[0].providerRuntime.open({ cfg: {}, agentId, context: { authority: { kind: "operator", scopes: ["operator.read"] }, assertCurrent() {} } });
  const get = (provider, id) => provider.get({ reference: { providerId: "mempalace-memory", id } });

  // B's capture and legacy note, A's headed topic note in B's owner room, A's own legacy note.
  const drawers = {
    drawer_b_cap: ["main-notes-finance", captured(B, "private", "B private reply")],
    drawer_b_note: ["main-notes-finance-notes", "B legacy note"],
    drawer_a_topic: ["main-notes-finance", noteContent(A, "A finance note")],
    drawer_a_note: ["main-notes", "A legacy note"],
  };

  before(async () => {
    palace = await startMockPalace();
  });
  after(async () => palace.close());
  beforeEach(async () => {
    await palace.settle();
    host = { config: { agents: { entries: { [A]: {}, [B]: {} } } } };
    palace.state.requests.length = 0;
    palace.state.drawers.clear();
    for (const [id, [room, content]] of Object.entries(drawers)) put(id, room, content);
    palace.state.searchResults = Object.entries(drawers).map(([id, [room, content]], i) => hit(id, WING, 0.05 + i / 100, content, room));
  });

  test("memory_recall and auto-recall: each agent sees only its own drawers", async () => {
    const api = setup();
    assert.deepEqual((await recalled(api, A)).sort(), ["drawer_a_note", "drawer_a_topic"]);
    assert.deepEqual(await recalled(api, B), ["drawer_b_cap"]);
    const auto = await api.hooks.get("before_prompt_build").handler({ prompt: "deploy window decision", messages: [] }, { ...ctxOf(A), toolAuthority });
    assert.match(auto.prependContext, /A finance note/);
    assert.doesNotMatch(auto.prependContext, /B private reply|B legacy note/);
    assert.doesNotMatch(auto.prependContext, /source=note/, "the note header isn't shown");
  });

  test("room names the server returns in another case get the same check", async () => {
    palace.state.searchResults = [
      hit("drawer_b_cap", WING, 0.05, captured(B, "private", "B private reply"), "MAIN-NOTES-FINANCE"),
      hit("drawer_a_topic", WING, 0.06, noteContent(A, "A finance note"), "Main-Notes-Finance"),
    ];
    assert.deepEqual(await recalled(setup(), A), ["drawer_a_topic"]);
  });

  test("provider search and get: the other agent's drawers don't exist", async () => {
    const api = setup();
    const { provider: a } = await open(api, A);
    assert.deepEqual((await a.search({ query: "deploy", maxResults: 10 })).hits.map((h) => h.reference.id).sort(), ["drawer_a_note", "drawer_a_topic"]);
    assert.equal((await get(a, "drawer_b_cap")).status, "not_found");
    assert.equal((await get(a, "drawer_b_note")).status, "not_found");
    assert.equal((await get(a, "drawer_a_topic")).status, "ok");
    const { provider: b } = await open(api, B);
    assert.equal((await get(b, "drawer_a_topic")).status, "not_found");
    assert.equal((await get(b, "drawer_b_cap")).status, "ok");
    // A later chunk carries no header: in an overlapping room it is no one's.
    put("drawer_b_cap_chunk_000001", "main-notes-finance", "…rest of B's reply", { metadata: { parent_drawer_id: "drawer_b_cap", chunk_index: 1 } });
    assert.equal((await get(a, "drawer_b_cap_chunk_000001")).status, "not_found");
    assert.equal((await get(b, "drawer_b_cap_chunk_000001")).status, "not_found");
  });

  test("memory_forget: neither agent removes the other's drawers, by id, chunk id or query", async () => {
    const api = setup();
    const forget = (agentId, params) => tool(api, "memory_forget", agentId).execute("t", params);
    for (const id of ["drawer_b_cap", "drawer_b_note"]) assert.equal((await forget(A, { memoryId: id })).details.action, "refused", id);
    assert.equal((await forget(B, { memoryId: "drawer_a_topic" })).details.action, "refused");
    assert.equal((await forget(B, { memoryId: "drawer_b_note" })).details.action, "refused", "headerless, in main's topic space");
    const listed = await forget(A, { query: "deploy window" });
    assert.deepEqual(listed.details.candidates.map((c) => c.id).sort(), ["drawer_a_note", "drawer_a_topic"]);
    assert.doesNotMatch(listed.content[0].text, /B private reply|B legacy note/);
    // A chunk id stands for its whole drawer, and the whole drawer's header decides.
    put("drawer_a_big", "main-notes-finance", noteContent(A, "A long note"), { chunk_ids: ["drawer_a_big_chunk_000001"] });
    put("drawer_a_big_chunk_000001", "main-notes-finance", "…rest", { metadata: { parent_drawer_id: "drawer_a_big", chunk_index: 1 } });
    assert.equal((await forget(B, { memoryId: "drawer_a_big_chunk_000001" })).details.action, "refused");
    assert.deepEqual(deletes(), []);
    assert.equal((await forget(A, { memoryId: "drawer_a_big_chunk_000001" })).details.id, "drawer_a_big");
    assert.equal((await forget(A, { memoryId: "drawer_a_topic" })).details.action, "deleted");
    assert.equal((await forget(B, { memoryId: "drawer_b_cap" })).details.action, "deleted");
    assert.deepEqual(deletes(), ["drawer_a_big", "drawer_a_topic", "drawer_b_cap"]);
  });

  test("memory_store refuses a room another agent's rooms overlap, and headers what it stores", async () => {
    const api = setup();
    const refused = await tool(api, "memory_store", A).execute("t", { text: "Budget review is quarterly", room: "finance" });
    assert.equal(refused.details.status, "blocked");
    assert.equal(palace.toolCalls("mempalace_add_drawer").length, 0);
    assert.match(status(api), /skipped: room-collision 1/);
    await tool(api, "memory_store", A).execute("t", { text: "Window seat", room: "travel" });
    const call = palace.toolCalls("mempalace_add_drawer")[0].args;
    assert.equal(call.room, "main-notes-travel");
    assert.deepEqual(captureHeader(call.content), { agent: A, source: "note" });
  });

  test("the collision is logged once and shown in status", async () => {
    const api = setup();
    for (let i = 0; i < 3; i++) await recalled(api, A);
    status(api);
    const warns = api.logs.filter(([level, m]) => level === "warn" && /overlapping archive rooms/.test(m));
    assert.equal(warns.length, 1);
    assert.match(status(api), /room collision: 1 pair of agents has overlapping archive rooms: "main" and "main-notes-finance"/);
  });

  test("a live change to the Gateway's agent list rebuilds the room index", async () => {
    host.config.agents.entries = { [A]: {} };
    palace.state.searchResults = [hit("drawer_cron_2", WING, 0.05, "later chunk, no header", "main-cron")];
    const api = setup();
    assert.deepEqual(await recalled(api, A), ["drawer_cron_2"]);
    assert.doesNotMatch(status(api), /room collision/);
    // Agent "main-cron" appears: its owner room is main's cron room.
    host.config.agents.entries = { [A]: {}, "main-cron": {} };
    assert.deepEqual(await recalled(api, A), []);
    assert.match(status(api), /room collision: 1 pair of agents has overlapping archive rooms: "main" and "main-cron"/);
    host.config.agents.entries = { [A]: {} };
    assert.deepEqual(await recalled(api, A), ["drawer_cron_2"]);
  });

  test("an unreadable agent list fails closed and never breaks the plugin", async () => {
    host.config.agents = {
      get entries() {
        throw new Error("roster unavailable");
      },
    };
    const api = setup();
    assert.match(status(api), /mempalace-memory/);
    assert.ok(api.logs.some(([level, m]) => level === "warn" && /could not read the Gateway's agent list \(error\)/.test(m)));
    assert.ok(!api.logs.some(([, m]) => /roster unavailable/.test(m)), "no error text in logs");
  });
});
