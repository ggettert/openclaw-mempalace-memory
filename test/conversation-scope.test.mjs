// Shared-conversation recall scope: a conversation whose rule grants recall reads only its rule's own
// archive room and its rule's own recallWings, never the owner's private memory, another rule's room
// or the global recallWings, whatever shareArchiveAcrossAgents says. Attribution is by room only.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import entry from "../dist/index.js";
import { parseConfig, roomIndex, sharedRoom } from "../dist/config.js";
import { conversationScope, hitInScope } from "../dist/palace.js";
import { noteContent } from "../dist/policy.js";
import { API_KEY, createApi, hit, humanCtx, startMockPalace, toolAuthority, turn } from "./helpers.mjs";

const ARCHIVE = "openclaw_conversations";
const A = "agent:main:discord:channel:111";
const B = "agent:main:discord:channel:222";
// A thread under A: auto-recall drops the current session's own archived turns, so the recalling
// session differs from the one the captures came from.
const A_THREAD = `${A}:thread:9`;
const OWNER_DM = humanCtx.sessionKey;

let palace;
before(async () => {
  palace = await startMockPalace();
});
after(async () => palace.close());
beforeEach(async () => {
  await palace.settle();
  palace.state.requests.length = 0;
  palace.state.ignoreSearchFilters = false;
  palace.state.toolDelays = {};
});

const header = (fields) => `[openclaw conversation] ${fields}`;
const shared = (agent, session) => header(`agent=${agent} source=shared session=${session} run=r1 channel=discord`);
const priv = (agent = "main", extra = "") => header(`agent=${agent} source=private session=agent:${agent}:discord:direct:1 run=r0 channel=discord${extra}`);

/** A long drawer as search returns it: `<id>_chunk_000000` (with the header, if any) and a header-less tail. */
function chunked(id, room, head, label, { wing = ARCHIVE, distance = 0.08 } = {}) {
  const first = `${head ? `${head}\n\n` : ""}User: ${label} deploy talk`;
  return [hit(`${id}_chunk_000000`, wing, distance, first, room), hit(`${id}_chunk_000001`, wing, distance, `${label} later chunk about deploy`, room)];
}

/** One drawer of every kind; `roomA` / `roomB` are where conversations A and B capture to. */
function seed({ roomA, roomB }) {
  return [
    ...chunked("drawer_owner", "main", priv(), "owner private"),
    hit("drawer_notes", ARCHIVE, 0.06, "owner note about deploy", "main-notes"),
    hit("drawer_topic", ARCHIVE, 0.06, noteContent("main", "owner topic note about deploy"), "main-notes-travel"),
    ...chunked("drawer_cron", "main-cron", priv("main", " automation=cron"), "cron report"),
    ...chunked("drawer_old", "main-shared", shared("main", A), "old default room"),
    ...chunked("drawer_a", roomA, shared("main", A), "conversation A"),
    ...chunked("drawer_b", roomB, shared("main", B), "conversation B"),
    hit("drawer_family", "family", 0.1, "private family deploy plans"),
    hit("drawer_decisions", "decisions", 0.1, "decisions wing deploy entry"),
    hit("drawer_projects", "projects", 0.1, "projects wing deploy entry"),
  ];
}
const OWN_A = ["drawer_a_chunk_000000", "drawer_a_chunk_000001"];
const OWN_B = ["drawer_b_chunk_000000", "drawer_b_chunk_000001"];

const ctxFor = (sessionKey, runId = "run-a") => ({
  ...humanCtx,
  runId,
  sessionKey,
  memoryAudience: { kind: "conversation", agentId: "main", sessionKey, sessionId: "c1" },
});
const config = (extra) => ({ url: palace.url, apiKey: API_KEY, recallLimit: 10, ...extra });
const setup = (extra, runtime) => {
  const api = createApi(config(extra), runtime ? { config: runtime } : {});
  entry.register(api);
  return api;
};
const autoRecall = async (api, ctx) =>
  (await api.hooks.get("before_prompt_build").handler({ prompt: "what did we say about the deploy", messages: [] }, { ...ctx, toolAuthority }))
    ?.prependContext ?? "";
const toolFor = (api, ctx) => api.tools.get("memory_recall")({ agentId: "main", sessionKey: ctx.sessionKey, memoryAudience: ctx.memoryAudience });
const toolRecall = async (api, ctx, params = {}) => toolFor(api, ctx).execute("t", { query: "deploy", limit: 10, ...params });
const ids = (res) => (res.details.memories ?? []).map((m) => m.id).sort();
const status = (api) => api.commands.get("mempalace_status").handler({}).text;
// Every drawer id an auto-recall block names (the prompt shows text, so map text back to ids).
const recalledIds = (text, all) => all.filter((h) => text.includes(h.text.split("\n").at(-1))).map((h) => h.drawer_id).sort();
const searches = () => palace.toolCalls("mempalace_search").map((c) => c.args);

/** Both read paths must return exactly `expected` for a conversation session. */
async function assertRecall(api, all, expected, label, session = A_THREAD) {
  const ctx = ctxFor(session);
  const text = await autoRecall(api, ctx);
  assert.deepEqual(recalledIds(text, all), [...expected].sort(), `${label}: auto-recall`);
  const res = await toolRecall(api, ctx);
  assert.deepEqual(ids(res), [...expected].sort(), `${label}: memory_recall`);
}

const ruleA = (extra = {}) => ({ match: `${A}:**`, recall: true, capture: true, ...extra });
const ruleB = (extra = {}) => ({ match: B, recall: true, capture: true, ...extra });
// Derived rule rooms: `<owner room>-<hash8 of the lowercased match>-shared`.
const RA = sharedRoom({}, "main", ruleA());
const RB = sharedRoom({}, "main", ruleB());

describe("shared-conversation recall scope", () => {
  test("rules without archiveRoom get distinct derived rooms; the hash ignores case", () => {
    assert.match(RA, /^main-[0-9a-f]{8}-shared$/);
    assert.match(RB, /^main-[0-9a-f]{8}-shared$/);
    assert.notEqual(RA, RB);
    assert.equal(sharedRoom({}, "main", { match: `${A.toUpperCase()}:**` }), RA);
    assert.equal(sharedRoom({}, "main", { match: "x", archiveRoom: "Team-A" }), "team-a");
  });

  for (const shareArchiveAcrossAgents of [false, true]) {
    const label = `shareArchiveAcrossAgents: ${shareArchiveAcrossAgents}`;

    test(`own captures (every chunk) + allowed wing, nothing else (${label})`, async () => {
      const all = seed({ roomA: "team-a", roomB: "team-b" });
      palace.state.searchResults = all;
      const api = setup({
        shareArchiveAcrossAgents,
        // The global allow list would include the private wings; it must not reach the rule.
        recallWings: ["family", "decisions", "projects", ARCHIVE],
        conversations: [
          ruleA({ archiveRoom: "team-a", recallWings: [ARCHIVE, "projects"] }),
          ruleB({ archiveRoom: "team-b", recallWings: [ARCHIVE, "family"] }),
        ],
      });
      await assertRecall(api, all, [...OWN_A, "drawer_projects"], label);

      // Narrowed on the server too: archive searches always carry A's room (never wing-wide).
      const calls = searches();
      assert.ok(calls.length > 0);
      for (const args of calls) {
        assert.ok(["projects", ARCHIVE].includes(args.wing), `wing ${args.wing}`);
        if (args.wing === ARCHIVE) assert.equal(args.room, "team-a");
      }

      // An explicit wing outside the rule's list is refused; the archive wing gives A's own only.
      const ctx = ctxFor(A_THREAD);
      assert.equal((await toolRecall(api, ctx, { wing: "family" })).details.error, "wing-out-of-scope");
      assert.equal((await toolRecall(api, ctx, { wing: "decisions" })).details.error, "wing-out-of-scope");
      assert.deepEqual(ids(await toolRecall(api, ctx, { wing: ARCHIVE })), OWN_A);
    });

    test(`derived rooms: each rule reads its own, never the old <owner>-shared room (${label})`, async () => {
      const all = seed({ roomA: RA, roomB: RB });
      palace.state.searchResults = all;
      const api = setup({ shareArchiveAcrossAgents, conversations: [ruleA({ recallWings: [ARCHIVE, "projects"] }), ruleB()] });
      await assertRecall(api, all, [...OWN_A, "drawer_projects"], label);
      // B's rule matches only its own session, whose turns auto-recall leaves out: check the tool.
      assert.deepEqual(ids(await toolRecall(api, ctxFor(B))), OWN_B);
    });

    test(`a rule without recallWings recalls only its own captures (${label})`, async () => {
      const all = seed({ roomA: RA, roomB: "team-b" });
      palace.state.searchResults = all;
      const api = setup({
        shareArchiveAcrossAgents,
        recallWings: ["family", "decisions", "projects"],
        conversations: [ruleA(), ruleB({ archiveRoom: "team-b" })],
      });
      await assertRecall(api, all, OWN_A, label);
      assert.ok(searches().every((args) => args.wing === ARCHIVE && args.room === RA), "only A's room is searched");
    });
  }

  test("a recall-only rule (no capture) without recallWings searches nothing", async () => {
    palace.state.searchResults = seed({ roomA: RA, roomB: "team-b" });
    const api = setup({ conversations: [{ match: `${A}:**`, recall: true }] });
    assert.equal(await autoRecall(api, ctxFor(A_THREAD)), "");
    assert.deepEqual(ids(await toolRecall(api, ctxFor(A_THREAD))), []);
    assert.equal(searches().length, 0);
  });

  test("a rule whose recallWings leave out the archive wing gets no captures", async () => {
    const all = seed({ roomA: RA, roomB: "team-b" });
    palace.state.searchResults = all;
    const api = setup({ conversations: [ruleA({ recallWings: ["projects"] })] });
    await assertRecall(api, all, ["drawer_projects"], "projects only");
  });

  test("wildcard recallWings covering the archive wing grant only the rule's own room", async () => {
    for (const ignoreSearchFilters of [false, true]) {
      const all = seed({ roomA: RA, roomB: RB });
      palace.state.searchResults = all;
      palace.state.ignoreSearchFilters = ignoreSearchFilters;
      const api = setup({ shareArchiveAcrossAgents: true, conversations: [ruleA({ recallWings: ["openclaw*", "proj*"] }), ruleB()] });
      await assertRecall(api, all, [...OWN_A, "drawer_projects"], `wildcard, unfiltered ${ignoreSearchFilters}`);
    }
  });

  test("excludeWings still wins over a rule's recallWings", async () => {
    const all = seed({ roomA: RA, roomB: "team-b" });
    palace.state.searchResults = all;
    const api = setup({ excludeWings: ["projects"], conversations: [ruleA({ recallWings: [ARCHIVE, "projects"] })] });
    await assertRecall(api, all, OWN_A, "excluded");
  });

  test("a server that ignores the wing/room filter still can't widen the scope", async () => {
    for (const shareArchiveAcrossAgents of [false, true]) {
      const all = seed({ roomA: "team-a", roomB: "team-b" });
      // The mock still applies each call's limit: put the in-scope hits first so it can't cut them.
      const want = [...OWN_A, "drawer_projects"];
      palace.state.searchResults = [...all.filter((h) => want.includes(h.drawer_id)), ...all.filter((h) => !want.includes(h.drawer_id))];
      palace.state.ignoreSearchFilters = true;
      const api = setup({
        shareArchiveAcrossAgents,
        conversations: [ruleA({ archiveRoom: "team-a", recallWings: [ARCHIVE, "projects"] }), ruleB({ archiveRoom: "team-b" })],
      });
      await assertRecall(api, all, [...OWN_A, "drawer_projects"], `unfiltered, share ${shareArchiveAcrossAgents}`);
    }
  });

  describe("an archiveRoom that is another agent's private room (reserved)", () => {
    // Agent `ops` is listed in the Gateway config but has no agentRooms entry.
    const runtime = { agents: { list: [{ id: "main" }, { id: "ops" }] } };
    for (const archiveRoom of ["ops", "ops-notes", "ops-notes-travel", "ops-cron", "main-cron", "main-notes-travel"]) {
      test(`archiveRoom "${archiveRoom}": never read, never written`, async () => {
        const all = [
          ...chunked("drawer_private", archiveRoom, priv(archiveRoom.split("-")[0]), "private DM"),
          hit("drawer_note", ARCHIVE, 0.05, "private salary note about deploy", archiveRoom),
        ];
        palace.state.searchResults = all;
        palace.state.ignoreSearchFilters = true;
        const api = setup({ conversations: [ruleA({ archiveRoom, recallWings: [ARCHIVE] })] }, runtime);
        await assertRecall(api, all, [], archiveRoom);
        await api.hooks.get("agent_end").handler({ runId: "run-g", messages: turn(), success: true }, ctxFor(A_THREAD, "run-g"));
        api.services[0].start();
        await api.services[0].stop();
        assert.equal(palace.toolCalls("mempalace_add_drawer").length, 0);
        assert.match(status(api), /room-collision 1/);
        assert.ok(api.logs.some(([level, m]) => level === "warn" && /conversations\[0\] archives to an agent's private room/.test(m)));
      });
    }
  });

  test("an archiveRoom naming the owner room or the old <owner>-shared room never reads main-shared", async () => {
    for (const archiveRoom of ["main", "MAIN", "main-shared"]) {
      const cfg = parseConfig(config({ conversations: [ruleA({ archiveRoom })] }));
      assert.deepEqual([...conversationScope(cfg, "main", cfg.conversations[0], () => false, roomIndex(cfg, ["main"])).archive.rooms], [RA], archiveRoom);
      const all = [...chunked("drawer_old", "main-shared", shared("main", B), "old default room"), ...chunked("drawer_a", RA, shared("main", A), "conversation A")];
      palace.state.searchResults = all;
      palace.state.ignoreSearchFilters = true;
      await assertRecall(setup({ conversations: [ruleA({ archiveRoom, recallWings: [ARCHIVE] })] }), all, OWN_A, archiveRoom);
    }
  });

  test("agent:* rules: an explicit archiveRoom is shared by the agents it matches; derived rooms aren't", async () => {
    const wren = (room) => chunked("drawer_wren", room, shared("wren", "agent:wren:discord:channel:111"), "wren in A");
    const any = (extra) => ({ match: "agent:*:discord:channel:111:**", recall: true, capture: true, recallWings: [ARCHIVE], ...extra });
    let all = [...wren("team"), ...chunked("drawer_a", "team", shared("main", A), "conversation A")];
    palace.state.searchResults = all;
    await assertRecall(setup({ conversations: [any({ archiveRoom: "team" })] }), all, [...OWN_A, "drawer_wren_chunk_000000", "drawer_wren_chunk_000001"], "explicit");
    const own = sharedRoom({}, "main", any());
    all = [...wren(sharedRoom({}, "wren", any())), ...chunked("drawer_a", own, shared("main", A), "conversation A")];
    palace.state.searchResults = all;
    palace.state.ignoreSearchFilters = true;
    await assertRecall(setup({ conversations: [any()] }), all, OWN_A, "derived");
  });

  test("a rule changed while the palace answered is re-checked against the live config", async () => {
    const all = seed({ roomA: RA, roomB: "team-b" });
    palace.state.searchResults = all;
    palace.state.toolDelays = { mempalace_search: 80 };
    const api = setup({ conversations: [ruleA({ recallWings: [ARCHIVE, "projects"] })] });
    const ctx = ctxFor(A_THREAD);
    const reset = () => (api.pluginConfig = config({ conversations: [ruleA({ recallWings: [ARCHIVE, "projects"] })] }));
    const edit = (rules) => setTimeout(() => (api.pluginConfig = config({ conversations: rules })), 20);

    // Same rule, narrower wings: the projects hit is dropped by the live re-check.
    edit([ruleA({ recallWings: [ARCHIVE] })]);
    assert.deepEqual(recalledIds(await autoRecall(api, ctx), all), OWN_A);
    reset();
    const t = toolFor(api, ctx);
    edit([ruleA({ recallWings: [ARCHIVE] })]);
    assert.deepEqual(ids(await t.execute("t", { query: "deploy", limit: 10 })), OWN_A);

    // Another rule now matches the session: nothing recalled at all.
    reset();
    edit([{ match: `${A}:thread:*`, recall: true, recallWings: ["projects"] }]);
    assert.equal(await autoRecall(api, ctx), "");
    reset();
    const t2 = toolFor(api, ctx);
    edit([{ match: `${A}:thread:*`, recall: true, recallWings: ["projects"] }]);
    assert.equal((await t2.execute("t", { query: "deploy", limit: 10 })).details.error, "scope-changed");
    assert.match(status(api), /skipped: .*scope-changed 4/);
  });

  test("an owner room over 53 characters: the hash survives the cut; the group reads that room only", async () => {
    const long = "x".repeat(58);
    const cfg = parseConfig(config({ agentRooms: { main: long }, conversations: [ruleA()] }));
    const room = sharedRoom(cfg, "main", cfg.conversations[0]);
    assert.equal(room, `${"x".repeat(44)}${RA.slice("main".length)}`);
    assert.equal(room.length, 60);
    const all = [
      ...chunked("drawer_a", room, shared("main", A), "conversation A"),
      // The owner's shared rooms (cut and the uncut pre-alpha.5 one) aren't the group's.
      ...chunked("drawer_cut", `${"x".repeat(53)}-shared`, shared("main", A), "cut default"),
      ...chunked("drawer_legacy", `${long}-shared`, shared("main", A), "legacy A"),
      ...chunked("drawer_owner", long, priv(), "owner private"),
    ];
    palace.state.searchResults = all;
    palace.state.ignoreSearchFilters = true;
    const api = setup({ agentRooms: { main: long }, conversations: [ruleA({ recallWings: [ARCHIVE] })] });
    await assertRecall(api, all, OWN_A, "long owner room");
  });

  test("the per-hit check rejects every out-of-scope drawer on its own", () => {
    const cfg = parseConfig({
      url: "https://p.example/mcp",
      apiKey: "k",
      shareArchiveAcrossAgents: true,
      recallWings: ["family"],
      conversations: [ruleA({ archiveRoom: "team-a", recallWings: [ARCHIVE, "projects"] }), ruleB({ archiveRoom: "team-b" })],
    });
    const none = () => false;
    const scope = conversationScope(cfg, "main", cfg.conversations[0], none, roomIndex(cfg, ["main"]));
    const all = seed({ roomA: "team-a", roomB: "team-b" });
    const check = (h) => hitInScope(scope, { id: h.drawer_id, wing: h.wing, room: h.room, text: h.text });
    assert.deepEqual(all.filter(check).map((h) => h.drawer_id).sort(), [...OWN_A, "drawer_projects"]);
    const raw = (room, wing = ARCHIVE) => hitInScope(scope, { id: "drawer_z", wing, room, text: "x" });
    assert.equal(raw("TEAM-A"), true, "rooms compare without case, like the archive filter");
    assert.equal(raw("team-a", "OpenClaw-Conversations"), true, "wings compare canonically");
    assert.equal(raw("team-b"), false);
    assert.equal(raw("x", "family"), false, "global recallWings never applies");
    // A rule that doesn't capture, or whose room is reserved, has no archive room at all.
    for (const s of [conversationScope(cfg, "main", { ...cfg.conversations[0], capture: false }, none, roomIndex(cfg, ["main"])), conversationScope(cfg, "main", cfg.conversations[0], () => true, roomIndex(cfg, ["main"]))]) {
      assert.equal(s.archive.rooms.size, 0);
      assert.equal(hitInScope(s, { id: "drawer_z", wing: ARCHIVE, room: "team-a", text: "x" }), false);
    }
  });

  for (const shareArchiveAcrossAgents of [false, true]) {
    test(`owner-private recall is unchanged and hides the derived rooms (share ${shareArchiveAcrossAgents})`, async () => {
      // Header-less tails in the derived rooms are recognised as shared by their room alone.
      const all = seed({ roomA: RA, roomB: "team-b" }).map((h) => ({ ...h, text: h.text.replace(/^\[openclaw conversation\][^\n]*\n\n/, "") }));
      palace.state.searchResults = all;
      const owner = { agentId: "main", sessionKey: OWNER_DM, memoryAudience: humanCtx.memoryAudience };
      const rules = [ruleA(), ruleB({ archiveRoom: "team-b" })];
      const res = await setup({ shareArchiveAcrossAgents, conversations: rules }).tools.get("memory_recall")(owner).execute("t", { query: "deploy", limit: 10 });
      const ownerOnly = [
        "drawer_cron_chunk_000000", "drawer_cron_chunk_000001", "drawer_decisions", "drawer_family", "drawer_notes",
        "drawer_owner_chunk_000000", "drawer_owner_chunk_000001", "drawer_projects",
        // A headerless note in a topic room has no provable owner while the archive is per agent.
        ...(shareArchiveAcrossAgents ? ["drawer_topic"] : []),
      ];
      assert.deepEqual(ids(res), ownerOnly);
      // memory_recall returns at most 10: keep the shared drawers and one note.
      palace.state.searchResults = all.filter((h) => !ownerOnly.includes(h.drawer_id) || h.drawer_id === "drawer_notes");
      const withShared = await setup({ shareArchiveAcrossAgents, recallSharedInPrivate: true, conversations: rules })
        .tools.get("memory_recall")(owner).execute("t", { query: "deploy", limit: 10 });
      const sharedIds = withShared.details.memories.filter((m) => m.shared).map((m) => m.id).sort();
      assert.deepEqual(sharedIds, [...OWN_A, ...OWN_B, "drawer_old_chunk_000000", "drawer_old_chunk_000001"]);
      assert.deepEqual(ids(withShared).filter((id) => !sharedIds.includes(id)), ["drawer_notes"]);
    });
  }
});
