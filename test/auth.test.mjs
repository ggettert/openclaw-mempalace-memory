import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import entry from "../dist/index.js";
import { ConfigError, parseConfig } from "../dist/config.js";
import { McpHttpClient } from "../dist/mcp-client.js";
import { API_KEY, createApi, humanCtx, startMockPalace, toolAuthority, turn, until } from "./helpers.mjs";

const recall = (api, prompt = "deploy window decision") =>
  api.hooks.get("before_prompt_build").handler({ prompt, messages: [] }, { ...humanCtx, toolAuthority });
const capture = (api) => api.hooks.get("agent_end").handler({ runId: humanCtx.runId, messages: turn(), success: true }, humanCtx);
const register = (config) => {
  const api = createApi(config);
  entry.register(api);
  return api;
};

describe("authScheme", () => {
  const palaces = {};
  before(async () => {
    for (const scheme of ["bearer", "x-api-key", "none"]) palaces[scheme] = await startMockPalace({ authScheme: scheme });
  });
  after(async () => Promise.all(Object.values(palaces).map((p) => p.close())));

  test("defaults to bearer, matching official mempalace serve", () => {
    assert.equal(parseConfig({ url: "https://p.example/mcp", apiKey: "k" }).authScheme, "bearer");
    assert.equal(parseConfig({ url: "https://p.example/mcp", apiKey: "k", authScheme: "x-api-key" }).authScheme, "x-api-key");
    for (const authScheme of ["Bearer", "basic", "", 1, null]) {
      assert.throws(() => parseConfig({ url: "https://p.example/mcp", apiKey: "k", authScheme }), ConfigError);
    }
  });

  test("bearer sends only Authorization: Bearer <key>", async () => {
    const palace = palaces.bearer;
    const client = new McpHttpClient({ url: palace.url, apiKey: async () => API_KEY });
    await client.callTool("mempalace_status", {}, 2000);
    client.close();
    assert.ok(palace.state.requests.length >= 3, "initialize, initialized, tools/call");
    for (const r of palace.state.requests) {
      assert.equal(r.authorization, `Bearer ${API_KEY}`);
      assert.equal(r.xApiKey, undefined);
    }
  });

  test("x-api-key sends only X-Api-Key: <key>", async () => {
    const palace = palaces["x-api-key"];
    const client = new McpHttpClient({ url: palace.url, apiKey: async () => API_KEY, authScheme: "x-api-key" });
    await client.callTool("mempalace_status", {}, 2000);
    client.close();
    for (const r of palace.state.requests) {
      assert.equal(r.xApiKey, API_KEY);
      assert.equal(r.authorization, undefined);
    }
  });

  test("the wrong scheme is an auth error that never carries the key", async () => {
    for (const [scheme, palace] of [["x-api-key", palaces.bearer], ["bearer", palaces["x-api-key"]]]) {
      const client = new McpHttpClient({ url: palace.url, apiKey: async () => API_KEY, authScheme: scheme });
      await assert.rejects(client.callTool("mempalace_status", {}, 2000), (e) =>
        e.kind === "auth" && e.message === "authentication rejected (HTTP 401)" && !`${e.message} ${e.detail ?? ""}`.includes(API_KEY));
      client.close();
    }
  });

  test("the plugin sends the configured scheme on recall and capture", async () => {
    for (const scheme of ["bearer", "x-api-key"]) {
      const palace = palaces[scheme];
      palace.state.requests.length = 0;
      const api = register({ url: palace.url, apiKey: API_KEY, authScheme: scheme });
      await recall(api);
      await capture(api);
      assert.ok(await until(() => palace.toolCalls("mempalace_add_drawer").length === 1));
      assert.ok(palace.toolCalls("mempalace_search").length > 0);
      assert.ok(palace.state.requests.every((r) => r.apiKey === API_KEY));
      await api.services[0].stop?.();
    }
  });

  test("a bearer key the server rejects never reaches logs or status", async () => {
    const api = register({ url: palaces.bearer.url, apiKey: "wrong-bearer-secret" });
    assert.equal(await recall(api), undefined);
    const status = await api.commands.get("mempalace_status").handler({ ...humanCtx, args: "" });
    const text = JSON.stringify([api.logs, status]);
    assert.ok(!text.includes("wrong-bearer-secret"));
    assert.ok(!text.includes("Bearer"));
    await api.services[0].stop?.();
  });
});

describe("optional apiKey on loopback", () => {
  let palace;
  before(async () => {
    palace = await startMockPalace({ authScheme: "none" });
  });
  after(async () => palace.close());

  test("a loopback url may omit apiKey; anything else still requires it", () => {
    for (const url of ["http://127.0.0.1:8765/mcp", "http://localhost:8765/mcp", "http://[::1]:8765/mcp", "https://LOCALHOST/mcp"]) {
      const cfg = parseConfig({ url });
      assert.equal(cfg.apiKey, undefined, url);
      assert.equal(cfg.authScheme, "bearer");
    }
    for (const url of ["https://p.example/mcp", "https://127.0.0.1.nip.io/mcp", "https://localhost.example/mcp", "https://10.0.0.5/mcp"]) {
      assert.throws(() => parseConfig({ url }), (e) => e instanceof ConfigError && /apiKey is required unless the url is loopback/.test(e.message), url);
    }
    // Omitted is not the same as empty: an empty or blank key is still a mistake.
    for (const apiKey of ["", "   ", null]) assert.throws(() => parseConfig({ url: "http://127.0.0.1:8765/mcp", apiKey }), ConfigError);
  });

  test("a non-loopback config without a key registers only the placeholder service", () => {
    const api = register({ url: "https://p.example/mcp" });
    assert.equal(api.tools.size, 0);
    assert.equal(api.hooks.size, 0);
    assert.equal(api.services.length, 1);
    api.services[0].start();
    assert.match(api.logs.at(-1)[1], /disabled until configured/);
  });

  test("without a key no auth header is sent, and recall and capture work", async () => {
    const api = register({ url: palace.url });
    await recall(api);
    await capture(api);
    assert.ok(await until(() => palace.toolCalls("mempalace_add_drawer").length === 1));
    assert.ok(palace.toolCalls("mempalace_search").length > 0);
    for (const r of palace.state.requests) {
      assert.equal(r.authorization, undefined);
      assert.equal(r.xApiKey, undefined);
      // Official serve pins Host to loopback and refuses foreign Origins on a loopback bind.
      assert.match(r.host, /^127\.0\.0\.1:\d+$/);
      assert.equal(r.origin, undefined);
    }
    await api.services[0].stop?.();
  });
});
