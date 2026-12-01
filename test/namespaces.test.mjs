import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import entry from "../dist/index.js";
import { archiveAllowed, archiveScope, forgetScope, ownerRoom, parseConfig, roomCollisions, roomOwners } from "../dist/config.js";
import { captureContent, captureHeader, noteContent } from "../dist/policy.js";
import { API_KEY, createApi, hit, humanCtx, startMockPalace, toolAuthority } from "./helpers.mjs";

// Agents whose archive rooms overlap: every room of `main-notes-finance` starts with `main-notes-`,
// main's notes-topic prefix (ClawHub MCP07 against 2.0.0-beta.2).
const A = "main";
const B = "main-notes-finance";
const WING = "openclaw_conversations";
const base = { url: "https://p.example/mcp", apiKey: "k" };
const cfgOf = (extra = {}, agentIds = [A, B]) => ({ ...parseConfig({ ...base, ...extra }), agentIds });

const captured = (agentId, reply = "We chose Tuesdays.") =>
  captureContent({
    agentId,
    source: "private",
    sessionKey: `agent:${agentId}:discord:direct:1`,
    runId: "r1",
    exchange: { user: "What did we decide about the deploy window?", assistant: reply },
  });
/** Whether `agentId` may see a drawer with this text in this room (owner-private recall and reads). */
const sees = (cfg, agentId, room, text) => archiveAllowed(archiveScope(cfg, agentId, { shared: false }), WING, room, captureHeader(text)?.agent);

describe("room namespaces: overlapping agents fail closed", () => {
  test("main and main-notes-finance without agentRooms: neither sees the other's captures or notes", () => {
    const cfg = cfgOf();
    // B's owner room is also main's notes topic "finance"; B's notes room is main's topic "finance-notes".
    for (const room of ["main-notes-finance", "main-notes-finance-cron", "main-notes-finance-notes", "main-notes-finance-notes-tax"]) {
      assert.equal(sees(cfg, A, room, captured(B)), false, `A can't see B's capture in ${room}`);
      assert.equal(sees(cfg, A, room, noteContent(B, "B's note")), false, `A can't see B's note in ${room}`);
      assert.equal(sees(cfg, A, room, "legacy headerless note"), false, `nobody owns headerless drawers in ${room}`);
      assert.equal(sees(cfg, B, room, "legacy headerless note"), false, `nobody owns headerless drawers in ${room}`);
    }
    assert.equal(sees(cfg, A, "main-notes-finance", noteContent(A, "A's finance topic note")), true, "A's own headed note");
    assert.equal(sees(cfg, B, "main-notes-finance", noteContent(A, "A's finance topic note")), false, "B can't see A's note");
    assert.equal(sees(cfg, B, "main-notes-finance", captured(B)), true, "B keeps its own headed captures");
    assert.equal(sees(cfg, B, "main-notes-finance-notes", noteContent(B, "x")), true, "B keeps its own headed notes");
    // Rooms only one agent claims behave as before, headerless included.
    for (const room of ["main", "main-notes", "main-notes-travel", "main-cron"]) assert.equal(sees(cfg, A, room, "legacy note"), true, room);
    assert.equal(sees(cfg, B, "main-notes", noteContent(B, "x")), false, "never A's rooms");
  });

  test("the forget scope uses the same rule, and a headerless drawer in a claimed room is never forgettable", () => {
    const cfg = cfgOf();
    const scope = forgetScope(cfg, A);
    assert.equal(archiveAllowed(scope, WING, "main-notes-finance", B), false);
    assert.equal(archiveAllowed(scope, WING, "main-notes-finance", undefined), false);
    assert.equal(archiveAllowed(scope, WING, "main-notes-finance", A), true);
    assert.equal(roomOwners(cfg, A).claimedByOthers("main-notes-finance-notes"), true);
    assert.equal(roomOwners(cfg, A).claimedByOthers("main-notes-travel"), false);
  });

  test("collisions are found among Gateway agents that use default rooms, and named in a warning", () => {
    const lines = roomCollisions(cfgOf());
    assert.equal(lines.length, 1);
    assert.match(lines[0], /agents "main" and "main-notes-finance" have overlapping archive rooms \("main-notes-\*" \/ "main-notes-finance"/);
    // Without the Gateway's agent list the plugin knows only agentRooms agents: no warning.
    assert.deepEqual(roomCollisions(parseConfig(base)), []);
  });

  test("mapped-room collisions: an agentRooms value inside another agent's notes space or on its default room", () => {
    const helper = cfgOf({ agentRooms: { helper: "main-notes-helper" } }, [A, "helper"]);
    assert.equal(sees(helper, A, "main-notes-helper", captured("helper")), false);
    assert.equal(sees(helper, "helper", "main-notes-helper", captured("helper")), true);
    assert.equal(sees(helper, A, "main-notes-helper-notes", "helper's legacy note"), false);
    assert.equal(roomCollisions(helper).length, 1);
    // agentRooms naming another agent's default room is a collision, not sharing.
    const squat = cfgOf({ agentRooms: { other: "main" } }, [A, "other"]);
    assert.equal(sees(squat, A, "main", captured("other")), false);
    assert.equal(sees(squat, "other", "main", captured(A)), false);
    assert.equal(sees(squat, A, "main", captured(A)), true);
    assert.equal(sees(squat, A, "main-notes", "legacy note"), false);
  });

  test("normalized and truncated names that collide are not treated as sharing", () => {
    const spelled = cfgOf({ agentRooms: { a: "Team Room", b: "team-room" } }, ["a", "b"]);
    assert.equal(ownerRoom(spelled, "a"), ownerRoom(spelled, "b"));
    assert.equal(sees(spelled, "a", "team-room", captured("b")), false);
    assert.equal(sees(spelled, "a", "team-room", captured("a")), true);
    assert.equal(sees(spelled, "a", "team-room-notes", "legacy note"), false);
    assert.equal(roomCollisions(spelled).length, 1);
    const long1 = `${"x".repeat(60)}-one`;
    const long2 = `${"x".repeat(60)}-two`;
    const cut = cfgOf({}, [long1, long2]);
    assert.equal(ownerRoom(cut, long1), ownerRoom(cut, long2), "both cut to the same 60 characters");
    assert.equal(sees(cut, long1, ownerRoom(cut, long1), captured(long2)), false);
    assert.equal(sees(cut, long1, ownerRoom(cut, long1), captured(long1)), true);
    assert.equal(roomCollisions(cut).length, 1);
  });

  test("legacy notes and shared rooms: another agent's room on either is a collision", () => {
    // Agent "main-notes" owns room main-notes, which is main's (legacy, after agentRooms) notes room.
    const legacy = cfgOf({ agentRooms: { main: "assistant" } }, [A, "main-notes"]);
    assert.equal(sees(legacy, A, "main-notes", "note from before agentRooms"), false);
    assert.equal(sees(legacy, A, "main-notes", captured("main-notes")), false);
    assert.equal(sees(legacy, "main-notes", "main-notes", captured("main-notes")), true);
    assert.equal(sees(legacy, A, "assistant-notes", "current note"), true);
    // Agent "main-shared" owns main's shared room; main's shared-inclusive recall still skips its turns.
    const shared = cfgOf({}, [A, "main-shared"]);
    const scope = archiveScope(shared, A, { shared: true });
    assert.equal(archiveAllowed(scope, WING, "main-shared", "main-shared"), false);
    assert.equal(archiveAllowed(scope, WING, "main-shared", undefined), false);
  });

  test("intentional sharing and agents that don't overlap work exactly as before", () => {
    const family = cfgOf({ archiveRoom: "family" }, [A, "wren"]);
    assert.deepEqual(roomCollisions(family), []);
    assert.equal(sees(family, A, "family", captured("wren")), true, "a shared archiveRoom is shared on purpose");
    assert.equal(sees(family, A, "main-notes", "headerless note"), true);
    const team = cfgOf({ agentRooms: { a: "team", b: "team" } }, ["a", "b"]);
    assert.deepEqual(roomCollisions(team), []);
    assert.equal(sees(team, "a", "team-notes-x", "headerless note"), true, "one agentRooms room for both is sharing");
    assert.equal(roomOwners(team, "a").claimedByOthers("team-notes-x"), true, "but forget needs a header there");
    const apart = cfgOf({ agentRooms: { wren: "wren-room" } }, [A, "wren", "helper"]);
    assert.deepEqual(roomCollisions(apart), []);
    for (const room of ["main", "main-notes", "main-notes-ops", "main-heartbeat"]) assert.equal(sees(apart, A, room, "headerless"), true, room);
    assert.equal(sees(apart, A, "wren-room-notes", noteContent("wren", "x")), false);
  });
});

describe("room namespaces: every path through the plugin", () => {
  let palace;
  const host = { config: { agents: { list: [{ id: A }, { id: B }] } } };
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
  const put = (id, room, content) => palace.state.drawers.set(id, { wing: WING, room, content });
  const deletes = () => palace.toolCalls("mempalace_delete_drawer").map((r) => r.args.drawer_id);
  const ids = (text) => [...text.matchAll(/\(id (drawer_[a-z0-9_]+)\)/g)].map((m) => m[1]);

  // B's capture and legacy note, A's headed topic note in B's owner room, A's own legacy note.
  const drawers = {
    drawer_b_cap: ["main-notes-finance", captured(B, "B private reply")],
    drawer_b_note: ["main-notes-finance-notes", "B legacy note"],
    drawer_a_topic: ["main-notes-finance", noteContent(A, "A finance note")],
    drawer_a_note: ["main-notes", "A legacy note"],
  };

  before(async () => {
    palace = await startMockPalace();
  });
  after(async () => palace.close());
  beforeEach(() => {
    palace.state.requests.length = 0;
    palace.state.drawers.clear();
    for (const [id, [room, content]] of Object.entries(drawers)) put(id, room, content);
    palace.state.searchResults = Object.entries(drawers).map(([id, [room, content]], i) => hit(id, WING, 0.05 + i / 100, content, room));
  });

  test("memory_recall and auto-recall: each agent sees only its own drawers", async () => {
    const api = setup();
    const recalled = async (agentId) => ids((await tool(api, "memory_recall", agentId).execute("t", { query: "deploy window" })).content[0].text);
    assert.deepEqual((await recalled(A)).sort(), ["drawer_a_note", "drawer_a_topic"]);
    assert.deepEqual(await recalled(B), ["drawer_b_cap"]);
    const auto = await api.hooks.get("before_prompt_build").handler({ prompt: "deploy window decision", messages: [] }, { ...ctxOf(A), toolAuthority });
    assert.match(auto.prependContext, /A finance note/);
    assert.doesNotMatch(auto.prependContext, /B private reply|B legacy note/);
  });

  test("provider search and get: the other agent's drawers don't exist", async () => {
    const api = setup();
    const open = (agentId) =>
      api.capabilities[0].providerRuntime.open({ cfg: {}, agentId, context: { authority: { kind: "operator", scopes: ["operator.read"] }, assertCurrent() {} } });
    const { provider: a } = await open(A);
    assert.deepEqual((await a.search({ query: "deploy", maxResults: 10 })).hits.map((h) => h.reference.id).sort(), ["drawer_a_note", "drawer_a_topic"]);
    const get = (p, id) => p.get({ reference: { providerId: "mempalace-memory", id } });
    assert.equal((await get(a, "drawer_b_cap")).status, "not_found");
    assert.equal((await get(a, "drawer_b_note")).status, "not_found");
    assert.equal((await get(a, "drawer_a_topic")).status, "ok");
    const { provider: b } = await open(B);
    assert.equal((await get(b, "drawer_a_topic")).status, "not_found");
    assert.equal((await get(b, "drawer_b_cap")).status, "ok");
  });

  test("memory_forget: neither agent deletes the other's drawers, by id or by query", async () => {
    const api = setup();
    const forget = (agentId, params) => tool(api, "memory_forget", agentId).execute("t", params);
    for (const id of ["drawer_b_cap", "drawer_b_note"]) assert.equal((await forget(A, { memoryId: id })).details.action, "refused", id);
    assert.equal((await forget(B, { memoryId: "drawer_a_topic" })).details.action, "refused");
    assert.equal((await forget(B, { memoryId: "drawer_b_note" })).details.action, "refused", "headerless, and main's prefix claims it");
    const listed = await forget(A, { query: "deploy window" });
    assert.deepEqual(listed.details.candidates.map((c) => c.id).sort(), ["drawer_a_note", "drawer_a_topic"]);
    assert.doesNotMatch(listed.content[0].text, /B private reply|B legacy note/);
    assert.deepEqual(deletes(), []);
    assert.equal((await forget(A, { memoryId: "drawer_a_topic" })).details.action, "deleted");
    assert.equal((await forget(B, { memoryId: "drawer_b_cap" })).details.action, "deleted");
    assert.deepEqual(deletes(), ["drawer_a_topic", "drawer_b_cap"]);
  });

  test("memory_store writes an owner header, and status names the collision", async () => {
    const api = setup();
    await tool(api, "memory_store", A).execute("t", { text: "Budget review is quarterly", room: "finance" });
    const call = palace.toolCalls("mempalace_add_drawer")[0].args;
    assert.equal(call.room, "main-notes-finance");
    assert.deepEqual(captureHeader(call.content), { agent: A, source: "note" });
    const text = api.commands.get("mempalace_status").handler({}).text;
    assert.match(text, /room collision: agents "main" and "main-notes-finance" have overlapping archive rooms/);
    assert.ok(api.logs.some(([level, m]) => level === "warn" && /overlapping archive rooms/.test(m)));
  });
});
