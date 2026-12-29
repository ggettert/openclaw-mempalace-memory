// conversationRecallMaxAgeDays (#56): captures older than N days age out of recall; notes, other wings
// and memory.get are unaffected. The cutoff goes to MemPalace as `since` on capture-room searches only;
// the server applies it (the mock palace filters on filed_at like MemPalace does).
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import entry from "../dist/index.js";
import { parseConfig, sharedRoom } from "../dist/config.js";
import { API_KEY, createApi, hit, humanCtx, startMockPalace, toolAuthority } from "./helpers.mjs";

const ARCHIVE = "openclaw_conversations";
const A = "agent:main:discord:channel:111";
const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
const header = (fields) => `[openclaw conversation] ${fields}`;
const priv = header("agent=main source=private session=agent:main:discord:direct:1 run=r0 channel=discord");
const note = header("agent=main source=note");
const shared = header(`agent=main source=shared session=${A} run=r1 channel=discord`);
const rule = { match: `${A}:**`, recall: true, capture: true, recallWings: [ARCHIVE, "projects"] };
const RA = sharedRoom({}, "main", rule);
const dated = (h, days) => ({ ...h, filed_at: ago(days) });

/** Last lines are distinct so auto-recall output can be matched back to drawers. */
const pool = () => [
  dated(hit("drawer_cap_new", ARCHIVE, 0.05, `${priv}\n\nnew owner deploy talk`, "main"), 1),
  dated(hit("drawer_cap_old", ARCHIVE, 0.05, `${priv}\n\nold owner deploy talk`, "main"), 60),
  dated(hit("drawer_cron_old", ARCHIVE, 0.05, `${priv}\n\nold cron deploy report`, "main-cron"), 60),
  dated(hit("drawer_note_old", ARCHIVE, 0.05, `${note}\n\nold note about deploy`, "main-notes"), 60),
  dated(hit("drawer_topic_old", ARCHIVE, 0.05, `${note}\n\nold topic note about deploy`, "main-notes-deploy"), 60),
  dated(hit("drawer_shared_new", ARCHIVE, 0.05, `${shared}\n\nnew shared deploy talk`, RA), 1),
  dated(hit("drawer_shared_old", ARCHIVE, 0.05, `${shared}\n\nold shared deploy talk`, RA), 60),
  dated(hit("drawer_project_old", "projects", 0.1, "old project deploy entry", "alpha"), 60),
];

let palace;
before(async () => {
  palace = await startMockPalace();
});
after(async () => palace.close());
beforeEach(async () => {
  await palace.settle();
  palace.state.requests.length = 0;
  palace.state.searchResults = pool();
  palace.state.searchError = undefined;
});

const OWNER = { agentId: "main", sessionKey: humanCtx.sessionKey, memoryAudience: humanCtx.memoryAudience };
const CONV = {
  ...humanCtx,
  runId: "run-a",
  sessionKey: `${A}:thread:9`,
  memoryAudience: { kind: "conversation", agentId: "main", sessionKey: `${A}:thread:9`, sessionId: "c1" },
};
const setup = (extra = {}) => {
  const api = createApi({ url: palace.url, apiKey: API_KEY, recallLimit: 10, ...extra });
  entry.register(api);
  return api;
};
const searches = () => palace.toolCalls("mempalace_search").map((c) => c.args);
const autoRecall = async (api, ctx) => {
  const out = await api.hooks.get("before_prompt_build").handler({ prompt: "what did we say about the deploy", messages: [] }, { ...ctx, toolAuthority });
  const text = out?.prependContext ?? "";
  return pool().filter((h) => text.includes(h.text.split("\n").at(-1))).map((h) => h.drawer_id).sort();
};
const toolRecall = async (api, ctx, params = {}) => {
  const tool = api.tools.get("memory_recall")({ agentId: "main", sessionKey: ctx.sessionKey, memoryAudience: ctx.memoryAudience });
  const res = await tool.execute("t", { query: "deploy", limit: 10, ...params });
  return (res.details.memories ?? []).map((m) => m.id).sort();
};
const provider = async (api) =>
  (await api.capabilities[0].providerRuntime.open({ cfg: {}, agentId: "main", context: { authority: { kind: "operator", scopes: ["operator.read"] }, assertCurrent() {} } }))
    .provider;
const providerSearch = async (api) => (await (await provider(api)).search({ query: "deploy", maxResults: 20 })).hits.map((h) => h.reference.id).sort();
const status = async (api) =>
  (await api.commands.get("mempalace_status").handler({ commandBody: "/mempalace_status", channel: "discord", isAuthorizedSender: true })).text;

const OWNER_ALL = ["drawer_cap_new", "drawer_cap_old", "drawer_cron_old", "drawer_note_old", "drawer_project_old", "drawer_topic_old"];
const OWNER_AGED = OWNER_ALL.filter((id) => !["drawer_cap_old", "drawer_cron_old"].includes(id));
const notesRoom = (room) => /-notes(?:-|$)/.test(room);

describe("conversationRecallMaxAgeDays config", () => {
  const base = { url: "https://p.example/mcp", apiKey: "k" };
  test("a positive integer up to 36500 days; unset means no limit", () => {
    assert.equal(parseConfig(base).conversationRecallMaxAgeDays, undefined);
    assert.equal(parseConfig({ ...base, conversationRecallMaxAgeDays: 30 }).conversationRecallMaxAgeDays, 30);
    for (const bad of [0, -1, 1.5, "30", 36_501, null]) {
      assert.throws(() => parseConfig({ ...base, conversationRecallMaxAgeDays: bad }), /conversationRecallMaxAgeDays must be an integer between 1 and 36500/, String(bad));
    }
  });
});

describe("unset: recall is unchanged", () => {
  test("no search call carries since, and old captures still recall on every path", async () => {
    const api = setup({ conversations: [rule] });
    assert.deepEqual(await autoRecall(api, humanCtx), OWNER_ALL);
    assert.deepEqual(await toolRecall(api, OWNER), OWNER_ALL);
    assert.deepEqual(await providerSearch(api), OWNER_ALL);
    assert.deepEqual(await toolRecall(api, CONV), ["drawer_project_old", "drawer_shared_new", "drawer_shared_old"]);
    assert.ok(searches().length > 0);
    assert.ok(searches().every((args) => !("since" in args)));
    assert.doesNotMatch(await status(api), /conversation recall max age/);
  });
});

describe("set: captures age out of recall", () => {
  test("owner paths (auto-recall, memory_recall, memory.search) drop old captures and keep notes and other wings", async () => {
    const api = setup({ conversationRecallMaxAgeDays: 30 });
    assert.deepEqual(await autoRecall(api, humanCtx), OWNER_AGED);
    assert.deepEqual(await toolRecall(api, OWNER), OWNER_AGED);
    assert.deepEqual(await providerSearch(api), OWNER_AGED);
  });

  test("since goes only to archive-wing capture searches, as now minus N days", async () => {
    const api = setup({ conversationRecallMaxAgeDays: 30 });
    await toolRecall(api, OWNER);
    const calls = searches();
    const aged = calls.filter((args) => args.since);
    assert.ok(aged.length > 0);
    for (const args of aged) {
      assert.equal(args.wing, ARCHIVE);
      assert.ok(args.room === undefined || !notesRoom(args.room), args.room);
      assert.ok(Math.abs(Date.parse(args.since) - (Date.now() - 30 * DAY)) < 60_000, args.since);
      assert.match(args.since, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/);
    }
    // Notes rooms and the palace-wide search (other wings) are searched without it.
    assert.ok(calls.some((args) => args.room === "main-notes" && !args.since));
    assert.ok(calls.some((args) => args.wing === undefined && !args.since));
  });

  test("a conversation drops its old captures; its other wings are unaffected", async () => {
    const api = setup({ conversationRecallMaxAgeDays: 30, conversations: [rule] });
    assert.deepEqual(await toolRecall(api, CONV), ["drawer_project_old", "drawer_shared_new"]);
    assert.deepEqual(await autoRecall(api, CONV), ["drawer_project_old", "drawer_shared_new"]);
    for (const args of searches()) {
      if (args.wing === ARCHIVE) assert.equal(args.room, RA);
      assert.equal(Boolean(args.since), args.wing === ARCHIVE, JSON.stringify(args));
    }
  });

  test("a conversation with wildcard recallWings never searches the archive wing without its room", async () => {
    // A `*` in recallWings means one palace-wide call; its aged copy must not be a wing-wide archive search.
    const wild = { ...rule, recallWings: [ARCHIVE, "proj*"] };
    const api = setup({ conversationRecallMaxAgeDays: 30, conversations: [wild] });
    assert.deepEqual(await toolRecall(api, CONV), ["drawer_project_old", "drawer_shared_new"]);
    assert.deepEqual(await autoRecall(api, CONV), ["drawer_project_old", "drawer_shared_new"]);
    const calls = searches();
    assert.ok(calls.some((args) => args.wing === undefined));
    for (const args of calls) {
      if (args.wing === ARCHIVE) assert.equal(args.room, RA, JSON.stringify(args));
      assert.equal(Boolean(args.since), args.wing === ARCHIVE, JSON.stringify(args));
    }
  });

  test("notes rooms match case-sensitively: a hit in a differently cased notes room gets the cutoff", async () => {
    // Like MemPalace's room filter (#83): `Main-Notes` is not the plugin's `main-notes`, so it is treated as captures.
    palace.state.searchResults = [
      ...pool(),
      dated(hit("drawer_cased_new", ARCHIVE, 0.05, `${note}\n\nnew cased note about deploy`, "Main-Notes"), 1),
      dated(hit("drawer_cased_old", ARCHIVE, 0.05, `${note}\n\nold cased note about deploy`, "Main-Notes"), 60),
    ];
    const api = setup({ conversationRecallMaxAgeDays: 30 });
    const ids = await toolRecall(api, OWNER);
    assert.ok(ids.includes("drawer_cased_new") && !ids.includes("drawer_cased_old"), ids.join());
    assert.ok(ids.includes("drawer_note_old"), ids.join());
    // memory_recall room in that spelling: the room-filtered call carries the cutoff.
    palace.state.requests.length = 0;
    assert.deepEqual(await toolRecall(api, OWNER, { room: "Main-Notes" }), ["drawer_cased_new"]);
    assert.ok(searches().every((args) => args.room === "Main-Notes" && (args.wing !== ARCHIVE || args.since)), JSON.stringify(searches()));
  });

  test("memory_recall since: the later of it and the cutoff applies to captures", async () => {
    const api = setup({ conversationRecallMaxAgeDays: 30 });
    // Later than the cutoff: it alone applies, to every call.
    const later = ago(5);
    await toolRecall(api, OWNER, { since: later });
    assert.ok(searches().every((args) => args.since === later));
    // Earlier: captures get the cutoff, everything else keeps the caller's since.
    palace.state.requests.length = 0;
    const earlier = ago(90);
    assert.deepEqual(await toolRecall(api, OWNER, { since: earlier }), OWNER_AGED);
    for (const args of searches()) {
      const capture = args.wing === ARCHIVE && !(args.room !== undefined && notesRoom(args.room));
      assert.equal(args.since === earlier, !capture, JSON.stringify(args));
    }
  });

  test("memory_recall since without an offset: captures keep the cutoff, everything else gets since as given", async () => {
    const api = setup({ conversationRecallMaxAgeDays: 30 });
    // Copilot's example: on the plugin's clock 3h after the cutoff, but MemPalace may read it in another zone.
    const cutoff = Date.now() - 30 * DAY;
    for (const since of [new Date(cutoff + 3 * 3_600_000).toISOString().slice(0, 19), ago(5).slice(0, 10)]) {
      palace.state.requests.length = 0;
      await toolRecall(api, OWNER, { since });
      const calls = searches();
      assert.ok(calls.some((args) => args.since !== since), since);
      for (const args of calls) {
        const capture = args.wing === ARCHIVE && !(args.room !== undefined && notesRoom(args.room));
        if (capture) assert.ok(Math.abs(Date.parse(args.since) - cutoff) < 60_000 && args.since.endsWith("+00:00"), JSON.stringify(args));
        else assert.equal(args.since, since, JSON.stringify(args));
      }
    }
  });

  test("memory_recall since with a ±HH:MM offset is compared as an instant", async () => {
    const api = setup({ conversationRecallMaxAgeDays: 30 });
    const wall = new Date(Date.now() - 30 * DAY + 3 * 3_600_000).toISOString().slice(0, 19);
    // 3h after the cutoff on the wall clock, 7h before it as an instant: captures keep the cutoff.
    const east = `${wall}+10:00`;
    await toolRecall(api, OWNER, { since: east });
    for (const args of searches()) {
      const capture = args.wing === ARCHIVE && !(args.room !== undefined && notesRoom(args.room));
      assert.equal(args.since === east, !capture, JSON.stringify(args));
    }
    // 3h after it as an instant too: it alone applies.
    palace.state.requests.length = 0;
    const utc = `${wall}+00:00`;
    await toolRecall(api, OWNER, { since: utc });
    assert.ok(searches().every((args) => args.since === utc));
  });

  test("memory_recall before earlier than the cutoff: the refused capture searches return nothing, the rest still recall", async () => {
    // Live bug: MemPalace refuses since=cutoff with an earlier before, and that one refusal failed the whole recall.
    const api = setup({ conversationRecallMaxAgeDays: 7, conversations: [rule] });
    // A `.429` fraction in the echoed date reads as a rate limit to toolReason; the match is on the text.
    const fraction = `${ago(30).slice(0, 19)}.429+00:00`;
    for (const params of [{ before: ago(30) }, { since: ago(90), before: ago(30) }, { before: ago(30).slice(0, 10) }, { before: fraction }]) {
      palace.state.requests.length = 0;
      assert.deepEqual(await toolRecall(api, OWNER, params), ["drawer_note_old", "drawer_project_old", "drawer_topic_old"], JSON.stringify(params));
      assert.ok(searches().some((args) => args.since && args.wing === ARCHIVE && Date.parse(args.since) > Date.parse(args.before)), JSON.stringify(searches()));
      assert.deepEqual(await toolRecall(api, CONV, params), ["drawer_project_old"], JSON.stringify(params));
    }
  });

  test("memory_recall before later than the cutoff: captures in the window still recall", async () => {
    const api = setup({ conversationRecallMaxAgeDays: 7, conversations: [rule] });
    assert.deepEqual(await toolRecall(api, OWNER, { before: ago(0.5) }), OWNER_AGED);
    assert.deepEqual(await toolRecall(api, CONV, { before: ago(0.5) }), ["drawer_project_old", "drawer_shared_new"]);
  });

  test("the caller's own inverted since/before is still a clear invalid-argument", async () => {
    const api = setup({ conversationRecallMaxAgeDays: 7 });
    const tool = api.tools.get("memory_recall")({ agentId: "main", sessionKey: OWNER.sessionKey, memoryAudience: OWNER.memoryAudience });
    for (const since of [ago(10), `${ago(10).slice(0, 19)}.429+00:00`]) {
      const res = await tool.execute("t", { query: "deploy", since, before: ago(30) });
      assert.equal(res.details.error, "invalid-argument", since);
      assert.equal(res.content[0].text, "Memory recall: since must be earlier than before.");
    }
  });

  test("any other refusal of a capture search still fails the recall", async () => {
    const api = setup({ conversationRecallMaxAgeDays: 7 });
    // Also an invalid-argument naming since, but not the inverted window.
    palace.state.searchError = (args) => (args.since ? `since ('${args.since}') must be an ISO date string` : undefined);
    const tool = api.tools.get("memory_recall")({ agentId: "main", sessionKey: OWNER.sessionKey, memoryAudience: OWNER.memoryAudience });
    const res = await tool.execute("t", { query: "deploy" });
    assert.equal(res.details.unavailable, true);
    assert.equal(res.details.error, "tool");
    assert.equal(res.content[0].text, "Memory recall is unavailable right now.");
  });

  test("memory.get by id still reads an aged-out capture", async () => {
    const api = setup({ conversationRecallMaxAgeDays: 30 });
    const got = await (await provider(api)).get({ reference: { providerId: "mempalace-memory", id: "drawer_cap_old" } });
    assert.equal(got.status, "ok");
  });

  // Notes rooms come from the room claims, not a `-notes` substring (review on #84).
  for (const shareArchiveAcrossAgents of [false, true]) {
    for (const [label, extra, capRoom, notes] of [
      ['archiveRoom: "release-notes"', { archiveRoom: "release-notes" }, "release-notes", "main-notes"],
      ['agentRooms value with "-notes-"', { agentRooms: { main: "team-notes-bot" } }, "team-notes-bot", "team-notes-bot-notes"],
    ]) {
      test(`a capture room named like a notes room still ages out: ${label}, shareArchiveAcrossAgents: ${shareArchiveAcrossAgents}`, async () => {
        palace.state.searchResults = [
          dated(hit("drawer_cap_new", ARCHIVE, 0.05, `${priv}\n\nnew owner deploy talk`, capRoom), 1),
          dated(hit("drawer_cap_old", ARCHIVE, 0.05, `${priv}\n\nold owner deploy talk`, capRoom), 60),
          dated(hit("drawer_cron_old", ARCHIVE, 0.05, `${priv}\n\nold cron deploy report`, `${capRoom}-cron`), 60),
          dated(hit("drawer_note_old", ARCHIVE, 0.05, `${note}\n\nold note about deploy`, notes), 60),
          dated(hit("drawer_topic_old", ARCHIVE, 0.05, `${note}\n\nold topic note about deploy`, `${notes}-deploy`), 60),
        ];
        const api = setup({ conversationRecallMaxAgeDays: 30, shareArchiveAcrossAgents, ...extra });
        const kept = ["drawer_cap_new", "drawer_note_old", "drawer_topic_old"];
        assert.deepEqual(await toolRecall(api, OWNER), kept);
        assert.deepEqual(await providerSearch(api), kept);
        for (const args of searches()) {
          if (args.room === capRoom) assert.ok(args.since, JSON.stringify(args));
          if (args.room === notes) assert.ok(!args.since, JSON.stringify(args));
        }
      });
    }
  }

  test("/mempalace_status shows the cutoff", async () => {
    assert.match(await status(setup({ conversationRecallMaxAgeDays: 30 })), /^conversation recall max age: 30 days$/m);
    assert.match(await status(setup({ conversationRecallMaxAgeDays: 1 })), /^conversation recall max age: 1 day$/m);
  });
});
