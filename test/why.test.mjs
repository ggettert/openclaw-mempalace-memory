// /mempalace_why: shows the last auto-recall of this agent in this session, only where the turn's
// host-minted audience was owner-private, and only to a sender the host marks as the owner;
// refuses everywhere else without revealing anything.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import entry from "../dist/index.js";
import { API_KEY, createApi, hit, humanCtx, startMockPalace, toolAuthority } from "./helpers.mjs";

const REFUSED = "Not available in this chat. /mempalace_why answers only in the agent owner's private chat, after a turn there.";
const GROUP = "agent:main:discord:channel:999";
const OTHER_DM = "agent:main:discord:direct:456";

let palace;
before(async () => {
  palace = await startMockPalace();
});
after(async () => palace.close());
beforeEach(async () => {
  await palace.settle();
  palace.state.requests.length = 0;
  palace.state.searchResults = [
    hit("drawer_decisions_r_1", "decisions", 0.4, "Deploy window is Tuesday."),
    hit("drawer_grace_r_3", "grace", 0.55, "Grace prefers morning deploys", "prefs"),
    hit("drawer_grace_r_5", "grace", 0.7, "just past the cut"),
    hit("drawer_grace_r_4", "grace", 1.4, "far away"),
  ];
});

const setup = (extra = {}) => {
  const api = createApi({ url: palace.url, apiKey: API_KEY, ...extra });
  entry.register(api);
  return api;
};
const recall = (api, prompt = "deploy window decision", ctx = {}) =>
  api.hooks.get("before_prompt_build").handler({ prompt, messages: [] }, { ...humanCtx, toolAuthority, ...ctx });
const why = async (api, ctx = {}) =>
  (await api.commands.get("mempalace_why").handler({
    commandBody: "/mempalace_why",
    channel: "discord",
    isAuthorizedSender: true,
    senderIsOwner: true,
    agentId: "main",
    sessionKey: humanCtx.sessionKey,
    sessionId: humanCtx.sessionId,
    ...ctx,
  })).text;
const shared = (sessionKey) => ({
  sessionKey,
  sessionId: "g1",
  memoryAudience: { kind: "conversation", agentId: "main", sessionKey, sessionId: "g1" },
});

describe("/mempalace_why", () => {
  test("registered like /mempalace_status: owner/operator only", () => {
    const api = setup();
    const cmd = api.commands.get("mempalace_why");
    const status = api.commands.get("mempalace_status");
    assert.equal(cmd.requireAuth, true);
    assert.deepEqual(cmd.requiredScopes, status.requiredScopes);
  });

  test("owner DM: shows each injected item, the cut-off and the closest dropped, not the query", async () => {
    const api = setup();
    assert.match((await recall(api)).prependContext, /Deploy window is Tuesday/);
    const text = await why(api);
    const lines = text.split("\n");
    assert.match(lines[0], /^Last auto-recall for agent main in this chat, \d{4}-\d\d-\d\dT\S+Z \(query 22 chars\):$/);
    assert.equal(lines[1], '- 0.400 decisions/r drawer_decisions_r_1 "Deploy window is Tuesday."');
    assert.equal(lines[2], '- 0.550 grace/prefs drawer_grace_r_3 "Grace prefers morning deploys"');
    assert.equal(lines[3], "cut-off (maxDistance) 0.600; closest dropped 0.700.");
    assert.equal(lines.length, 4);
    assert.ok(!text.includes("deploy window decision"), "never the query text");
    assert.ok(!text.includes("far away"));
    assert.ok(!api.logs.some(([, m]) => m.includes("drawer_decisions_r_1") || m.includes("Deploy window")), "nothing logged");
  });

  test("owner only: a non-owner sharing the owner's main session gets the refusal and no data", async () => {
    const api = setup();
    await recall(api);
    assert.match(await why(api), /Deploy window is Tuesday/, "the owner gets the explanation");
    // dmScope "main": an allowlisted non-owner's DM lands in the owner's session key and incarnation.
    const nonOwner = await why(api, { senderId: "456", senderIsOwner: false });
    assert.equal(nonOwner, REFUSED);
    for (const leak of ["Deploy window", "Grace prefers", "drawer_", "decisions/", "grace/", "cut-off"]) {
      assert.ok(!nonOwner.includes(leak), `no ${leak}`);
    }
    // A missing or non-boolean owner flag counts as not the owner.
    assert.equal(await why(api, { senderIsOwner: undefined }), REFUSED);
    assert.equal(await why(api, { senderIsOwner: "true" }), REFUSED);
    assert.equal(await why(api, { senderIsOwner: 1 }), REFUSED);
    assert.equal(
      (await api.commands.get("mempalace_why").handler({
        commandBody: "/mempalace_why", channel: "discord", isAuthorizedSender: true,
        agentId: "main", sessionKey: humanCtx.sessionKey, sessionId: humanCtx.sessionId,
      })).text,
      REFUSED,
      "no senderIsOwner field at all",
    );
    // Refusing doesn't consume the record; the owner can still ask.
    assert.match(await why(api), /drawer_decisions_r_1/);
  });

  test("a group, a conversation rule with recall, or another sender's DM: refused with no data", async () => {
    const api = setup({ conversations: [{ match: GROUP, recall: true, capture: false, recallWings: ["decisions"] }] });
    // The rule lets the group recall, but /mempalace_why still answers only in owner-private chats.
    assert.match((await recall(api, "deploy window decision", shared(GROUP))).prependContext, /Deploy window/);
    assert.equal(await why(api, { sessionKey: GROUP, sessionId: "g1" }), REFUSED);
    await recall(api, "deploy window decision", shared(OTHER_DM));
    assert.equal(await why(api, { sessionKey: OTHER_DM, sessionId: "g1" }), REFUSED);
    // Before any turn, and with no session at all.
    assert.equal(await why(api), REFUSED);
    assert.equal(await why(api, { sessionKey: undefined, agentId: undefined }), REFUSED);
  });

  test("a later turn whose audience isn't owner-private removes the session's record", async () => {
    const api = setup();
    await recall(api);
    assert.match(await why(api), /drawer_decisions_r_1/);
    await recall(api, "deploy window decision", { memoryAudience: { kind: "conversation", agentId: "main", sessionKey: humanCtx.sessionKey } });
    assert.equal(await why(api), REFUSED);
  });

  test("never another session's, incarnation's or agent's record", async () => {
    const api = setup();
    await recall(api);
    assert.equal(await why(api, { sessionKey: OTHER_DM }), REFUSED);
    assert.equal(await why(api, { sessionId: "s2" }), REFUSED, "a reset session is a new incarnation");
    assert.equal(await why(api, { agentId: "ops" }), REFUSED);
    assert.match(await why(api), /drawer_decisions_r_1/);
    await api.hooks.get("before_reset").handler({}, { agentId: "main", sessionKey: humanCtx.sessionKey });
    assert.equal(await why(api), REFUSED, "cleared on reset");
    await recall(api);
    await api.services[0].stop();
    assert.equal(await why(api), REFUSED, "cleared when the plugin stops");
  });

  // Discord native slash commands pass agentId and sessionKey but no sessionId; the plugin asks the
  // host's session store for that session's current id instead.
  const withStore = (api, read) => {
    const calls = [];
    api.runtime.agent = { session: { getSessionEntryAsync: async (params) => { calls.push(params); return read(params); } } };
    return calls;
  };
  const native = async (api, ctx = {}) =>
    (await api.commands.get("mempalace_why").handler({
      commandBody: "/mempalace_why",
      channel: "discord",
      isAuthorizedSender: true,
      senderIsOwner: true,
      agentId: "main",
      sessionKey: humanCtx.sessionKey,
      from: "discord:123",
      to: "slash:123",
      ...ctx,
    })).text;

  test("native command without sessionId: the owner DM resolves the current session and shows the record", async () => {
    const api = setup();
    const calls = withStore(api, () => ({ sessionId: humanCtx.sessionId }));
    await recall(api);
    assert.match(await native(api), /drawer_decisions_r_1/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].agentId, "main");
    assert.equal(calls[0].sessionKey, humanCtx.sessionKey);
    // "latest" is what makes a reset that just happened visible to the lookup.
    assert.equal(calls[0].readConsistency, "latest");
    // A typed command carries its own sessionId and never reads the store.
    assert.match(await why(api), /drawer_decisions_r_1/);
    assert.equal(calls.length, 1);
  });

  test("native command without sessionId: another incarnation, or no answer from the store, is refused", async () => {
    const api = setup();
    await recall(api);
    withStore(api, () => ({ sessionId: "s2" }));
    assert.equal(await native(api), REFUSED, "the session was reset since the recall");
    withStore(api, () => undefined);
    assert.equal(await native(api), REFUSED, "no session entry");
    withStore(api, () => ({}));
    assert.equal(await native(api), REFUSED, "entry without a sessionId");
    withStore(api, () => { throw new Error("store unavailable"); });
    assert.equal(await native(api), REFUSED, "failed read");
    delete api.runtime.agent;
    assert.equal(await native(api), REFUSED, "host without the lookup");
    // An empty sessionId is no sessionId.
    withStore(api, () => ({ sessionId: humanCtx.sessionId }));
    assert.match(await native(api, { sessionId: "" }), /drawer_decisions_r_1/);
    assert.equal(await why(api, { sessionId: "s2" }), REFUSED, "a passed sessionId still wins");
  });

  test("native command without sessionId: the lookup and the record use the same normalized agent id", async () => {
    const api = setup();
    const calls = withStore(api, () => ({ sessionId: humanCtx.sessionId }));
    await recall(api);
    assert.match(await native(api, { agentId: " Main " }), /drawer_decisions_r_1/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].agentId, "main");
    // Another agent has no record for this session, so its store is never read.
    assert.equal(await native(api, { agentId: "ops" }), REFUSED);
    assert.equal(calls.length, 1);
  });

  test("native command without sessionId: non-owners, other sessions, resets and lost authority are refused", async () => {
    const api = setup();
    const calls = withStore(api, () => ({ sessionId: humanCtx.sessionId }));
    await recall(api);
    assert.equal(await native(api, { senderId: "456", senderIsOwner: false }), REFUSED);
    assert.equal(await native(api, { senderIsOwner: undefined }), REFUSED);
    assert.equal(await native(api, { agentId: undefined }), REFUSED);
    assert.equal(await native(api, { sessionKey: undefined }), REFUSED);
    assert.equal(await native(api, { sessionKey: OTHER_DM }), REFUSED);
    assert.equal(calls.length, 0, "the store isn't read for a refused sender or a missing record");
    assert.equal(await native(api, { assertOwnerCurrent: () => { throw new Error("revoked"); } }), REFUSED);
    // A reset while the lookup is in flight still refuses.
    withStore(api, async () => {
      await api.hooks.get("before_reset").handler({}, { agentId: "main", sessionKey: humanCtx.sessionKey });
      return { sessionId: humanCtx.sessionId };
    });
    assert.equal(await native(api), REFUSED);
    withStore(api, () => ({ sessionId: humanCtx.sessionId }));
    assert.equal(await native(api), REFUSED, "cleared on reset");
  });

  test("bounded: the 200 most recent sessions", async () => {
    const api = setup();
    const key = (i) => `agent:main:discord:direct:${1000 + i}`;
    // A short query records a skip without touching the palace.
    for (let i = 0; i <= 200; i++) await recall(api, "ok", { sessionKey: key(i) });
    assert.equal(palace.toolCalls("mempalace_search").length, 0);
    assert.equal(await why(api, { sessionKey: key(0) }), REFUSED, "oldest evicted");
    assert.match(await why(api, { sessionKey: key(1) }), /skipped \(short-query\)/);
    assert.match(await why(api, { sessionKey: key(200) }), /skipped \(short-query\)/);
  });

  test("previews are redacted like captures, clipped, and drop the capture header", async () => {
    palace.state.searchResults = [
      hit("drawer_a", "openclaw_conversations", 0.3,
        "[openclaw conversation] agent=main source=private session=agent:main:discord:direct:777 run=r0\n\nUser: my key is sk-proj-abcdefghijklmnopqrstuv ok", "main"),
      hit("drawer_b", "decisions", 0.35, `deploy ${"x".repeat(200)}`),
    ];
    const api = setup();
    await recall(api);
    const text = await why(api);
    assert.ok(!text.includes("abcdefghijklmnopqrstuv"), "secret redacted");
    assert.match(text, /"User: my key is sk-\[REDACTED\] ok"|"User: my key is \[REDACTED\] ok"/);
    assert.ok(!text.includes("session="), "no capture header");
    const long = text.split("\n").find((l) => l.includes("drawer_b"));
    assert.equal(long.match(/"(.*)"$/)[1].length, 81, "80 chars and an ellipsis");
  });

  test("nothing recalled: names the reason", async () => {
    const api = setup();
    await recall(api, "ok");
    assert.match(await why(api), /^Last auto-recall for agent main in this chat, \S+ \(query 2 chars\):\nnothing recalled: skipped \(short-query\)\.$/);

    palace.state.searchResults = [hit("drawer_far", "grace", 0.65, "near miss")];
    await recall(api);
    const text = await why(api);
    assert.match(text, /nothing recalled: no memory within the cut-off\.\ncut-off \(maxDistance\) 0\.600; closest dropped 0\.650\.$/);
    assert.ok(!text.includes("near miss"));

    palace.state.searchResults = [];
    await recall(api);
    assert.match(await why(api), /closest dropped none within \+0\.2\.$/);

    const off = setup();
    await recall(off, "deploy window decision", { toolAuthority: { ...toolAuthority, allows: () => false } });
    assert.match(await why(off), /nothing recalled: skipped \(tool-policy\)\.$/);
  });
});
