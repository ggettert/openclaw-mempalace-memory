// Room-level recall scope (#40) and readable derived room names (#76).
//
// recallRooms narrows a conversation rule's recallWings to listed rooms; memory_recall's room, since
// and before only narrow the turn's scope. None of them may widen what a conversation (or the owner)
// can recall: owner-private rooms, other conversations' rooms, other agents' rooms, wings outside the
// rule and excludeWings stay out whatever the arguments or the server's filtering do.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import entry from "../dist/index.js";
import { MAX_ROOM_LENGTH, isSharedRoom, parseConfig, recallRoomWarnings, roomIndexKey, sharedRoom } from "../dist/config.js";
import { parseDateBound } from "../dist/palace.js";
import { API_KEY, createApi, hit, humanCtx, startMockPalace, toolAuthority, turn } from "./helpers.mjs";

const ARCHIVE = "openclaw_conversations";
const A = "agent:main:discord:channel:111";
const B = "agent:main:discord:channel:222";
const A_THREAD = `${A}:thread:9`;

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
  palace.state.drawers.clear();
});

const header = (fields) => `[openclaw conversation] ${fields}`;
const shared = (agent, session) => header(`agent=${agent} source=shared session=${session} run=r1 channel=discord`);
const priv = (agent = "main") => header(`agent=${agent} source=private session=agent:${agent}:discord:direct:1 run=r0 channel=discord`);
const dated = (h, filedAt) => ({ ...h, filed_at: filedAt });

const ruleA = (extra = {}) => ({ match: `${A}:**`, recall: true, capture: true, ...extra });
const ruleB = (extra = {}) => ({ match: B, recall: true, capture: true, ...extra });
const RA = sharedRoom({}, "main", ruleA());
const RB = sharedRoom({}, "main", ruleB());

/** One drawer per kind of room; `text` is the last line auto-recall shows (see recalledIds). */
function seed() {
  return [
    hit("drawer_a", ARCHIVE, 0.05, `${shared("main", A)}\n\nconversation A deploy talk`, RA),
    hit("drawer_b", ARCHIVE, 0.05, `${shared("main", B)}\n\nconversation B deploy talk`, RB),
    hit("drawer_owner", ARCHIVE, 0.05, `${priv()}\n\nowner private deploy talk`, "main"),
    hit("drawer_notes", ARCHIVE, 0.05, "owner note about deploy", "main-notes"),
    hit("drawer_ops", ARCHIVE, 0.05, `${priv("ops")}\n\nops private deploy talk`, "ops"),
    hit("drawer_alpha", "projects", 0.1, "alpha room deploy entry", "alpha"),
    hit("drawer_alpha2", "projects", 0.1, "alpha-2 room deploy entry", "alpha-2"),
    hit("drawer_beta", "projects", 0.1, "beta room deploy entry", "beta"),
    hit("drawer_p2alpha", "projects2", 0.1, "projects2 alpha deploy entry", "alpha"),
    hit("drawer_decisions", "decisions", 0.1, "decisions deploy entry", "general"),
    hit("drawer_family", "family", 0.1, "family deploy plans", "alpha"),
  ];
}

const ctxFor = (sessionKey, runId = "run-a") => ({
  ...humanCtx,
  runId,
  sessionKey,
  memoryAudience: { kind: "conversation", agentId: "main", sessionKey, sessionId: "c1" },
});
const OWNER = { agentId: "main", sessionKey: humanCtx.sessionKey, memoryAudience: humanCtx.memoryAudience };
const config = (extra) => ({ url: palace.url, apiKey: API_KEY, recallLimit: 10, ...extra });
const setup = (extra, runtime) => {
  const api = createApi(config(extra), runtime ? { config: runtime } : {});
  entry.register(api);
  return api;
};
const autoRecall = async (api, ctx) =>
  (await api.hooks.get("before_prompt_build").handler({ prompt: "what did we say about the deploy", messages: [] }, { ...ctx, toolAuthority }))
    ?.prependContext ?? "";
const toolRecall = (api, ctx, params = {}) =>
  api.tools.get("memory_recall")({ agentId: "main", sessionKey: ctx.sessionKey, memoryAudience: ctx.memoryAudience }).execute("t", {
    query: "deploy",
    limit: 10,
    ...params,
  });
const ids = (res) => (res.details.memories ?? []).map((m) => m.id).sort();
const recalledIds = (text, all) => all.filter((h) => text.includes(h.text.split("\n").at(-1))).map((h) => h.drawer_id).sort();
const searches = () => palace.toolCalls("mempalace_search").map((c) => c.args);
const status = (api) => api.commands.get("mempalace_status").handler({}).text;

/** Both read paths return exactly `expected` for conversation A (from a thread under it). */
async function assertRecall(api, all, expected, label) {
  const ctx = ctxFor(A_THREAD);
  assert.deepEqual(recalledIds(await autoRecall(api, ctx), all), [...expected].sort(), `${label}: auto-recall`);
  assert.deepEqual(ids(await toolRecall(api, ctx)), [...expected].sort(), `${label}: memory_recall`);
}

describe("recallRooms config", () => {
  const base = { url: "https://p.example/mcp", apiKey: "k" };
  const parse = (rule) => parseConfig({ ...base, conversations: [{ match: "agent:*", recallWings: ["projects", "decisions"], ...rule }] }).conversations[0];

  test("parses exact rooms and room* prefixes", () => {
    assert.deepEqual(parse({ recallRooms: ["projects/alpha", "Decisions/Team Notes*"] }).recallRooms, [
      { wing: "projects", room: "alpha", prefix: false },
      { wing: "Decisions", room: "Team Notes", prefix: true },
    ]);
    assert.equal(parse({}).recallRooms, undefined);
  });

  test("rejects malformed entries", () => {
    for (const bad of ["projects", "projects/*", "proj*/alpha", "projects/al/pha", "/alpha", "projects/", "projects/-x", 5, "projects/alpha**"]) {
      assert.throws(() => parse({ recallRooms: [bad] }), /recallRooms\[0\] must look like/, JSON.stringify(bad));
    }
    assert.throws(() => parse({ recallRooms: "projects/alpha" }), /recallRooms must be an array/);
    assert.throws(() => parse({ recallRooms: Array.from({ length: 51 }, (_, i) => `projects/r${i}`) }), /at most 50/);
  });

  test("entries that can never grant anything are warned about, not rejected", () => {
    const cfg = parseConfig({
      ...base,
      conversations: [{ match: "agent:*", recallWings: ["proj*"], recallRooms: ["projects/alpha", "family/x", `${ARCHIVE}/main`, "Openclaw-Conversations/x"] }],
    });
    const warnings = recallRoomWarnings(cfg);
    assert.equal(warnings.length, 3);
    assert.match(warnings[0], /recallRooms\[1\] names a wing the rule's recallWings don't grant/);
    assert.match(warnings[1], /recallRooms\[2\] names the archive wing and is ignored/);
    assert.match(warnings[2], /recallRooms\[3\] names the archive wing/);
    // Wing names and rooms never appear in the warning text (they could be private topic names).
    assert.ok(!warnings.some((w) => /family|main/.test(w)));
  });

  test("label must be a name", () => {
    assert.equal(parse({ label: "Christopher" }).label, "Christopher");
    for (const bad of ["", "-x", "a/b", 1, "x".repeat(81)]) assert.throws(() => parse({ label: bad }), /label must be/, JSON.stringify(bad));
  });
});

describe("recallRooms narrows a conversation's recall", () => {
  const rule = (extra) => ruleA({ recallWings: [ARCHIVE, "projects", "decisions"], ...extra });

  for (const ignoreSearchFilters of [false, true]) {
    test(`exact room: own room plus that room only (server ignores filters: ${ignoreSearchFilters})`, async () => {
      const all = seed();
      palace.state.searchResults = all;
      palace.state.ignoreSearchFilters = ignoreSearchFilters;
      const api = setup({ conversations: [rule({ recallRooms: ["projects/alpha"] }), ruleB()] });
      await assertRecall(api, all, ["drawer_a", "drawer_alpha"], "exact");
      if (!ignoreSearchFilters) {
        // Server-side: the archive only with A's room, projects only with room alpha, decisions never.
        for (const args of searches()) {
          if (args.wing === ARCHIVE) assert.equal(args.room, RA);
          else assert.deepEqual([args.wing, args.room], ["projects", "alpha"]);
        }
      }
    });

    test(`room* prefix: matching rooms of that wing only (server ignores filters: ${ignoreSearchFilters})`, async () => {
      const all = seed();
      palace.state.searchResults = all;
      palace.state.ignoreSearchFilters = ignoreSearchFilters;
      const api = setup({ conversations: [rule({ recallRooms: ["projects/alpha*"] })] });
      // Not projects2/alpha (another wing), family/alpha (not granted) or projects/beta.
      await assertRecall(api, all, ["drawer_a", "drawer_alpha", "drawer_alpha2"], "prefix");
    });
  }

  test("a wing in recallWings without a recallRooms entry isn't searched at all", async () => {
    const all = seed();
    palace.state.searchResults = all;
    const api = setup({ conversations: [rule({ recallRooms: ["projects/beta"] })] });
    await assertRecall(api, all, ["drawer_a", "drawer_beta"], "beta only");
    assert.ok(!searches().some((args) => args.wing === "decisions" || args.wing === undefined));
  });

  test("excludeWings still wins over recallRooms", async () => {
    const all = seed();
    palace.state.searchResults = all;
    palace.state.ignoreSearchFilters = true;
    const api = setup({ excludeWings: ["projects"], conversations: [rule({ recallRooms: ["projects/alpha", "decisions/general"] })] });
    await assertRecall(api, all, ["drawer_a", "drawer_decisions"], "excluded");
  });

  test("an entry for a wing recallWings doesn't grant recalls nothing, and is logged", async () => {
    const all = seed();
    palace.state.searchResults = all;
    palace.state.ignoreSearchFilters = true;
    const api = setup({ conversations: [ruleA({ recallWings: [ARCHIVE], recallRooms: ["family/alpha"] })] });
    await assertRecall(api, all, ["drawer_a"], "ungranted wing");
    assert.ok(!searches().some((args) => args.wing === "family"));
    assert.ok(api.logs.some(([level, m]) => level === "warn" && /recallRooms\[0\] names a wing the rule's recallWings don't grant/.test(m)));
  });

  test("archive-wing entries never reach owner, notes, other agents' or other conversations' rooms", async () => {
    const all = seed();
    palace.state.searchResults = all;
    palace.state.ignoreSearchFilters = true;
    const rooms = [`${ARCHIVE}/main`, `${ARCHIVE}/main-notes`, `${ARCHIVE}/ops`, `${ARCHIVE}/${RB}`, `${ARCHIVE}/main*`, "projects/alpha"];
    const api = setup({ conversations: [rule({ recallRooms: rooms }), ruleB()] }, { agents: { entries: { main: {}, ops: {} } } });
    await assertRecall(api, all, ["drawer_a", "drawer_alpha"], "archive entries");
    // And via memory_recall's room argument.
    for (const room of ["main", "main-notes", "ops", RB]) {
      assert.equal((await toolRecall(api, ctxFor(A_THREAD), { room })).details.error, "room-out-of-scope", room);
      assert.equal((await toolRecall(api, ctxFor(A_THREAD), { room, wing: ARCHIVE })).details.error, "room-out-of-scope", room);
    }
    assert.ok(api.logs.some(([level, m]) => level === "warn" && /names the archive wing and is ignored/.test(m)));
  });

  test("a recallRooms list with nothing usable leaves just the rule's own room", async () => {
    const all = seed();
    palace.state.searchResults = all;
    const api = setup({ conversations: [rule({ recallRooms: [`${ARCHIVE}/main`] })] });
    await assertRecall(api, all, ["drawer_a"], "nothing usable");
    assert.ok(searches().every((args) => args.wing === ARCHIVE && args.room === RA));
  });

  test("many exact rooms fall back to one over-fetched call per wing, still filtered to the list", async () => {
    const all = [
      ...seed(),
      ...Array.from({ length: 9 }, (_, i) => hit(`drawer_r${i}`, "projects", 0.2, `room r${i} deploy entry`, `r${i}`)),
      hit("drawer_r9", "projects", 0.2, "room r9 deploy entry (not listed)", "r9"),
    ];
    palace.state.searchResults = all;
    const listed = Array.from({ length: 9 }, (_, i) => `projects/r${i}`);
    const api = setup({ conversations: [rule({ recallRooms: listed })] });
    const res = await toolRecall(api, ctxFor(A_THREAD));
    assert.deepEqual(ids(res), ["drawer_a", ...Array.from({ length: 9 }, (_, i) => `drawer_r${i}`)].sort());
    const projectCalls = searches().filter((args) => args.wing === "projects");
    assert.equal(projectCalls.length, 1);
    assert.equal(projectCalls[0].room, undefined);
  });

  test("owner-private recall ignores conversation rules' recallRooms", async () => {
    const all = seed();
    palace.state.searchResults = all;
    const api = setup({ conversations: [rule({ recallRooms: ["projects/alpha"] })] });
    const res = await toolRecall(api, OWNER);
    for (const id of ["drawer_beta", "drawer_decisions", "drawer_family", "drawer_owner"]) assert.ok(ids(res).includes(id), id);
  });
});

describe("memory_recall room narrows, never widens", () => {
  const withRooms = () => ruleA({ recallWings: [ARCHIVE, "projects", "decisions"], recallRooms: ["projects/alpha*"] });

  for (const ignoreSearchFilters of [false, true]) {
    test(`conversation: an allowed room gives that room only (server ignores filters: ${ignoreSearchFilters})`, async () => {
      palace.state.searchResults = seed();
      palace.state.ignoreSearchFilters = ignoreSearchFilters;
      const api = setup({ conversations: [withRooms(), ruleB()] });
      const ctx = ctxFor(A_THREAD);
      assert.deepEqual(ids(await toolRecall(api, ctx, { room: "alpha" })), ["drawer_alpha"]);
      // The server filters rooms exactly (pass the name as results show it); the plugin's own check ignores case.
      assert.deepEqual(ids(await toolRecall(api, ctx, { room: ignoreSearchFilters ? "ALPHA-2" : "alpha-2", wing: "projects" })), ["drawer_alpha2"]);
      assert.deepEqual(ids(await toolRecall(api, ctx, { room: RA })), ["drawer_a"]);
      assert.deepEqual(ids(await toolRecall(api, ctx, { room: RA, wing: ARCHIVE })), ["drawer_a"]);
    });
  }

  test("conversation: rooms outside the scope are refused before any search", async () => {
    palace.state.searchResults = seed();
    const api = setup({ conversations: [withRooms(), ruleB()] }, { agents: { entries: { main: {}, ops: {} } } });
    const ctx = ctxFor(A_THREAD);
    const refused = async (params, error) => {
      const before = searches().length;
      const res = await toolRecall(api, ctx, params);
      assert.equal(res.details.error, error, JSON.stringify(params));
      assert.equal(res.details.count, 0);
      assert.equal(searches().length, before, `no search for ${JSON.stringify(params)}`);
    };
    // Owner, notes, another agent's and another conversation's rooms.
    for (const room of ["main", "main-notes", "main-notes-travel", "ops", RB, "main-shared", "main-cron"]) await refused({ room }, "room-out-of-scope");
    // A granted wing's room that recallRooms leaves out, and recallRooms' room in another wing.
    await refused({ room: "beta" }, "room-out-of-scope");
    await refused({ room: "beta", wing: "projects" }, "room-out-of-scope");
    await refused({ room: "general", wing: "decisions" }, "wing-out-of-scope");
    await refused({ room: "alpha", wing: "projects2" }, "wing-out-of-scope");
    await refused({ room: "alpha", wing: "family" }, "wing-out-of-scope");
    await refused({ room: "a/b" }, "invalid-argument");
  });

  test("conversation without recallRooms: a room name can't reach the archive's private rooms", async () => {
    const all = seed();
    palace.state.searchResults = all;
    palace.state.ignoreSearchFilters = true;
    const api = setup({ conversations: [ruleA({ recallWings: [ARCHIVE, "projects"] }), ruleB()] });
    const ctx = ctxFor(A_THREAD);
    assert.deepEqual(ids(await toolRecall(api, ctx, { room: "beta" })), ["drawer_beta"]);
    // "main" could be a projects room, so it is searched, but the archive's main room stays out.
    const res = await toolRecall(api, ctx, { room: "main" });
    assert.deepEqual(ids(res), []);
    assert.equal((await toolRecall(api, ctx, { room: "main", wing: ARCHIVE })).details.error, "room-out-of-scope");
    // A recall-only rule with only the archive wing has nothing outside its (absent) own room.
    const recallOnly = setup({ conversations: [{ match: `${A}:**`, recall: true, recallWings: [ARCHIVE] }] });
    assert.equal((await toolRecall(recallOnly, ctx, { room: RA })).details.error, "room-out-of-scope");
  });

  test("owner-private: own rooms only in the archive; shared rooms stay hidden", async () => {
    const all = seed();
    palace.state.searchResults = all;
    palace.state.ignoreSearchFilters = true;
    const api = setup({ conversations: [ruleA()] }, { agents: { entries: { main: {}, ops: {} } } });
    assert.deepEqual(ids(await toolRecall(api, OWNER, { room: "main", wing: ARCHIVE })), ["drawer_owner"]);
    assert.deepEqual(ids(await toolRecall(api, OWNER, { room: "alpha" })), ["drawer_alpha", "drawer_family", "drawer_p2alpha"]);
    assert.equal((await toolRecall(api, OWNER, { room: "ops", wing: ARCHIVE })).details.error, "room-out-of-scope");
    assert.deepEqual(ids(await toolRecall(api, OWNER, { room: "ops" })), [], "another agent's room");
    assert.equal((await toolRecall(api, OWNER, { room: RA, wing: ARCHIVE })).details.error, "room-out-of-scope");
    assert.deepEqual(ids(await toolRecall(api, OWNER, { room: RA })), [], "shared room hidden from owner-private reads");
    // excludeWings and the global recallWings still apply.
    const narrow = setup({ recallWings: ["projects", ARCHIVE], excludeWings: ["projects2"] });
    assert.deepEqual(ids(await toolRecall(narrow, OWNER, { room: "alpha" })), ["drawer_alpha"]);
  });
});

describe("memory_recall since / before", () => {
  const windowed = () => [
    dated(hit("drawer_jan", "projects", 0.1, "january deploy", "alpha"), "2026-01-15T12:00:00+00:00"),
    dated(hit("drawer_mar", "projects", 0.1, "march deploy", "alpha"), "2026-03-15T12:00:00+00:00"),
    dated(hit("drawer_may", "projects", 0.1, "may deploy", "alpha"), "2026-05-15T12:00:00+00:00"),
    hit("drawer_undated", "projects", 0.1, "undated deploy", "alpha"),
    dated(hit("drawer_owner_mar", ARCHIVE, 0.05, `${priv()}\n\nowner march deploy`, "main"), "2026-03-15T12:00:00+00:00"),
  ];

  test("parses ISO dates and datetimes, rejects anything else", () => {
    assert.deepEqual(parseDateBound("2026-04-01"), { raw: "2026-04-01", ms: Date.UTC(2026, 3, 1), local: true });
    assert.equal(parseDateBound("2026-04-01T09:30:00Z").ms, Date.UTC(2026, 3, 1, 9, 30));
    assert.equal(parseDateBound("2026-04-01T09:30:00+02:00").ms, Date.UTC(2026, 3, 1, 7, 30));
    assert.equal(parseDateBound("2026-04-01T09:30:00.250-01:30").ms, Date.UTC(2026, 3, 1, 11, 0, 0, 250));
    assert.equal(parseDateBound("2024-02-29T23:59").local, true);
    for (const bad of ["yesterday", "2026-02-30", "2025-02-29", "2026-13-01", "2026-00-10", "2026-4-1", "2026-04-01T24:00", "2026-04-01T09:60",
      "2026-04-01T09:30:00+25:00", "2026-04-01 09:30", "2026-04-01T09:30:00+0200", "0000-01-01", " 2026-04-01x"]) {
      assert.equal(parseDateBound(bad), undefined, bad);
    }
  });

  test("bad dates and an empty window are refused with a clear message, before any search", async () => {
    palace.state.searchResults = windowed();
    const api = setup({});
    for (const params of [{ since: "last week" }, { before: "2026-02-30" }, { since: 20260101 }, { before: "2026-04-01T25:00" }]) {
      const res = await toolRecall(api, OWNER, params);
      assert.equal(res.details.error, "invalid-argument", JSON.stringify(params));
      assert.match(res.content[0].text, /(since|before) must be an ISO date \(2026-04-01\) or datetime/);
      // The bad value is never echoed back.
      assert.ok(!res.content[0].text.includes("last week"));
    }
    const empty = await toolRecall(api, OWNER, { since: "2026-05-01", before: "2026-05-01" });
    assert.equal(empty.details.error, "invalid-argument");
    assert.match(empty.content[0].text, /since must be earlier than before/);
    assert.equal(searches().length, 0);
  });

  test("dates go to every search call and are checked again on each hit", async () => {
    palace.state.searchResults = windowed();
    const api = setup({});
    const res = await toolRecall(api, OWNER, { since: "2026-02-01T00:00:00Z", before: "2026-04-01T00:00:00Z" });
    assert.deepEqual(ids(res), ["drawer_mar", "drawer_owner_mar"]);
    assert.ok(searches().length > 0);
    for (const args of searches()) assert.deepEqual([args.since, args.before], ["2026-02-01T00:00:00Z", "2026-04-01T00:00:00Z"]);
    // Only since: undated drawers are left out, like the server does.
    assert.deepEqual(ids(await toolRecall(api, OWNER, { since: "2026-05-01T00:00:00Z", wing: "projects" })), ["drawer_may"]);
    // A date without an offset is the server's local time: the plugin's own check allows +-14 h.
    const edge = [dated(hit("drawer_edge", "projects", 0.1, "edge deploy", "alpha"), "2026-05-31T20:00:00Z"), ...windowed()];
    palace.state.searchResults = edge;
    assert.deepEqual(ids(await toolRecall(api, OWNER, { since: "2026-06-01", wing: "projects" })), ["drawer_edge"]);
    assert.deepEqual(ids(await toolRecall(api, OWNER, { since: "2026-06-01T00:00:00Z", wing: "projects" })), []);
  });

  test("dates narrow a conversation's scope and never widen it", async () => {
    const all = [...windowed(), dated(hit("drawer_a", ARCHIVE, 0.05, `${shared("main", A)}\n\nconversation A march`, RA), "2026-03-10T00:00:00Z")];
    palace.state.searchResults = all;
    palace.state.ignoreSearchFilters = true;
    const api = setup({ conversations: [ruleA({ recallWings: [ARCHIVE, "projects"], recallRooms: ["projects/alpha"] })] });
    const res = await toolRecall(api, ctxFor(A_THREAD), { since: "2026-03-01T00:00:00Z", before: "2026-04-01T00:00:00Z" });
    assert.deepEqual(ids(res), ["drawer_a", "drawer_mar"]);
    // Auto-recall never takes dates.
    const text = await autoRecall(api, ctxFor(A_THREAD));
    assert.deepEqual(recalledIds(text, all), ["drawer_a", "drawer_jan", "drawer_mar", "drawer_may", "drawer_undated"]);
  });
});

describe("readable derived room names (label)", () => {
  test("a rule without label derives exactly the room it always did", () => {
    // Pinned: sha256("agent:main:discord:channel:111:**") starts 578e1943. Changing this moves rooms.
    assert.equal(RA, "main-578e1943-shared");
    assert.equal(sharedRoom({}, "main", { match: "agent:*:discord:direct:1553410874826301440" }), "main-57316fb7-shared");
    const cfg = parseConfig({ url: "https://p.example/mcp", apiKey: "k", agentRooms: { main: "x".repeat(58) }, conversations: [ruleA()] });
    assert.equal(sharedRoom(cfg, "main", cfg.conversations[0]), `${"x".repeat(44)}-578e1943-shared`);
  });

  test("label gives <owner room>-<label>-<hash>-shared, sanitized and cut with the suffix intact", () => {
    assert.equal(sharedRoom({}, "main", ruleA({ label: "Christopher" })), "main-christopher-578e1943-shared");
    assert.equal(sharedRoom({}, "main", ruleA({ label: "Team  A.." })), "main-team-a-578e1943-shared");
    // The hash still keeps two rules with the same label apart.
    assert.notEqual(sharedRoom({}, "main", ruleA({ label: "team" })), sharedRoom({}, "main", ruleB({ label: "team" })));
    // A long label is cut to 24 characters; a long owner room gives way, never the suffix.
    const long = sharedRoom({ agentRooms: new Map([["main", "o".repeat(58)]]) }, "main", ruleA({ label: "l".repeat(80) }));
    assert.equal(long, `${"o".repeat(19)}-${"l".repeat(24)}-578e1943-shared`);
    assert.equal(long.length, MAX_ROOM_LENGTH);
    // archiveRoom still wins over label.
    assert.equal(sharedRoom({}, "main", ruleA({ label: "x", archiveRoom: "team-a" })), "team-a");
    // A label that would make the room a notes topic (<notes room>-...) is ignored.
    assert.equal(sharedRoom({}, "main", ruleA({ label: "notes" })), RA);
  });

  test("a labeled rule captures to and recalls its labeled room; owner-private reads treat it as shared", async () => {
    const room = "main-christopher-578e1943-shared";
    const cfg = parseConfig(config({ conversations: [ruleA({ label: "Christopher", recallWings: [ARCHIVE] })] }));
    assert.equal(isSharedRoom(cfg, "main", room), true);
    // The room index cache key changes with the label (a stale index would keep the old room).
    const unlabeled = parseConfig(config({ conversations: [ruleA({ recallWings: [ARCHIVE] })] }));
    assert.notEqual(roomIndexKey(cfg, ["main"]), roomIndexKey(unlabeled, ["main"]));

    const api = setup({ conversations: [ruleA({ label: "Christopher", recallWings: [ARCHIVE] })] });
    await api.hooks.get("agent_end").handler({ runId: "run-l", messages: turn(), success: true }, ctxFor(A_THREAD, "run-l"));
    api.services[0].start();
    await api.services[0].stop();
    const writes = palace.toolCalls("mempalace_add_drawer");
    assert.equal(writes.length, 1);
    assert.deepEqual([writes[0].args.wing, writes[0].args.room], [ARCHIVE, room]);

    const all = [
      hit("drawer_l", ARCHIVE, 0.05, `${shared("main", A)}\n\nlabeled room deploy talk`, room),
      hit("drawer_old", ARCHIVE, 0.05, `${shared("main", A)}\n\nold unlabeled room deploy talk`, RA),
      hit("drawer_owner", ARCHIVE, 0.05, `${priv()}\n\nowner private deploy talk`, "main"),
    ];
    palace.state.searchResults = all;
    const reader = setup({ conversations: [ruleA({ label: "Christopher", recallWings: [ARCHIVE] })] });
    await assertRecall(reader, all, ["drawer_l"], "labeled");
    assert.deepEqual(ids(await toolRecall(reader, OWNER)), ["drawer_owner"]);
  });
});

describe("/mempalace_status lists each rule's archive room", () => {
  test("derived, labeled, explicit, capture-off and colliding rules", () => {
    const api = setup(
      {
        conversations: [
          ruleA(),
          { match: "agent:*:discord:direct:1553410874826301440", capture: true, label: "Christopher" },
          { match: "agent:main:slack:channel:C1", capture: true, archiveRoom: "team-a" },
          { match: "agent:main:slack:channel:C2", recall: true },
          { match: "agent:main:slack:channel:C3", capture: true, archiveRoom: "ops" },
          { match: "agent:nobody:slack:channel:C4", capture: true },
        ],
      },
      { agents: { entries: { main: {}, ops: {} } } },
    );
    const text = status(api);
    assert.match(text, /conversation rule rooms:/);
    assert.match(text, /conversations\[0\] → main: main-578e1943-shared\n/);
    assert.match(text, /conversations\[1\] → main: main-christopher-57316fb7-shared; ops: ops-christopher-57316fb7-shared\n/);
    assert.match(text, /conversations\[2\] → main: team-a\n/);
    assert.match(text, /conversations\[3\] → no archive room \(capture off\)/);
    assert.match(text, /conversations\[4\] → main: ops \(room-collision, not archived\)/);
    assert.match(text, /conversations\[5\] → nobody: nobody-[0-9a-f]{8}-shared/);
    // Match patterns (sender and channel ids) never appear.
    assert.ok(!text.includes("1553410874826301440") && !text.includes("discord:channel:111"));
  });

  test("no rules: no section; many agents: the rest are counted", () => {
    assert.doesNotMatch(status(setup({})), /conversation rule rooms/);
    const entries = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`a${i}`, {}]));
    const text = status(setup({ conversations: [{ match: "agent:*:discord:channel:1", capture: true }] }, { agents: { entries } }));
    assert.match(text, /conversations\[0\] → a0: a0-[0-9a-f]{8}-shared; .*a4: a4-[0-9a-f]{8}-shared; and 2 more agents/);
  });
});
