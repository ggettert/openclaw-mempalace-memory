import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import entry from "../dist/index.js";
import { BREAKER_BASE_MS, BREAKER_MAX_MS, BREAKER_THRESHOLD, RecallBreaker } from "../dist/breaker.js";
import { API_KEY, createApi, hit, humanCtx, startMockPalace, toolAuthority } from "./helpers.mjs";

// Recall circuit breaker: N consecutive back-off-class failures trip it, then exponential back-off
// with equal jitter, capped at 60 s; any success closes it. Clock and jitter are injected (unit) or
// mocked (plugin), so no test sleeps through a back-off window.

describe("RecallBreaker (unit)", () => {
  const make = (random = () => 1) => {
    const clock = { now: 1_000_000 };
    const breaker = new RecallBreaker({ now: () => clock.now, random });
    return { clock, breaker };
  };

  test("defaults: trips at 3, starts at 5 s, caps at 60 s", () => {
    assert.equal(BREAKER_THRESHOLD, 3);
    assert.equal(BREAKER_BASE_MS, 5_000);
    assert.equal(BREAKER_MAX_MS, 60_000);
  });

  test("below the threshold nothing is blocked", () => {
    const { breaker } = make();
    assert.deepEqual(breaker.failure("main", "timeout"), { tripped: false, open: false, failures: 1 });
    assert.equal(breaker.blocked("main"), undefined);
    assert.deepEqual(breaker.failure("main", "timeout"), { tripped: false, open: false, failures: 2 });
    assert.equal(breaker.blocked("main"), undefined);
    assert.deepEqual(breaker.snapshot(), { main: { failures: 2, error: "timeout" } });
  });

  test("the third failure trips; the window passes on the injected clock", () => {
    const { clock, breaker } = make();
    breaker.failure("main", "timeout");
    breaker.failure("main", "timeout");
    assert.deepEqual(breaker.failure("main", "http"), { tripped: true, open: true, delayMs: 5_000, failures: 3 });
    assert.equal(breaker.blocked("main"), "http");
    assert.equal(breaker.blocked("other"), undefined, "per agent");
    clock.now += 4_999;
    assert.equal(breaker.blocked("main"), "http");
    clock.now += 1;
    assert.equal(breaker.blocked("main"), undefined, "half-open: the next call may try");
  });

  test("further failures double the delay up to the 60 s cap; only the first one trips", () => {
    const { clock, breaker } = make();
    const delays = [];
    const tripped = [];
    for (let i = 0; i < 9; i++) {
      const outcome = breaker.failure("main", "timeout");
      if (outcome.open) {
        delays.push(outcome.delayMs);
        tripped.push(outcome.tripped);
        clock.now += outcome.delayMs;
      }
    }
    assert.deepEqual(delays, [5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
    assert.deepEqual(tripped, [true, false, false, false, false, false, false]);
  });

  test("equal jitter keeps each window in [ceiling/2, ceiling]", () => {
    const low = make(() => 0).breaker;
    const mid = make(() => 0.5).breaker;
    const wild = make(() => 7).breaker; // a bad random source can't exceed the cap
    const run = (breaker) => Array.from({ length: 8 }, () => breaker.failure("main", "timeout").delayMs).filter(Boolean);
    assert.deepEqual(run(low), [2_500, 5_000, 10_000, 20_000, 30_000, 30_000]);
    assert.deepEqual(run(mid), [3_750, 7_500, 15_000, 30_000, 45_000, 45_000]);
    assert.deepEqual(run(wild), [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
  });

  test("a success closes the breaker and resets the count", () => {
    const { breaker } = make();
    breaker.failure("main", "timeout");
    assert.equal(breaker.success("main"), undefined, "not tripped: nothing to report");
    breaker.failure("main", "timeout");
    breaker.failure("main", "timeout");
    assert.equal(breaker.failure("main", "timeout").tripped, true, "the count restarted after the success");
    breaker.failure("main", "timeout");
    assert.equal(breaker.success("main"), 4, "reports the failures it closed after");
    assert.equal(breaker.blocked("main"), undefined);
    assert.deepEqual(breaker.snapshot(), {});
    assert.deepEqual(breaker.failure("main", "timeout"), { tripped: false, open: false, failures: 1 });
  });

  test("snapshot reports the remaining time", () => {
    const { clock, breaker } = make();
    for (let i = 0; i < 3; i++) breaker.failure("main", "closed");
    clock.now += 2_000;
    assert.deepEqual(breaker.snapshot(), { main: { failures: 3, error: "closed", openUntil: 1_005_000, delayMs: 5_000, remainingMs: 3_000 } });
  });
});

describe("recall breaker in the plugin", () => {
  let palace;
  const owner = { agentId: "main", sessionKey: humanCtx.sessionKey, memoryAudience: humanCtx.memoryAudience };
  const setup = (extra = {}) => {
    const api = createApi({ url: palace.url, apiKey: API_KEY, ...extra });
    entry.register(api);
    return api;
  };
  const recall = (api) => api.hooks.get("before_prompt_build").handler({ prompt: "deploy window decision", messages: [] }, { ...humanCtx, toolAuthority });
  const memoryRecall = (api) => api.tools.get("memory_recall")(owner).execute("t", { query: "deploy window" });
  const memoryForget = (api) => api.tools.get("memory_forget")(owner).execute("t", { query: "deploy window" });
  const open = async (api) =>
    (await api.capabilities[0].providerRuntime.open({ cfg: {}, agentId: "main", context: { authority: { kind: "operator", scopes: ["operator.read"] }, assertCurrent() {} } }))
      .provider;
  const status = (api) => api.commands.get("mempalace_status").handler({}).text;
  // One recall can fan out into several mempalace_search calls (own rooms), so tests compare counts.
  const searches = () => palace.toolCalls("mempalace_search").length;
  /** Every palace tool call answers HTTP 500 (a back-off class) while on. */
  const failing = (on) => (palace.state.failNext = on ? 1_000_000 : 0);
  /** Runs fn and reports whether it reached the palace. */
  const searched = async (fn) => {
    const before = searches();
    const result = await fn();
    return { result, searched: searches() > before };
  };
  const warns = (api) => api.logs.filter(([level]) => level === "warn").map(([, m]) => m);
  const infos = (api, re) => api.logs.filter(([level, m]) => level === "info" && re.test(m));

  /** A mocked wall clock for the breaker (Date.now) and a fixed jitter (Math.random = 1: the full ceiling). */
  const clock = (t) => {
    const box = { now: 1_000_000 };
    t.mock.method(Date, "now", () => box.now);
    t.mock.method(Math, "random", () => 1);
    return box;
  };

  before(async () => {
    palace = await startMockPalace();
  });
  after(async () => palace.close());
  beforeEach(async () => {
    await palace.settle();
    palace.state.requests.length = 0;
    palace.state.delayMs = 0;
    palace.state.failNext = 0;
    palace.state.toolDelays = {};
    palace.state.toolErrors = {};
    palace.state.searchResults = [hit("drawer_decisions_r_1", "decisions", 0.4, "Deploy window is Tuesday.")];
  });

  test("one and two consecutive timeouts start no back-off; the next recall searches", async () => {
    palace.state.delayMs = 400;
    const api = setup({ recallTimeoutMs: 200 });
    assert.equal(await recall(api), undefined);
    const second = await searched(() => recall(api));
    assert.ok(second.searched, "the turn after one timeout searched");
    assert.equal(second.result, undefined);
    assert.doesNotMatch(status(api), /back-off \d/, "no back-off skip yet");
    assert.match(status(api), /^  recall back-off: not yet, 2 failures in a row, last timeout$/m);
    palace.state.delayMs = 0;
    await palace.settle();
    assert.match((await recall(api)).prependContext, /Deploy window is Tuesday/, "the third turn searched and got hits");
    assert.match(status(api), /skipped: timeout 2$/m);
    assert.doesNotMatch(status(api), /recall back-off:/, "the success reset the count");
    assert.deepEqual(warns(api), [], "sub-threshold failures don't warn");
    assert.equal(infos(api, /recall failed for agent main/).length, 1, "one info line for the streak, not one per failure");
  });

  test("three timeouts trip it: recall skips as back-off for the first delay, then tries again", async (t) => {
    palace.state.delayMs = 400;
    const api = setup({ recallTimeoutMs: 200 });
    const time = clock(t);
    for (let i = 0; i < 3; i++) assert.ok((await searched(() => recall(api))).searched, `timeout ${i + 1} reached the palace`);
    const calls = searches();
    const tripWarns = warns(api);
    assert.equal(tripWarns.length, 1, "one warn when it trips");
    assert.match(tripWarns[0], /^mempalace-memory: recall failed 3 times in a row for agent main, backing off 5s \(doubling up to 60s while it keeps failing\): /);
    assert.equal(await recall(api), undefined);
    time.now += 4_999;
    assert.equal(await recall(api), undefined);
    assert.equal(searches(), calls, "no request while open");
    assert.match(status(api), /skipped: back-off 2, timeout 3$/m);
    assert.match(status(api), /^  recall back-off: backing off 1s after 3 failures in a row, last timeout$/m);
    time.now += 1;
    assert.match(status(api), /^  recall back-off: window over, next recall retries, after 3 failures in a row, last timeout$/m);
    palace.state.delayMs = 0;
    await palace.settle();
    assert.match((await recall(api)).prependContext, /Deploy window is Tuesday/, "half-open probe searched");
  });

  test("continued failures grow the delay to the 60 s cap, with one warn in total", async (t) => {
    const api = setup();
    const time = clock(t);
    failing(true);
    const delays = [];
    for (let i = 0; i < 8; i++) {
      const attempt = await searched(() => recall(api));
      assert.equal(attempt.result, undefined);
      assert.ok(attempt.searched, `failure ${i + 1} reached the palace`);
      const before = searches();
      const open = status(api).match(/backing off (\d+)s after (\d+) failures/);
      if (open) {
        delays.push(Number(open[1]));
        // Just before the window ends recall still skips; at its end the next turn probes again.
        time.now += Number(open[1]) * 1000 - 1;
        assert.equal(await recall(api), undefined);
        assert.equal(searches(), before, "skipped while open");
        time.now += 1;
      }
    }
    assert.deepEqual(delays, [5, 10, 20, 40, 60, 60]);
    assert.match(status(api), /recall back-off: window over, next recall retries, after 8 failures in a row, last http$/m);
    assert.equal(warns(api).length, 1, "re-opens don't warn again");
  });

  test("a success closes it (one info line) and resets the count", async (t) => {
    const api = setup();
    const time = clock(t);
    failing(true);
    for (let i = 0; i < 3; i++) await recall(api);
    assert.equal((await searched(() => recall(api))).searched, false, "open");
    failing(false);
    time.now += 5_000;
    assert.match((await recall(api)).prependContext, /Deploy window/);
    assert.equal(infos(api, /recall recovered for agent main after 3 failures in a row; back-off cleared/).length, 1);
    assert.doesNotMatch(status(api), /recall back-off:/);
    // The count starts over: two more failures don't back off.
    failing(true);
    await recall(api);
    await recall(api);
    failing(false);
    assert.match((await recall(api)).prependContext, /Deploy window/);
    assert.equal(infos(api, /recall recovered/).length, 1, "closing a breaker that never tripped logs nothing");
    assert.equal(warns(api).length, 1);
  });

  test("tool errors never trip it and don't reset the count", async (t) => {
    const api = setup();
    clock(t);
    palace.state.toolErrors = { mempalace_search: "wing name rejected" };
    for (let i = 0; i < 5; i++) assert.equal((await memoryRecall(api)).details.error, "tool");
    assert.doesNotMatch(status(api), /recall back-off:/);
    palace.state.toolErrors = {};
    assert.match((await recall(api)).prependContext, /Deploy window/, "still searching after five tool errors");
    // Two transport failures, a tool error, then one more transport failure: the third in a row trips.
    failing(true);
    await recall(api);
    await recall(api);
    failing(false);
    palace.state.toolErrors = { mempalace_search: "wing name rejected" };
    assert.equal((await memoryRecall(api)).details.error, "tool");
    palace.state.toolErrors = {};
    failing(true);
    await recall(api);
    assert.match(status(api), /recall back-off: backing off 5s after 3 failures in a row, last http/);
  });

  test("auto-recall, memory_recall and memory.search share one breaker per agent", async (t) => {
    const api = setup();
    const time = clock(t);
    const provider = await open(api);
    failing(true);
    assert.equal(await recall(api), undefined);
    assert.equal((await memoryRecall(api)).details.error, "http");
    await assert.rejects(provider.search({ query: "deploy" }), /search failed \(http\)/);
    // The third failure (from memory.search) tripped it for every path.
    assert.equal(await recall(api), undefined);
    assert.equal((await memoryRecall(api)).details.error, "back-off");
    const calls = searches();
    await assert.rejects(provider.search({ query: "deploy" }), /back-off/);
    assert.equal(searches(), calls, "no search while open");
    failing(false);
    assert.equal((await provider.health()).status, "degraded", "the status probe answers, recall is backing off");
    // Another agent is unaffected.
    const other = await api.tools.get("memory_recall")({ agentId: "ops", sessionKey: "agent:ops:discord:direct:1", memoryAudience: { kind: "owner-private", agentId: "ops" } })
      .execute("t", { query: "deploy window" });
    assert.notEqual(other.details.error, "back-off");
    // A success on one path closes it for the others.
    time.now += 5_000;
    assert.ok((await provider.search({ query: "deploy" })).hits.length > 0);
    assert.match((await recall(api)).prependContext, /Deploy window/);
    assert.equal((await memoryRecall(api)).details.count, 1);
    assert.equal((await provider.health()).status, "ready");
  });

  test("a failed memory_forget search counts toward the breaker: 2 recall timeouts + 1 forget timeout trip it", async (t) => {
    palace.state.delayMs = 400;
    const api = setup({ recallTimeoutMs: 200 });
    clock(t);
    assert.equal(await recall(api), undefined);
    assert.equal(await recall(api), undefined);
    assert.doesNotMatch(status(api), /backing off/, "two failures: not yet");
    const forgot = await memoryForget(api);
    assert.equal(forgot.details.status, "failed");
    assert.equal(forgot.details.error, "timeout");
    const tripWarns = warns(api).filter((m) => /recall failed 3 times in a row for agent main, backing off 5s/.test(m));
    assert.equal(tripWarns.length, 1, "the forget timeout was the third failure in a row and tripped it");
    assert.match(status(api), /^  recall back-off: backing off 5s after 3 failures in a row, last timeout$/m);
    assert.match(status(api), /^  forget: 0 deleted, 0 candidate lists, 0 refused, 0 not found, 1 failed$/m, "still counted as a forget failure");
    assert.match(warns(api).join("\n"), /memory_forget failed for agent main: /, "forget keeps its own warn line");
    palace.state.delayMs = 0;
    await palace.settle();
    const calls = searches();
    assert.equal(await recall(api), undefined, "recall skips while open");
    assert.equal((await memoryForget(api)).details.error, "back-off", "forget by query backs off too");
    assert.equal(searches(), calls, "no search while open");
  });

  test("a successful memory_forget search resets the count; a forget tool error neither counts nor resets", async (t) => {
    const api = setup();
    clock(t);
    failing(true);
    await recall(api);
    await recall(api);
    failing(false);
    assert.match(status(api), /recall back-off: not yet, 2 failures in a row, last http/);
    assert.equal((await memoryForget(api)).details.action, "none", "the forget search succeeded (no own candidates)");
    assert.doesNotMatch(status(api), /recall back-off:/, "the forget search's success reset the count");
    // Two transport failures, a forget tool error, then one more: the third transport failure in a row trips.
    failing(true);
    await recall(api);
    await recall(api);
    failing(false);
    palace.state.toolErrors = { mempalace_search: "wing name rejected" };
    assert.equal((await memoryForget(api)).details.error, "tool");
    palace.state.toolErrors = {};
    assert.match(status(api), /recall back-off: not yet, 2 failures in a row, last http/, "the tool error didn't count or reset");
    failing(true);
    await recall(api);
    assert.match(status(api), /recall back-off: backing off 5s after 3 failures in a row, last http/);
  });

  test("status shows reason codes only, and stop clears the breaker", async (t) => {
    const api = setup();
    clock(t);
    palace.state.toolErrors = {};
    failing(true);
    for (let i = 0; i < 3; i++) await recall(api);
    failing(false);
    const text = status(api);
    assert.match(text, /^  recall back-off: backing off 5s after 3 failures in a row, last http$/m);
    assert.ok(!text.includes(palace.url) && !text.includes(API_KEY));
    await api.services[0].stop();
    assert.doesNotMatch(status(api), /recall back-off:/);
  });
});
