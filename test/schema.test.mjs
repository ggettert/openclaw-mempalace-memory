import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseConfig } from "../dist/config.js";

const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));

/** The JSON Schema subset the manifest uses. Returns true when `value` is valid. */
function valid(schema, value) {
  if (schema.oneOf) return schema.oneOf.filter((s) => valid(s, value)).length === 1;
  if (schema.enum && !schema.enum.includes(value)) return false;
  switch (schema.type) {
    case "string":
      if (typeof value !== "string") return false;
      if (schema.minLength !== undefined && value.length < schema.minLength) return false;
      if (schema.maxLength !== undefined && value.length > schema.maxLength) return false;
      return schema.pattern === undefined || new RegExp(schema.pattern, "u").test(value);
    case "boolean":
      return typeof value === "boolean";
    case "integer":
    case "number":
      if (typeof value !== "number" || (schema.type === "integer" && !Number.isInteger(value))) return false;
      return !(value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity));
    case "array":
      if (!Array.isArray(value) || value.length > (schema.maxItems ?? Infinity)) return false;
      return value.every((item) => valid(schema.items, item));
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
      const keys = Object.keys(value);
      if (keys.length > (schema.maxProperties ?? Infinity)) return false;
      if ((schema.required ?? []).some((key) => !(key in value))) return false;
      return keys.every((key) => {
        if (schema.propertyNames && !valid({ type: "string", ...schema.propertyNames }, key)) return false;
        const sub = schema.properties?.[key] ?? schema.additionalProperties;
        if (sub === false) return false;
        return sub === undefined || sub === true || valid(sub, value[key]);
      });
    }
    default:
      return true;
  }
}

const parses = (config) => {
  try {
    parseConfig(config);
    return true;
  } catch {
    return false;
  }
};

test("the manifest schema accepts exactly what parseConfig accepts", () => {
  const base = { url: "https://p.example/mcp", apiKey: "k" };
  const cases = [
    {},
    { apiKey: "   " },
    { apiKey: "a b" },
    { apiKey: "line1\nline2" },
    { apiKey: "  padded-key  " },
    { apiKey: { source: "store", provider: "default", id: "MEMPALACE_API_KEY" } },
    { authScheme: "bearer" },
    { authScheme: "x-api-key" },
    { authScheme: "Bearer" },
    { authScheme: "basic" },
    { authScheme: 1 },
    { recallLimit: 2.5 },
    { recallLimit: 0 },
    { recallLimit: 10 },
    { recallTimeoutMs: 199 },
    { getTimeoutMs: 60_000 },
    { maxDistance: 0.75 },
    { conversationRecallMaxAgeDays: 30 },
    { conversationRecallMaxAgeDays: 36_500 },
    { conversationRecallMaxAgeDays: 36_501 },
    { conversationRecallMaxAgeDays: 0 },
    { conversationRecallMaxAgeDays: 7.5 },
    { conversationRecallMaxAgeDays: "30" },
    { archiveRoom: "Team Chat!" },
    { archiveRoom: "team chat" },
    { archiveWing: "a/b" },
    { archiveWing: "x".repeat(81) },
    { recallWings: ["*"] },
    { recallWings: ["dec*", "grace"] },
    { excludeWings: ["a*b"] },
    { excludeWings: ["source-*", "team/archive"] },
    { agentRooms: { " ": "x" } },
    { agentRooms: { main: "Vesper" } },
    { agentRooms: { main: "-bad" } },
    { logLevel: "trace" },
    { shareArchiveAcrossAgents: true },
    { shareArchiveAcrossAgents: "yes" },
    { recallSharedInPrivate: true },
    { recallSharedInPrivate: 1 },
    { recallOnHostTurns: true },
    { recallOnHostTurns: "no" },
    { conversations: [{ match: "agent:*:discord:channel:123:**", capture: true, archiveRoom: "team-chat" }] },
    { conversations: [{ match: "agent:*:discord:channel:123*" }] },
    { conversations: [{ match: "agent::x" }] },
    { conversations: [{ match: "a".repeat(201) }] },
    { conversations: [{ match: "agent:*:slack:channel:*", recallWings: ["public_docs"] }] },
    { conversations: [{ match: "agent:*", recallWings: ["a/b"] }] },
    { conversations: [{ match: "agent:*", archiveRoom: "a/b" }] },
    { conversations: [{ match: "agent:*", bogus: 1 }] },
    { conversations: [{ match: "agent:*", recallWings: ["projects"], recallRooms: ["projects/alpha", "projects/team notes*"] }] },
    // Accepted by both, and only warned about: these entries can never grant anything.
    { conversations: [{ match: "agent:*", recallRooms: ["family/x", "openclaw_conversations/main"] }] },
    { conversations: [{ match: "agent:*", recallRooms: ["projects"] }] },
    { conversations: [{ match: "agent:*", recallRooms: ["projects/*"] }] },
    { conversations: [{ match: "agent:*", recallRooms: ["proj*/alpha"] }] },
    { conversations: [{ match: "agent:*", recallRooms: ["a/b/c"] }] },
    { conversations: [{ match: "agent:*", recallRooms: ["a/b**"] }] },
    { conversations: [{ match: "agent:*", recallRooms: "a/b" }] },
    { conversations: [{ match: "agent:*", recallRooms: Array.from({ length: 51 }, (_, i) => `a/r${i}`) }] },
    { conversations: [{ match: "agent:*", recallRooms: [`${"w".repeat(80)}/${"r".repeat(80)}*`] }] },
    { conversations: [{ match: "agent:*", label: "Christopher" }] },
    { conversations: [{ match: "agent:*", label: "team a.1" }] },
    { conversations: [{ match: "agent:*", label: "" }] },
    { conversations: [{ match: "agent:*", label: "_x" }] },
    { conversations: [{ match: "agent:*", label: "x".repeat(81) }] },
    { conversations: [{ match: "agent:*", label: 3 }] },
    { captureAutomation: {} },
    { captureAutomation: { cron: true, heartbeat: false, subagents: true } },
    { captureAutomation: { cron: "yes" } },
    { captureAutomation: { acp: true } },
    { captureAutomation: true },
    { captureAutomation: [] },
    { bogus: 1 },
  ];
  for (const extra of cases) {
    const config = { ...base, ...extra };
    assert.equal(valid(manifest.configSchema, config), parses(config), JSON.stringify(extra));
  }
  // apiKey may be omitted for a loopback url. The schema can't tie that to the url host (like url
  // itself, it isn't `required`), so parseConfig alone rejects a non-loopback url without a key.
  for (const url of ["http://127.0.0.1:8765/mcp", "http://localhost:8765/mcp", "http://[::1]:8765/mcp"]) {
    for (const extra of [{}, { authScheme: "x-api-key" }]) {
      const config = { url, ...extra };
      assert.ok(valid(manifest.configSchema, config) && parses(config), JSON.stringify(config));
    }
  }
  assert.ok(valid(manifest.configSchema, { url: "https://p.example/mcp" }));
  assert.ok(!parses({ url: "https://p.example/mcp" }));
});

test("every config key has a schema entry, and uiHints name only real keys", () => {
  const props = Object.keys(manifest.configSchema.properties);
  for (const key of Object.keys(manifest.uiHints)) assert.ok(props.includes(key), key);
  assert.equal(manifest.configSchema.additionalProperties, false);
  assert.ok(props.includes("shareArchiveAcrossAgents"));
  assert.equal(parseConfig({ url: "https://p.example/mcp", apiKey: "k" }).shareArchiveAcrossAgents, false);
  assert.ok(props.includes("recallSharedInPrivate"));
  assert.equal(parseConfig({ url: "https://p.example/mcp", apiKey: "k" }).recallSharedInPrivate, false);
  assert.equal(manifest.configSchema.properties.recallOnHostTurns.default, parseConfig({ url: "https://p.example/mcp", apiKey: "k" }).recallOnHostTurns);
  assert.deepEqual(parseConfig({ url: "https://p.example/mcp", apiKey: "k" }).captureAutomation, { cron: false, heartbeat: false, subagents: false });
  for (const [kind, prop] of Object.entries(manifest.configSchema.properties.captureAutomation.properties)) assert.equal(prop.default, false, kind);
  assert.equal(manifest.configSchema.properties.authScheme.default, parseConfig({ url: "https://p.example/mcp", apiKey: "k" }).authScheme);
});
