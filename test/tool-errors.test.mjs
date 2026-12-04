// Tool-level errors (`McpError` kind "tool") carry a fixed reason code (issue #68): only the code
// reaches warn logs and /mempalace_status; the server's text stays in debug logs.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import entry from "../dist/index.js";
import { McpError, McpHttpClient, TOOL_REASONS, debugText, toolReason } from "../dist/mcp-client.js";
import { API_KEY, createApi, hit, humanCtx, startMockPalace, toolAuthority } from "./helpers.mjs";

let palace;
const setup = (extra = {}) => {
  const api = createApi({ url: palace.url, apiKey: API_KEY, ...extra });
  entry.register(api);
  return api;
};
const recall = (api, ctx = {}) =>
  api.hooks.get("before_prompt_build").handler({ prompt: "deploy window decision", messages: [] }, { ...humanCtx, toolAuthority, ...ctx });
const status = async (api) => (await api.commands.get("mempalace_status").handler({})).text;
const ownerTool = { agentId: "main", sessionKey: humanCtx.sessionKey, memoryAudience: humanCtx.memoryAudience };

before(async () => {
  palace = await startMockPalace();
});
after(async () => palace.close());
beforeEach(async () => {
  await palace.settle();
  palace.state.requests.length = 0;
  palace.state.drawers.clear();
  palace.state.toolErrors = {};
  palace.state.searchResults = [hit("drawer_decisions_r_1", "decisions", 0.4, "Deploy window is Tuesday.")];
});

describe("toolReason", () => {
  test("each code maps from representative server payloads", () => {
    const cases = {
      timeout: ["Search timed out after 30s", "query timeout", "deadline exceeded while embedding"],
      "rate-limited": ["Rate limit exceeded, retry later", "429 Too Many Requests", "request throttled by proxy", "embedding quota exhausted"],
      "not-found": ["Drawer not found: drawer_x_y_1", "source not found: 'notes.md'", "collection mempalace_drawers does not exist", "unknown tool"],
      storage: [
        "database is locked",
        "sqlite3.OperationalError: disk I/O error",
        "Internal error: chroma HNSW segment reader failed",
        "palace integrity check failed after mine: malformed",
        "diverged index: rebuild with mempalace repair",
        "No space left on device",
      ],
      "invalid-argument": [
        "wing must be a non-empty string",
        "invalid mode 'x'; expected one of: projects, convos",
        "drawer_ids must not be empty",
        "tunnel_id is required",
        "cli_compatible cannot be combined with media/code task search",
        "sort must be 'storage' or 'recent', got 'x'",
      ],
      internal: ["Internal error", "unexpected exception in handler", "Traceback (most recent call last):"],
      unknown: ["", "something went sideways", "Duplicate check failed", "{}"],
    };
    for (const [code, texts] of Object.entries(cases)) {
      assert.ok(TOOL_REASONS.includes(code), code);
      for (const text of texts) assert.equal(toolReason(text), code, text);
    }
    assert.deepEqual([...TOOL_REASONS].sort(), ["internal", "invalid-argument", "not-found", "rate-limited", "storage", "timeout", "unknown"]);
  });

  test("matches whole words only, on the clipped text", () => {
    assert.equal(toolReason("unlocked"), "unknown");
    assert.equal(toolReason("invalidated cache"), "unknown");
    assert.equal(toolReason(`${"x ".repeat(150)}database is locked`), "unknown", "past the 200-character cut");
  });

  test("100 kB adversarial inputs run in linear time", () => {
    const n = 100_000;
    for (const input of [
      "a".repeat(n),
      "rate-".repeat(n / 5),
      "time ".repeat(n / 5),
      "no such ".repeat(n / 8),
      "\u0000".repeat(n),
      `${"must ".repeat(n / 5)}be`,
    ]) {
      const started = performance.now();
      toolReason(input);
      toolReason(debugText(input));
      assert.ok(performance.now() - started < 200);
    }
  });

  test("the client throws a tool error with the code in its message and the text in detail only", async () => {
    palace.state.toolErrors = { mempalace_search: "database is locked: /var/lib/palace/chroma.sqlite3" };
    const client = new McpHttpClient({ url: palace.url, apiKey: async () => API_KEY });
    const error = await client.callTool("mempalace_search", { query: "q" }, 2000).then(() => assert.fail("expected an error"), (e) => e);
    assert.ok(error instanceof McpError);
    assert.equal(error.kind, "tool");
    assert.equal(error.reason, "storage");
    assert.equal(error.message, "mempalace_search: tool error (storage)");
    assert.match(error.detail, /chroma\.sqlite3/);
    client.close();
  });
});

describe("tool error reasons in logs, status and tool results", () => {
  const RAW = "database is locked: /var/lib/palace/chroma.sqlite3 (secret-path-marker)";

  test("warn logs and status show only the code; counts per code; raw text is debug only", async () => {
    const api = setup();
    palace.state.toolErrors = { mempalace_search: RAW };
    assert.equal(await recall(api), undefined);
    const res = await api.tools.get("memory_recall")(ownerTool).execute("t", { query: "deploy window" });
    assert.equal(res.details.unavailable, true);
    assert.equal(res.details.error, "tool", "the model gets the class only");
    palace.state.toolErrors = { mempalace_search: "something went sideways" };
    await recall(api);
    palace.state.toolErrors = {};
    assert.ok((await recall(api)).prependContext, "no back-off from tool errors");

    assert.ok(api.logs.some(([level, m]) => level === "warn" && m === "mempalace-memory: recall failed for agent main: mempalace_search: tool error (storage)"));
    assert.ok(api.logs.some(([level, m]) => level === "warn" && m === "mempalace-memory: recall failed for agent main: mempalace_search: tool error (unknown)"));
    const text = await status(api);
    assert.match(text, /^palace: .*; last error tool \(unknown\) at \S+$/m);
    assert.match(text, /^palace tool errors: storage 2, unknown 1$/m);
    for (const out of [text, JSON.stringify(res), ...api.logs.map(([, m]) => m)]) {
      assert.ok(!out.includes("secret-path-marker") && !out.includes("chroma") && !out.includes("sideways"), out);
    }
  });

  test("with logLevel debug, the server text appears only on [debug] lines", async () => {
    const api = setup({ logLevel: "debug" });
    palace.state.toolErrors = { mempalace_search: RAW };
    await recall(api);
    const withRaw = api.logs.filter(([, m]) => m.includes("secret-path-marker"));
    assert.ok(withRaw.length > 0);
    assert.ok(withRaw.every(([, m]) => m.startsWith("mempalace-memory: [debug] ")));
  });

  test("errors other than tool errors carry no reason and no per-code line", async () => {
    const api = setup();
    palace.state.failNext = 1;
    await recall(api);
    const text = await status(api);
    assert.match(text, /last error http at /);
    assert.doesNotMatch(text, /palace tool errors/);
  });
});
