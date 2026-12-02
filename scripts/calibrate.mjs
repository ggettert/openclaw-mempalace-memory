#!/usr/bin/env node
// Read-only recall calibration: runs auto-recall's own search for a set of known questions at
// several maxDistance cut-offs and reports precision@k, recall@k and noise, with a recommended
// cut-off. Only ever calls mempalace_search. Prints drawer ids and distances; drawer content and
// the questions only with --show. Usage: see USAGE below or docs/faq.md ("Calibrate with your own
// questions").
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { ConfigError, canon, isLoopbackHost, parseConfig, roomIndex, validApiKey } from "../dist/config.js";
import { describeError } from "../dist/diagnostics.js";
import { McpHttpClient } from "../dist/mcp-client.js";
import { PROBE_MARGIN, agentScope, recallSkipReason, searchCandidates, selectHits } from "../dist/palace.js";
import { MIN_QUERY_WORDS, cleanUserText, neutralize } from "../dist/policy.js";

const USAGE = `Usage: openclaw-mempalace-calibrate <questions.jsonl> [options]

Reads MEMPALACE_URL and MEMPALACE_API_KEY (optional for a loopback url) from the environment, and
MEMPALACE_AUTH_SCHEME (bearer or x-api-key; default: --config authScheme, else bearer). Read-only.

Each line of questions.jsonl is one question:
  {"query": "what did we decide about the deploy window?", "expect": ["drawer_decisions_..."]}
  {"query": "who maintains the billing service?", "expect": ["people/billing", "decisions/*"]}
  {"query": "what's the capital of France?", "expect": []}
"expect" lists drawer ids or "wing/room" names ("wing/*" for any room, "wing/room*" for a room
prefix) that auto-recall should inject. An empty list means nothing should be injected.

Options:
  --config <file>     JSON plugin config (plugins.entries.mempalace-memory.config) for recallLimit,
                      maxDistance, wings, isolation and authScheme; url and apiKey in it are ignored
  --agent <id>        agent whose archive rooms are visible (default: main)
  --cutoffs <list>    comma-separated maxDistance values (default: 0.30,0.35,...,0.90)
  --timeout <ms>      search timeout (default: 15000)
  --json              machine-readable output
  --show              also print each question and the injected memories' text
  --help`;

const DEFAULT_CUTOFFS = Array.from({ length: 13 }, (_, i) => Math.round((0.3 + i * 0.05) * 100) / 100);
const MAX_QUESTIONS = 1000;
const SHOW_CHARS = 200;
/** Below this many questions the recommendation is noisy. */
const RECOMMENDED_SET = 30;

export class UsageError extends Error {}

export function parseArgs(argv) {
  const opts = { cutoffs: DEFAULT_CUTOFFS, agent: "main", timeoutMs: 15_000, json: false, show: false };
  const value = (i, flag) => {
    if (i >= argv.length) throw new UsageError(`${flag} needs a value`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--show") opts.show = true;
    else if (arg === "--config") opts.config = value(++i, arg);
    else if (arg === "--agent") opts.agent = normalizeAgentId(value(++i, arg));
    else if (arg === "--timeout") opts.timeoutMs = Number(value(++i, arg));
    else if (arg === "--cutoffs") {
      opts.cutoffs = value(++i, arg).split(",").map(Number);
      if (!opts.cutoffs.length || opts.cutoffs.some((c) => !(c >= 0.05 && c <= 2))) {
        throw new UsageError("--cutoffs must be numbers between 0.05 and 2");
      }
      opts.cutoffs = [...new Set(opts.cutoffs)].sort((a, b) => a - b);
    } else if (arg.startsWith("-")) throw new UsageError(`unknown option ${arg}`);
    else if (opts.file) throw new UsageError("only one questions file");
    else opts.file = arg;
  }
  if (!(opts.timeoutMs >= 200 && opts.timeoutMs <= 120_000)) throw new UsageError("--timeout must be 200-120000 ms");
  if (!opts.help && !opts.file) throw new UsageError("missing questions file");
  return opts;
}

/** Parses the JSONL question set; errors name the line, never echo its content. */
export function parseQuestions(text) {
  const questions = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      throw new UsageError(`line ${i + 1}: not valid JSON`);
    }
    if (typeof entry?.query !== "string" || !entry.query.trim()) throw new UsageError(`line ${i + 1}: "query" must be a non-empty string`);
    if (!Array.isArray(entry.expect) || entry.expect.some((e) => typeof e !== "string" || !e.trim())) {
      throw new UsageError(`line ${i + 1}: "expect" must be an array of drawer ids or "wing/room" names ([] for none)`);
    }
    questions.push({ line: i + 1, query: entry.query, expect: entry.expect.map((e) => e.trim()) });
  });
  if (questions.length === 0) throw new UsageError("no questions");
  if (questions.length > MAX_QUESTIONS) throw new UsageError(`at most ${MAX_QUESTIONS} questions`);
  return questions;
}

/** True when a hit satisfies one expectation: a drawer id, or "wing/room" ("wing/*", "wing/room*"). */
export function matches(expect, hit) {
  if (!expect.includes("/")) return hit.id === expect;
  const slash = expect.indexOf("/");
  const wing = expect.slice(0, slash);
  const room = expect.slice(slash + 1).toLowerCase();
  if (canon(wing) !== canon(hit.wing)) return false;
  const actual = hit.room.toLowerCase();
  return room === "*" || room === "" || (room.endsWith("*") ? actual.startsWith(room.slice(0, -1)) : actual === room);
}

const ratio = (num, den) => (den === 0 ? undefined : num / den);

/** Scores one cut-off over every question's injected hits. */
export function score(results, cutoff) {
  let injected = 0;
  let relevant = 0;
  let recallSum = 0;
  let found = 0;
  let positives = 0;
  let negatives = 0;
  let noisy = 0;
  for (const r of results) {
    const hits = r.injected.get(cutoff) ?? [];
    injected += hits.length;
    if (r.expect.length === 0) {
      negatives++;
      if (hits.length > 0) noisy++;
      continue;
    }
    positives++;
    relevant += hits.filter((hit) => r.expect.some((e) => matches(e, hit))).length;
    const met = r.expect.filter((e) => hits.some((hit) => matches(e, hit))).length;
    recallSum += met / r.expect.length;
    if (met > 0) found++;
  }
  // Precision counts every injected memory, so noise on should-recall-nothing questions lowers it.
  const precision = ratio(relevant, injected);
  const recall = ratio(recallSum, positives);
  const f1 = precision !== undefined && recall !== undefined && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    cutoff,
    precision,
    recall,
    hitRate: ratio(found, positives),
    noiseRate: ratio(noisy, negatives),
    avgInjected: ratio(injected, results.length) ?? 0,
    f1,
  };
}

/**
 * Best F1. Among cut-offs that tie for it, the middle one (the lower middle for an even count), so
 * the recommendation keeps a margin on both sides. Undefined without questions that expect something.
 */
export function recommend(rows) {
  if (rows.length === 0 || rows[0].recall === undefined) return undefined;
  const top = Math.max(...rows.map((row) => row.f1));
  if (top <= 0) return undefined;
  const tied = rows.filter((row) => row.f1 >= top - 1e-9);
  return tied[Math.floor((tied.length - 1) / 2)];
}

/** A client that can only search: calibration never writes, deletes or reads drawers. */
function searchOnly(client) {
  return {
    callTool(name, args, timeoutMs) {
      if (name !== "mempalace_search") throw new Error(`calibration refused tool ${name}`);
      return client.callTool(name, args, timeoutMs);
    },
  };
}

/**
 * Runs auto-recall's search for each question once, at the widest cut-off (plus the probe margin
 * auto-recall uses), then applies each cut-off exactly like the plugin: drop hits past it, one
 * chunk per drawer, recallLimit + 3 candidates, the first recallLimit injected.
 */
export async function calibrate({ client, cfg, agentId, questions, cutoffs, timeoutMs }) {
  // No Gateway config here: room ownership knows this agent and the agentRooms agents only.
  const scope = agentScope(cfg, agentId, roomIndex(cfg, [agentId]), { hideShared: !cfg.recallSharedInPrivate });
  const widest = Math.max(...cutoffs);
  const serverMaxDistance = Math.min(2, Math.round((widest + PROBE_MARGIN) * 1000) / 1000);
  const limit = cfg.recallLimit + 3;
  const reader = searchOnly(client);
  const results = [];
  for (const q of questions) {
    const query = cleanUserText(q.query);
    // Skipped like auto-recall: too few words, or too few once secrets are redacted.
    const short = recallSkipReason(query) !== undefined;
    const candidates = short ? [] : await searchCandidates(reader, scope, query, limit, timeoutMs, { serverMaxDistance });
    const injected = new Map(cutoffs.map((c) => [c, selectHits(candidates, c, limit).hits.slice(0, cfg.recallLimit)]));
    results.push({ ...q, short, injected });
  }
  const rows = cutoffs.map((c) => score(results, c));
  return { results, rows, recommended: recommend(rows) };
}

const fmt = (value, digits = 2) => (value === undefined ? "-" : value.toFixed(digits));

export function report({ results, rows, recommended }, { cfg, agentId, show }) {
  const positives = results.filter((r) => r.expect.length > 0).length;
  const k = cfg.recallLimit;
  const lines = [
    `mempalace calibration: ${results.length} questions (${positives} expect a memory, ${results.length - positives} expect none), agent ${agentId}, k=${k}`,
  ];
  const short = results.filter((r) => r.short).map((r) => r.line);
  if (short.length) lines.push(`not searched (under ${MIN_QUERY_WORDS} words, like auto-recall): line ${short.join(", ")}`);
  if (results.length < RECOMMENDED_SET) lines.push(`note: ${results.length} questions is a small set; aim for about ${RECOMMENDED_SET}.`);
  lines.push(
    "",
    `cutoff  precision@${k}  recall@${k}  hit-rate  noise  avg-injected  f1`,
    ...rows.map((r) =>
      [
        r.cutoff.toFixed(2).padEnd(6),
        fmt(r.precision).padEnd(11),
        fmt(r.recall).padEnd(8),
        fmt(r.hitRate).padEnd(8),
        fmt(r.noiseRate).padEnd(5),
        fmt(r.avgInjected).padEnd(12),
        fmt(r.f1),
      ].join("  "),
    ),
    "",
  );
  lines.push(
    recommended
      ? `recommended maxDistance: ${recommended.cutoff} (f1 ${fmt(recommended.f1)}: precision ${fmt(recommended.precision)}, ` +
          `recall ${fmt(recommended.recall)}, noise ${fmt(recommended.noiseRate)})`
      : "no recommendation: no cut-off injected any expected memory (or no question expects one)",
    `configured maxDistance: ${cfg.maxDistance}`,
  );
  // The recommended cut-off, else the configured one if it was swept, else the widest.
  const shownAt = recommended?.cutoff ?? rows.find((r) => r.cutoff === cfg.maxDistance)?.cutoff ?? rows.at(-1).cutoff;
  lines.push("", `per question at ${shownAt} (+ expected, - not expected):`);
  for (const r of results) {
    const hits = r.injected.get(shownAt) ?? [];
    const good = hits.filter((hit) => r.expect.some((e) => matches(e, hit))).length;
    const verdict = r.short ? "not searched" : r.expect.length === 0 ? (hits.length ? "NOISE" : "ok") : good ? "ok" : "MISS";
    lines.push(`  line ${r.line}: ${verdict}, ${hits.length} injected, ${good} expected`);
    if (show) lines.push(`    query: ${neutralize(r.query).slice(0, SHOW_CHARS)}`);
    for (const hit of hits) {
      const mark = r.expect.some((e) => matches(e, hit)) ? "+" : "-";
      lines.push(`    ${mark} ${hit.distance.toFixed(3)} ${neutralize(hit.wing)}/${neutralize(hit.room)} ${neutralize(hit.id)}`);
      if (show) lines.push(`      ${neutralize(hit.text).slice(0, SHOW_CHARS)}`);
    }
  }
  return lines.join("\n");
}

export function toJson({ results, rows, recommended }, { cfg, agentId, show }) {
  return {
    agentId,
    recallLimit: cfg.recallLimit,
    configuredMaxDistance: cfg.maxDistance,
    recommendedMaxDistance: recommended?.cutoff ?? null,
    cutoffs: rows,
    questions: results.map((r) => ({
      line: r.line,
      ...(show ? { query: r.query } : {}),
      expect: r.expect,
      searched: !r.short,
      injected: Object.fromEntries(
        [...r.injected].map(([c, hits]) => [
          c,
          hits.map((hit) => ({ id: hit.id, wing: hit.wing, room: hit.room, distance: hit.distance, ...(show ? { text: hit.text } : {}) })),
        ]),
      ),
    })),
  };
}

/** Plugin config from --config (url/apiKey ignored) with the palace URL from the environment. */
export function loadConfig(path, url, authScheme) {
  let raw = {};
  if (path) {
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      throw new UsageError("--config must be a readable JSON file");
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new UsageError("--config must hold a JSON object");
  }
  const { url: _url, apiKey: _key, ...rest } = raw;
  return parseConfig({ ...rest, ...(authScheme ? { authScheme } : {}), url, apiKey: "unused" });
}

export async function main(argv = process.argv.slice(2), env = process.env, out = console.log) {
  const opts = parseArgs(argv);
  if (opts.help) {
    out(USAGE);
    return 0;
  }
  if (!env.MEMPALACE_URL) throw new UsageError("set MEMPALACE_URL (https://…/mcp) and MEMPALACE_API_KEY");
  const cfg = loadConfig(opts.config, env.MEMPALACE_URL, env.MEMPALACE_AUTH_SCHEME);
  // A loopback server may run without a token; anywhere else the key is required.
  const apiKey = env.MEMPALACE_API_KEY === undefined && isLoopbackHost(new URL(cfg.url).hostname)
    ? undefined
    : validApiKey(env.MEMPALACE_API_KEY, "MEMPALACE_API_KEY");
  let questions;
  try {
    questions = parseQuestions(readFileSync(opts.file, "utf8"));
  } catch (error) {
    throw error instanceof UsageError ? error : new UsageError("cannot read the questions file");
  }
  const client = new McpHttpClient({ url: cfg.url, apiKey: apiKey === undefined ? undefined : async () => apiKey, authScheme: cfg.authScheme });
  try {
    const result = await calibrate({ client, cfg, agentId: opts.agent, questions, cutoffs: opts.cutoffs, timeoutMs: opts.timeoutMs });
    const ctx = { cfg, agentId: opts.agent, show: opts.show };
    out(opts.json ? JSON.stringify(toJson(result, ctx), null, 2) : report(result, ctx));
    return 0;
  } finally {
    client.close();
  }
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (invoked) {
  main().then(
    (code) => (process.exitCode = code),
    (error) => {
      // Fixed messages only: never server text, the URL or the key.
      const usage = error instanceof UsageError || error instanceof ConfigError;
      console.error(`calibrate: ${usage ? error.message : describeError(error)}`);
      if (usage) console.error("Run with --help for usage.");
      process.exitCode = usage ? 2 : 1;
    },
  );
}
