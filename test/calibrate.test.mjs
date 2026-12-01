import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { promisify } from "node:util";
import { calibrate, main, matches, parseArgs, parseQuestions, recommend, report, score } from "../scripts/calibrate.mjs";
import { parseConfig } from "../dist/config.js";
import { McpHttpClient } from "../dist/mcp-client.js";
import { API_KEY, hit, startMockPalace } from "./helpers.mjs";

const run = promisify(execFile);
const SCRIPT = new URL("../scripts/calibrate.mjs", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "calibrate-"));
const file = (name, text) => {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

let palace;
before(async () => {
  palace = await startMockPalace();
});
after(async () => palace.close());
beforeEach(async () => {
  await palace.settle();
  palace.state.requests.length = 0;
  // Relevant memories at 0.15-0.5, noise from 0.62 up, like the spot check. The mock ignores the
  // query, so results are picked by keyword.
  const deploy = hit("drawer_decisions_deploy_1", "decisions", 0.15, "Deploy window is Tuesday.", "deploy");
  const byKeyword = {
    deploy: [
      deploy,
      hit("drawer_source-x_code_3", "source-x", 0.3, "function deploy() {}", "code"),
      hit("drawer_openclaw_conversations_other_6", "openclaw_conversations", 0.2, "another agent's turn", "other"),
      hit("drawer_misc_r_4", "misc", 0.62, "SECRET-ISH NOISE TEXT"),
    ],
    billing: [hit("drawer_people_billing_2", "people", 0.5, "Ana maintains billing.", "billing"), hit("drawer_misc_r_5", "misc", 0.7, "more noise")],
    France: [hit("drawer_misc_r_4", "misc", 0.63, "SECRET-ISH NOISE TEXT"), hit("drawer_misc_r_5", "misc", 0.72, "more noise")],
  };
  palace.state.searchResults = (args) => Object.entries(byKeyword).find(([word]) => args.query.includes(word))?.[1] ?? [];
});

const QUESTIONS = [
  { query: "what did we decide about the deploy window?", expect: ["drawer_decisions_deploy_1"] },
  { query: "who maintains the billing service?", expect: ["people/billing"] },
  { query: "what's the capital of France?", expect: [] },
  { query: "ok", expect: [] },
];

describe("calibration script", () => {
  test("parses arguments and question files, naming lines without echoing them", () => {
    assert.deepEqual(parseArgs(["q.jsonl", "--cutoffs", "0.6,0.4,0.4"]).cutoffs, [0.4, 0.6]);
    assert.equal(parseArgs(["q.jsonl"]).cutoffs.length, 13);
    assert.throws(() => parseArgs([]), /missing questions file/);
    assert.throws(() => parseArgs(["q", "--cutoffs", "0.6,abc"]), /--cutoffs/);
    assert.throws(() => parseArgs(["q", "--write"]), /unknown option --write/);
    assert.equal(parseQuestions(jsonl(QUESTIONS) + "\n\n").length, 4);
    assert.throws(() => parseQuestions('{"query":"x"}'), /line 1: "expect"/);
    assert.throws(() => parseQuestions('\n{"query": "private words", "expect": [1]}'), (e) => /line 2/.test(e.message) && !e.message.includes("private"));
    assert.throws(() => parseQuestions("not json with a secret"), (e) => !e.message.includes("secret"));
  });

  test("expectations match drawer ids, wing/room, wing/* and room prefixes", () => {
    const h = { id: "drawer_x", wing: "my_wing", room: "Deploy-Notes" };
    assert.ok(matches("drawer_x", h));
    assert.ok(!matches("drawer_y", h));
    assert.ok(matches("my-wing/deploy-notes", h), "wing spelling and case are normalized");
    assert.ok(matches("my_wing/*", h));
    assert.ok(matches("my_wing/deploy*", h));
    assert.ok(!matches("my_wing/notes", h));
    assert.ok(!matches("other/deploy-notes", h));
  });

  test("scores precision, recall and noise per cut-off and recommends the middle of the best F1", () => {
    const results = [
      { expect: ["a"], injected: new Map([[0.4, [{ id: "a" }]], [0.6, [{ id: "a" }, { id: "n" }]]]) },
      { expect: ["b"], injected: new Map([[0.4, []], [0.6, [{ id: "b" }]]]) },
      { expect: [], injected: new Map([[0.4, []], [0.6, [{ id: "n" }]]]) },
    ];
    const [low, high] = [score(results, 0.4), score(results, 0.6)];
    assert.deepEqual([low.precision, low.recall, low.hitRate, low.noiseRate], [1, 0.5, 0.5, 0]);
    assert.deepEqual([high.precision, high.recall, high.noiseRate], [0.5, 1, 1]);
    assert.equal(recommend([low, high]).cutoff, 0.4, "equal F1 (0.67): the lower middle of the tie");
    const plateau = [0.4, 0.5, 0.55, 0.6, 0.65].map((cutoff, i) => ({ cutoff, recall: 1, f1: [0.6, 1, 1, 1, 0.7][i] }));
    assert.equal(recommend(plateau).cutoff, 0.55, "the middle of a plateau keeps a margin both ways");
    assert.equal(recommend([score([{ expect: [], injected: new Map([[0.4, []]]) }], 0.4)]), undefined);
  });

  test("runs the plugin's search path: scope, isolation, probe margin, limit; search only", async () => {
    const cfg = parseConfig({ url: palace.url, apiKey: "unused" });
    const client = new McpHttpClient({ url: palace.url, apiKey: async () => API_KEY });
    const questions = parseQuestions(jsonl(QUESTIONS));
    const { results, rows, recommended } = await calibrate({ client, cfg, agentId: "main", questions, cutoffs: [0.4, 0.55, 0.65, 0.75], timeoutMs: 2000 });
    client.close();
    const searches = palace.toolCalls("mempalace_search");
    assert.ok(searches.length > 0);
    assert.ok(palace.state.requests.every((r) => r.method !== "tools/call" || r.tool === "mempalace_search"), "never anything but search");
    assert.ok(searches.every((s) => s.args.max_distance === 0.95), "widest cut-off plus the 0.2 probe margin");
    assert.equal(searches.filter((s) => s.args.query === "ok").length, 0, "short questions aren't searched, like auto-recall");
    assert.ok(results[3].short);
    const ids = (r, c) => r.injected.get(c).map((h) => h.id);
    assert.deepEqual(ids(results[0], 0.4), ["drawer_decisions_deploy_1"], "source-* excluded, other agents' archive rooms hidden");
    assert.deepEqual(ids(results[0], 0.75), ["drawer_decisions_deploy_1", "drawer_misc_r_4"]);
    assert.deepEqual(ids(results[1], 0.4), []);
    assert.deepEqual(ids(results[2], 0.75), ["drawer_misc_r_4", "drawer_misc_r_5"]);
    assert.deepEqual(rows.map((r) => r.noiseRate), [0, 0, 1 / 2, 1 / 2]);
    assert.equal(recommended.cutoff, 0.55);
    assert.equal(rows[1].recall, 1);
  });

  test("CLI: summary with ids and distances only; content and questions only with --show", async () => {
    const questions = file("q.jsonl", jsonl(QUESTIONS));
    const env = { ...process.env, MEMPALACE_URL: palace.url, MEMPALACE_API_KEY: API_KEY };
    const { stdout } = await run(process.execPath, [SCRIPT, questions, "--cutoffs", "0.4,0.55,0.65"], { env });
    assert.match(stdout, /^mempalace calibration: 4 questions \(2 expect a memory, 2 expect none\), agent main, k=3$/m);
    assert.match(stdout, /^cutoff  precision@3  recall@3  hit-rate  noise  avg-injected  f1$/m);
    assert.match(stdout, /^0\.55    1\.00         1\.00      1\.00      0\.00   0\.50          1\.00$/m);
    assert.match(stdout, /^recommended maxDistance: 0\.55 /m);
    assert.match(stdout, /^configured maxDistance: 0\.6$/m);
    assert.match(stdout, /not searched \(under 3 words, like auto-recall\): line 4/);
    assert.match(stdout, /^ {4}\+ 0\.150 decisions\/deploy drawer_decisions_deploy_1$/m);
    for (const content of ["Deploy window is Tuesday", "NOISE TEXT", "capital of France", API_KEY, palace.url]) {
      assert.ok(!stdout.includes(content), `output must not contain ${content}`);
    }
    const shown = (await run(process.execPath, [SCRIPT, questions, "--show", "--cutoffs", "0.65"], { env })).stdout;
    assert.match(shown, /query: what's the capital of France\?/);
    assert.match(shown, /SECRET-ISH NOISE TEXT/);
    const json = JSON.parse((await run(process.execPath, [SCRIPT, questions, "--json", "--cutoffs", "0.4,0.55"], { env })).stdout);
    assert.equal(json.recommendedMaxDistance, 0.55);
    assert.equal(json.questions[0].query, undefined);
    assert.equal(json.questions[0].injected["0.4"][0].text, undefined);
  });

  test("CLI: --config applies the operator's scope; errors exit 2 without echoing secrets", async () => {
    const questions = file("q2.jsonl", jsonl(QUESTIONS));
    const config = file("c.json", JSON.stringify({ excludeWings: [], recallLimit: 2, apiKey: "ignored-key", url: "https://ignored.example/mcp" }));
    const env = { ...process.env, MEMPALACE_URL: palace.url, MEMPALACE_API_KEY: API_KEY };
    const { stdout } = await run(process.execPath, [SCRIPT, questions, "--config", config, "--cutoffs", "0.4"], { env });
    assert.match(stdout, /k=2$/m);
    assert.match(stdout, /drawer_source-x_code_3/, "excludeWings from --config");
    assert.ok(palace.state.requests.every((r) => r.apiKey === API_KEY), "the key comes from the environment");

    const fail = (args, e) => run(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...e } }).then(
      () => assert.fail("should exit non-zero"),
      (error) => error,
    );
    const noUrl = await fail([questions], { MEMPALACE_URL: "", MEMPALACE_API_KEY: API_KEY });
    assert.equal(noUrl.code, 2);
    assert.match(noUrl.stderr, /set MEMPALACE_URL/);
    const badKey = await fail([questions], { MEMPALACE_URL: palace.url, MEMPALACE_API_KEY: "two words-secret" });
    assert.equal(badKey.code, 2);
    assert.ok(!badKey.stderr.includes("words-secret"));
    const rejected = await fail([questions], { MEMPALACE_URL: palace.url, MEMPALACE_API_KEY: "wrong-key-value" });
    assert.equal(rejected.code, 1);
    assert.match(rejected.stderr, /^calibrate: authentication rejected \(HTTP 401\)$/m);
    assert.ok(!rejected.stderr.includes("wrong-key-value") && !rejected.stderr.includes(palace.url));
  });

  test("--agent is normalized like OpenClaw agent ids", () => {
    assert.equal(parseArgs(["q.jsonl", "--agent", " Main "]).agent, "main");
    assert.equal(parseArgs(["q.jsonl"]).agent, "main");
  });

  test("the report neutralizes server-supplied drawer ids (no terminal escapes)", () => {
    const cfg = parseConfig({ url: palace.url, apiKey: API_KEY });
    const evil = "drawer_\u001b]0;pwned\u0007\u001b[2J\u001b[31mFAKE OK\nok 1.00";
    const results = [{ line: 1, query: "q q q", expect: [], short: false, injected: new Map([[0.6, [{ id: evil, wing: "w", room: "r", text: "t", distance: 0.2 }]]]) }];
    const out = report({ results, rows: [{ cutoff: 0.6, f1: 0, avgInjected: 1 }], recommended: undefined }, { cfg, agentId: "main", show: false });
    assert.ok(!/[\u0000-\u001f\u007f]/.test(out.replace(/\n/g, "")), "no control characters");
    assert.ok(!out.includes("\nok 1.00"), "an id can't start a line of its own");
    assert.match(out, /drawer_ \]0;pwned/);
  });

  test("--help needs no palace", async () => {
    const lines = [];
    assert.equal(await main(["--help"], {}, (l) => lines.push(l)), 0);
    assert.match(lines[0], /Read-only/);
  });
});
