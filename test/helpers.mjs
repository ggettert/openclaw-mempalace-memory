import { createHash } from "node:crypto";
import http from "node:http";

export const API_KEY = "test-key-123";

/**
 * Loopback MemPalace MCP mock: JSON responses, deterministic drawer ids. Auth like official
 * `mempalace serve` (`Authorization: Bearer`) by default; `authScheme: "x-api-key"` checks
 * `X-Api-Key` instead and `"none"` accepts any request (a tokenless loopback server).
 */
export async function startMockPalace(opts = {}) {
  const authScheme = opts.authScheme ?? "bearer";
  const state = {
    requests: [],
    drawers: new Map(),
    delayMs: 0,
    failNext: 0,
    toolDelays: {},
    toolErrors: {},
    // A cold server: the next mempalace_search waits this long (model and index load), later ones don't.
    coldSearchMs: 0,
    searchResults: opts.searchResults ?? [],
    // A server that ignores the wing/room filter (to test the plugin's own per-hit checks).
    ignoreSearchFilters: false,
    // A tool error for some searches only: (args) => error text, or undefined to search.
    searchError: undefined,
    // Stateful MCP sessions: initialize issues an id; calls with an unknown id get 404.
    sessions: false,
    liveSessions: new Set(),
    nextSession: 1,
  };
  // Requests still being handled. A delayed request outlives the client call that gave up on it, and
  // when it wakes it acts on whatever state the next test set (it once consumed a later test's
  // failNext: issue #50). settle() waits for them so a test starts with none left over.
  const inflight = new Set();
  const handle = async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body || "{}");
    const bearer = /^Bearer (.*)$/.exec(req.headers.authorization ?? "")?.[1];
    state.requests.push({
      method: msg.method,
      tool: msg.params?.name,
      args: msg.params?.arguments,
      apiKey: authScheme === "x-api-key" ? req.headers["x-api-key"] : bearer,
      authorization: req.headers.authorization,
      xApiKey: req.headers["x-api-key"],
      host: req.headers.host,
      origin: req.headers.origin,
    });
    const key = authScheme === "x-api-key" ? req.headers["x-api-key"] : bearer;
    if (authScheme !== "none" && key !== API_KEY) {
      res.writeHead(401).end();
      return;
    }
    const session = req.headers["mcp-session-id"];
    if (state.sessions && msg.method !== "initialize" && !state.liveSessions.has(session)) {
      res.writeHead(404).end();
      return;
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    let delay = msg.method === "tools/call" ? (state.toolDelays[msg.params?.name] ?? state.delayMs) : 0;
    if (msg.params?.name === "mempalace_search" && state.coldSearchMs) {
      delay += state.coldSearchMs;
      state.coldSearchMs = 0;
    }
    if (delay) await new Promise((r) => setTimeout(r, delay));
    if (msg.method === "tools/call" && state.failNext > 0) {
      state.failNext--;
      res.writeHead(500).end();
      return;
    }
    const reply = (result) => {
      const headers = { "content-type": "application/json" };
      if (state.sessions && msg.method === "initialize") {
        headers["mcp-session-id"] = `s${state.nextSession++}`;
        state.liveSessions.add(headers["mcp-session-id"]);
      }
      res.writeHead(200, headers);
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    };
    const tool = (payload) => reply({ content: [{ type: "text", text: JSON.stringify(payload) }] });
    if (msg.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock" } });
    const args = msg.params?.arguments ?? {};
    // MemPalace reports argument and lookup problems as a tool result with {error}.
    if (state.toolErrors?.[msg.params?.name]) return tool({ error: state.toolErrors[msg.params.name] });
    switch (msg.params?.name) {
      case "mempalace_status":
        return tool({ total_drawers: 42, wings: { a: 1 } });
      case "mempalace_search": {
        // Like MemPalace (date_window.parse_window): a window whose since isn't earlier than before is refused.
        if (args.since && args.before && Date.parse(args.since) >= Date.parse(args.before)) {
          return tool({ error: `since ('${args.since}') must be earlier than before ('${args.before}')` });
        }
        const refused = state.searchError?.(args);
        if (refused) return tool({ error: refused });
        // searchResults may be a function of the search arguments (for query-dependent results).
        const pool = typeof state.searchResults === "function" ? state.searchResults(args) : state.searchResults;
        const results = pool
          .filter((r) => state.ignoreSearchFilters || !args.wing || r.wing === args.wing)
          .filter((r) => state.ignoreSearchFilters || !args.room || r.room === args.room)
          // Like MemPalace: drawers without a filed_at are excluded while since is set.
          .filter((r) => state.ignoreSearchFilters || !args.since || (r.filed_at !== undefined && Date.parse(r.filed_at) >= Date.parse(args.since)))
          .filter((r) => state.ignoreSearchFilters || !args.before || (r.filed_at !== undefined && Date.parse(r.filed_at) < Date.parse(args.before)))
          .filter((r) => !args.max_distance || r.distance <= args.max_distance)
          .slice(0, args.limit ?? 5);
        return tool({ query: args.query, results });
      }
      case "mempalace_get_drawer": {
        const d = state.drawers.get(args.drawer_id) ?? state.searchResults.find((r) => r.drawer_id === args.drawer_id);
        if (!d) return tool({ error: `Drawer not found: ${args.drawer_id}` });
        // A stored drawer may carry `metadata` (a chunk's parent_drawer_id) and `chunk_ids` (a logical
        // drawer split into chunks), like MemPalace's get_drawer payload.
        return tool({
          drawer_id: args.drawer_id,
          content: d.content ?? d.text,
          wing: d.wing,
          room: d.room,
          metadata: d.metadata ?? {},
          ...(d.chunk_ids ? { chunks: d.chunk_ids.length, chunk_ids: d.chunk_ids } : {}),
        });
      }
      case "mempalace_delete_drawer": {
        // Like MemPalace: a logical id removes its chunk rows too; a chunk id removes that row only.
        const d = state.drawers.get(args.drawer_id);
        if (!d) return tool({ success: false, error: `Drawer not found: ${args.drawer_id}` });
        const ids = [args.drawer_id, ...(d.chunk_ids ?? [])];
        for (const id of ids) state.drawers.delete(id);
        if (Array.isArray(state.searchResults)) state.searchResults = state.searchResults.filter((r) => !ids.includes(r.drawer_id));
        return tool({ success: true, drawer_id: args.drawer_id, deleted_ids: ids, chunks_deleted: d.chunk_ids?.length ?? 1 });
      }
      case "mempalace_add_drawer": {
        const hash = createHash("sha256").update(`${args.wing}|${args.room}|${args.content}`).digest("hex").slice(0, 24);
        const id = `drawer_${args.wing}_${args.room}_${hash}`;
        if (state.drawers.has(id)) return tool({ success: true, reason: "already_exists", drawer_id: id });
        state.drawers.set(id, { ...args });
        return tool({ success: true, drawer_id: id, wing: args.wing, room: args.room, chunks: 1 });
      }
      default:
        return tool({ error: "unknown tool" });
    }
  };
  const server = http.createServer((req, res) => {
    const done = handle(req, res).finally(() => inflight.delete(done));
    inflight.add(done);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  return {
    url,
    state,
    toolCalls: (name) => state.requests.filter((r) => r.tool === name),
    /** Resolves once no request is being handled, including ones a client already gave up on. */
    settle: async (ms = 5000) => {
      const end = Date.now() + ms;
      while (inflight.size > 0) {
        if (Date.now() > end) throw new Error(`mock palace: ${inflight.size} request(s) still in flight after ${ms}ms`);
        await Promise.race([Promise.allSettled([...inflight]), new Promise((r) => setTimeout(r, 50))]);
      }
    },
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}

export function hit(id, wing, distance, text = `memory ${id}`, room = "r") {
  return { drawer_id: id, wing, room, text, distance, similarity: 1 - distance };
}

/** Records everything the plugin registers so tests can drive hooks, tools and services. */
export function createApi(pluginConfig, extra = {}) {
  const logs = [];
  const api = {
    id: "mempalace-memory",
    version: "9.9.9-test",
    pluginConfig,
    logs,
    services: [],
    commands: new Map(),
    tools: new Map(),
    // hooks: first registration per name; handlers: every registration, in order (see emit).
    hooks: new Map(),
    handlers: new Map(),
    capabilities: [],
    logger: {
      debug: (m) => logs.push(["debug", m]),
      info: (m) => logs.push(["info", m]),
      warn: (m) => logs.push(["warn", m]),
      error: (m) => logs.push(["error", m]),
    },
    runtime: {
      config: {
        current: () => ({ plugins: { entries: { "mempalace-memory": { enabled: true, config: api.pluginConfig } } }, ...extra.config }),
      },
    },
    registerService: (s) => api.services.push(s),
    registerCommand: (c) => api.commands.set(c.name, c),
    registerMemoryCapability: (c) => api.capabilities.push(c),
    registerTool: (factory, opts) => api.tools.set(opts.name, factory),
    on: (name, handler, opts) => {
      if (!api.hooks.has(name)) api.hooks.set(name, { handler, opts });
      api.handlers.set(name, [...(api.handlers.get(name) ?? []), { handler, opts }]);
    },
  };
  return api;
}

/**
 * Runs every handler registered for a hook, like the host's plain hook runner. Handlers registered
 * with requiresToolAuthority only run when ctx carries a toolAuthority (the authorized build).
 */
export async function emit(api, name, event, ctx) {
  const results = [];
  for (const { handler, opts } of api.handlers.get(name) ?? []) {
    if (opts?.requiresToolAuthority && !ctx.toolAuthority) continue;
    results.push(await handler(event, ctx));
  }
  return results;
}

export const toolAuthority = { fingerprint: "t", allows: () => true, assertActive() {} };

// Embedded-runner agent_end context (buildEmbeddedAgentHookContext): always reports `sandboxed`.
export const humanCtx = {
  agentId: "main",
  sessionKey: "agent:main:discord:direct:123",
  sessionId: "s1",
  runId: "run-1",
  trigger: "user",
  channel: "discord",
  sandboxed: false,
  memoryAudience: { kind: "owner-private", agentId: "main" },
};

export function turn(user = "What did we decide about the deploy window?", assistant = "We chose Tuesdays.") {
  return [
    { role: "user", content: [{ type: "text", text: user }], timestamp: 1763683200000 },
    { role: "assistant", content: [{ type: "text", text: assistant }] },
  ];
}

export const until = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
};
