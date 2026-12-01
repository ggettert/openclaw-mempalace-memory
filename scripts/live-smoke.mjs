// Live smoke against a real MemPalace. Read-only unless --write; writes go only to the scratch wing
// and are deleted afterwards. Usage: MEMPALACE_URL=... MEMPALACE_API_KEY=... node scripts/live-smoke.mjs [--write]
// MEMPALACE_AUTH_SCHEME=x-api-key for a server that reads X-Api-Key (default bearer, like `mempalace serve`).
// `--check` needs no palace and no network: it only registers the plugin against this script's host
// stub and checks that everything the live run drives is there (CI runs it to keep the stub current).
import entry from "../dist/index.js";
import { McpHttpClient } from "../dist/mcp-client.js";
import { getDrawer, searchPalace } from "../dist/palace.js";

const SCRATCH = "openclaw_plugin_test";
const check = process.argv.includes("--check");
const url = check ? "https://palace.invalid/mcp" : process.env.MEMPALACE_URL;
if (!url) throw new Error("set MEMPALACE_URL (https://…/mcp) and MEMPALACE_API_KEY");
const write = process.argv.includes("--write");
// Unset MEMPALACE_API_KEY: no auth header (allowed only for a loopback url, like a tokenless `mempalace serve`).
const keyless = !check && process.env.MEMPALACE_API_KEY === undefined;
const apiKey = keyless ? undefined : { source: "env", provider: "default", id: "MEMPALACE_API_KEY" };
const authScheme = process.env.MEMPALACE_AUTH_SCHEME || "bearer";
const t0 = () => performance.now();
const ms = (start) => `${Math.round(performance.now() - start)}ms`;

const logs = [];
function pluginApi(config) {
  const api = {
    id: "mempalace-memory",
    version: "live-smoke",
    pluginConfig: config,
    services: [],
    commands: new Map(),
    tools: new Map(),
    hooks: new Map(),
    capabilities: [],
    logger: Object.fromEntries(["debug", "info", "warn", "error"].map((l) => [l, (m) => logs.push(`${l}: ${m}`)])),
    runtime: { config: { current: () => ({ plugins: { entries: { "mempalace-memory": { enabled: true, config } } } }) } },
    registerService: (s) => api.services.push(s),
    registerCommand: (c) => api.commands.set(c.name, c),
    registerMemoryCapability: (c) => api.capabilities.push(c),
    registerTool: (f, o) => api.tools.set(o.name, f),
    on: (n, h) => api.hooks.set(n, h),
  };
  entry.register(api);
  const failed = logs.find((l) => /registration failed|disabled until configured/.test(l));
  if (failed) throw new Error(`plugin did not register against the smoke stub: ${failed}`);
  return api;
}

// The host mints a memory audience per turn; the smoke runs as the agent owner's private chat.
const owner = { agentId: "main", memoryAudience: { kind: "owner-private", agentId: "main" } };

if (check) {
  const api = pluginApi({ url, apiKey, authScheme });
  const missing = [
    ...["before_prompt_build", "agent_end", "llm_input"].filter((h) => !api.hooks.has(h)).map((h) => `hook ${h}`),
    ...["memory_recall", "memory_store", "memory_forget"].filter((t) => !api.tools.get(t)?.({ ...owner, sessionKey: "agent:main:main" })).map((t) => `tool ${t}`),
    ...(api.commands.has("mempalace_status") ? [] : ["command mempalace_status"]),
    ...(api.capabilities[0]?.providerRuntime ? [] : ["memory capability"]),
    ...(api.services.length === 1 ? [] : ["service"]),
  ];
  if (missing.length) throw new Error(`smoke stub is out of date; missing: ${missing.join(", ")}`);
  console.log("live-smoke --check: plugin registers against the smoke stub (no network used)");
  process.exit(0);
}

const client = new McpHttpClient({ url, apiKey: keyless ? undefined : async () => process.env.MEMPALACE_API_KEY ?? "", authScheme });
const scope = { excludeWings: ["source-*"], maxDistance: 1.0, archiveWing: "openclaw_conversations" };

let start = t0();
const status = await client.callTool("mempalace_status", {}, 5000);
console.log(`status: ${status.total_drawers} drawers, ${Object.keys(status.wings ?? {}).length} wings (${ms(start)})`);

start = t0();
const scoped = await searchPalace(client, { ...scope, recallWings: ["decisions"] }, "memory plugin design decision", 3, 3000);
console.log(`scoped search [decisions]: ${scoped.length} hits (${ms(start)})`, scoped.map((h) => `${h.wing} d=${h.distance}`));
if (scoped.some((h) => h.wing !== "decisions")) throw new Error("scoped search leaked another wing");

start = t0();
const open = await searchPalace(client, scope, "openclaw plugin registration hooks", 5, 3000);
console.log(`unscoped search: ${open.length} hits (${ms(start)})`, open.map((h) => `${h.wing} d=${h.distance}`));
if (open.some((h) => /^source[-_]/.test(h.wing))) throw new Error("source-* wing leaked into recall");

const first = scoped[0] ?? open[0];
if (first) {
  start = t0();
  const drawer = await getDrawer(client, first.id, 20_000);
  console.log(`get_drawer ${first.id}: ${drawer ? `${drawer.content.length} chars in ${drawer.wing}/${drawer.room}` : "not found"} (${ms(start)})`);
}

// Plugin path (read-only): auto-recall hook and provider runtime through the SecretRef-resolved key.
const reader = pluginApi({ url, apiKey, authScheme, autoCapture: false });
const authority = { fingerprint: "smoke", allows: () => true, assertActive() {} };
start = t0();
const prepend = await reader.hooks.get("before_prompt_build")(
  { prompt: "What did we decide about the MemPalace plugin rollout?", messages: [] },
  { ...owner, sessionKey: "agent:main:smoke", toolAuthority: authority },
);
console.log(`auto-recall hook: ${prepend ? prepend.prependContext.split("\n").length - 4 : 0} memories prepended (${ms(start)})`);
const { provider } = await reader.capabilities[0].providerRuntime.open({
  cfg: {}, agentId: "main", context: { authority: { kind: "operator", scopes: ["operator.read"] }, assertCurrent() {} },
});
console.log(`provider health: ${(await provider.health()).status}`);
await reader.services[0].stop();

if (write) {
  const created = new Set();
  const writer = pluginApi({ url, apiKey, authScheme, archiveWing: SCRATCH, archiveRoom: "smoke", autoRecall: false });
  const ctx = { ...owner, sessionKey: "agent:main:discord:direct:smoke", runId: `smoke-${Date.now()}`, trigger: "user", channel: "discord" };
  const messages = [
    { role: "user", content: "v2 live smoke: remember the scratch-wing test ran", timestamp: Date.now() },
    { role: "assistant", content: "Noted for the smoke test." },
  ];
  await writer.hooks.get("agent_end")({ runId: ctx.runId, messages, success: true }, ctx);
  await writer.hooks.get("agent_end")({ runId: ctx.runId, messages, success: true }, ctx); // duplicate delivery
  await writer.hooks.get("agent_end")({ runId: "x", messages, success: true }, { ...ctx, sessionKey: "agent:main:subagent:smoke" });
  const store = writer.tools.get("memory_store")({ ...owner, sessionKey: ctx.sessionKey });
  const stored = await store.execute("s", { text: "v2 live smoke memory_store with token ghp_abcdefghijklmnopqrstuvwxyz0123", room: "smoke" });
  const again = await store.execute("s", { text: "v2 live smoke memory_store with token ghp_abcdefghijklmnopqrstuvwxyz0123", room: "smoke" });
  created.add(stored.details.id);
  console.log(`memory_store: ${stored.details.action} ${stored.details.id}; repeat: ${again.details.action}`);
  await writer.services[0].stop();

  const listed = await client.callTool("mempalace_list_drawers", { wing: SCRATCH, limit: 100 }, 120_000);
  for (const d of listed.drawers ?? []) created.add(d.drawer_id ?? d.id);
  console.log(`scratch wing after writes: ${listed.total} drawers`);
  for (const id of created) {
    // MemPalace 3.12 normalizes wing names; compare normalized names before deleting anything.
    const d = await getDrawer(client, id, 20_000);
    if (d?.wing.replace(/[-_ .]+/g, "_").toLowerCase() !== SCRATCH) throw new Error(`refusing to delete non-scratch drawer ${id}`);
    await client.callTool("mempalace_delete_drawer", { drawer_id: id }, 10_000);
    console.log(`deleted ${id}`);
  }
  const after = await client.callTool("mempalace_list_drawers", { wing: SCRATCH, limit: 100 }, 120_000);
  console.log(`scratch wing after cleanup: ${after.total} drawers`);
  if (after.total !== 0) throw new Error("scratch wing not empty");
}

client.close();
console.log("plugin logs:", logs.filter((l) => !l.startsWith("debug")));
