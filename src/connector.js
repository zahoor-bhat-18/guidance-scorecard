/**
 * The Guidance Scorecard inside Claude: an MCP server at flowsforfinance.com/guidance/mcp with two read-only tools.
 *
 * It only reads records that are already stored (records.js), so a question costs nothing and nobody signs in. No
 * filing is fetched, no model is called and nothing about the person asking is kept. Companies whose record is too
 * thin to publish are named as such, never shown half-scored: the same rule as the emails.
 */
import { readRecord, listRecords, forEmail } from "./records.js";
import { formatFigure, formatValue, periodLabel, periodSortKey, displayName } from "./format.js";

export const CONNECTOR_PATH = "/guidance/mcp";
const SITE = "https://flowsforfinance.com";
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

const RECORD = {
  name: "guidance_record",
  title: "Guidance Scorecard: one company's record",
  description: "Shows how a US-listed company's results landed against the numeric guidance its own management gave: every guide matched to the figure reported for the same period, whether it fell above, within or below the guided range, and what management is guiding for now. Read from the company's SEC earnings releases, not from consensus estimates. " +
    "Use it when the user asks whether a company meets, beats or misses its own guidance, how reliable management's guidance is, or what the current guidance is. Don't use it for beats or misses against analyst estimates.",
  inputSchema: {
    type: "object",
    properties: {
      company: { type: "string", description: "The company's ticker (DAL) or name (Delta Air Lines)." },
      metric: { type: "string", description: "Optional. Only guides on this measure, in a word or two, such as 'revenue', 'EPS' or 'operating margin'." },
    },
    required: ["company"],
    additionalProperties: false,
  },
  annotations: { title: "Guidance Scorecard: one company's record", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
const LIST = {
  name: "list_guidance_companies",
  title: "Guidance Scorecard: companies covered",
  description: "Lists the companies the Guidance Scorecard has a record for, each with how many of its guides landed above, within and below the range management gave. Use it to see what is covered, or to compare companies before opening one with guidance_record.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { title: "Guidance Scorecard: companies covered", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
const INSTRUCTIONS = "The Guidance Scorecard compares what a company's management guided with what the company then reported, from its own SEC earnings releases. It holds no analyst estimates and makes no forecast. 'Above' and 'below' say where a result fell against the guided range, not whether that was good: a cost or tax rate above its guide is worse, not better.";

const reply = (body, status) => new Response(JSON.stringify(body), { status: status || 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const fail = (id, code, message, status) => reply({ jsonrpc: "2.0", id: id === undefined ? null : id, error: { code, message } }, status);
const say = (id, text, isError) => reply({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: !!isError } });

export async function connector(request, env) {
  // Claude calls from its servers, which send no Origin. A web page has no business here.
  const origin = request.headers.get("Origin");
  if (origin && !/^https:\/\/([a-z0-9-]+\.)*claude\.(ai|com)$/i.test(origin)) return fail(null, -32000, "Origin not allowed", 403);
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });

  let msg;
  try { msg = JSON.parse(await request.text()); } catch { return fail(null, -32700, "Invalid JSON", 400); }
  if (!msg || Array.isArray(msg) || typeof msg.method !== "string") return fail(null, -32600, "Expected one JSON-RPC request", 400);
  const version = request.headers.get("MCP-Protocol-Version");
  if (msg.method !== "initialize" && version && !VERSIONS.includes(version)) return fail(msg.id, -32000, "Unsupported protocol version; start with initialize", 400);
  if (msg.id === undefined || msg.id === null) return new Response(null, { status: 202 });

  const p = msg.params || {};
  const ok = (result) => reply({ jsonrpc: "2.0", id: msg.id, result });
  if (msg.method === "initialize") return ok({
    protocolVersion: VERSIONS.includes(p.protocolVersion) ? p.protocolVersion : VERSIONS[0],
    capabilities: { tools: {} },
    serverInfo: { name: "guidance-scorecard", title: "Guidance Scorecard by Flows for Finance", version: "1.0.0", websiteUrl: SITE + "/guidance#claude" },
    instructions: INSTRUCTIONS,
  });
  if (msg.method === "ping") return ok({});
  if (msg.method === "tools/list") return ok({ tools: [RECORD, LIST] });
  if (msg.method !== "tools/call") return fail(msg.id, -32601, "Method not found");

  try {
    if (p.name === LIST.name) return say(msg.id, listText(await index(env)));
    if (p.name !== RECORD.name) return fail(msg.id, -32602, "Unknown tool: " + p.name);
    const a = p.arguments || {};
    const asked = typeof a.company === "string" ? a.company.trim().slice(0, 80) : "";
    if (!asked) return say(msg.id, "Which company? Give its ticker or name.", true);
    // A ticker is one read. A name needs the list.
    const metric = typeof a.metric === "string" ? a.metric.trim().slice(0, 60) : "";
    const ticker = asked.toUpperCase().replace(/^\$/, "");
    if (/^[A-Z][A-Z0-9.\-]{0,6}$/.test(ticker)) {
      const direct = await readRecord(env, ticker);
      if (direct) return say(msg.id, direct.coverage && direct.coverage.publishable ? recordText(forEmail(direct), metric) : tooThin(direct));
    }
    const records = await index(env);
    const hits = findCompany(asked, records);
    if (hits.length > 1) return say(msg.id, `More than one company matches "${asked}": ${hits.slice(0, 6).map((h) => `${displayName(h.company)} (${h.ticker})`).join(", ")}. Ask again with the ticker.`, true);
    if (!hits.length) return say(msg.id, `There is no guidance record for "${asked}" yet. The Guidance Scorecard covers ${records.filter((r) => r.publishable).length} US-listed companies so far; list_guidance_companies names them. Any US company that files with the SEC can be followed at ${SITE}/subscribe.`);
    if (!hits[0].publishable) return say(msg.id, tooThin(hits[0]));
    const record = await readRecord(env, hits[0].ticker);
    if (!record) return say(msg.id, "That record could not be read just now. Please try again in a minute.", true);
    return say(msg.id, recordText(forEmail(record), metric));
  } catch (e) {
    console.error("connector: " + (e && e.message));
    return say(msg.id, "The record could not be read just now. Please try again in a minute.", true);
  }
}

const tooThin = (r) => `${displayName(r.company)} (${r.ticker}) was read, but its earnings releases don't carry enough numeric guidance to score fairly, so no record is shown. Some companies guide only on the call or in words.`;

// Which companies there are. Building it reads every record, so it is kept for six hours; the record itself is always
// read fresh.
const INDEX = SITE + "/__guidance-connector-index-1";
async function index(env) {
  const store = typeof caches === "undefined" ? null : caches.default;
  const kept = store && (await store.match(INDEX).catch(() => null));
  if (kept) return kept.json();
  const records = (await listRecords(env)).records.filter((r) => !r.error).map(({ ticker, company, publishable, headline }) => ({ ticker, company, publishable, headline }));
  if (store && records.length) await store.put(INDEX, new Response(JSON.stringify(records), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=21600" } })).catch(() => {});
  return records;
}

const plain = (s) => String(s || "").toLowerCase().replace(/&/g, " and ").replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").replace(/\b(?:the|inc|incorporated|corp|corporation|co|company|companies|ltd|limited|plc|group|holdings?|international|com|and|new|de)\b/g, " ").replace(/\s+/g, " ").trim();

/** The ticker exactly, else the whole name, else a name that starts with or holds the words given. */
export function findCompany(asked, records) {
  const t = asked.toUpperCase().replace(/^\$/, "").replace(/[^A-Z0-9.\-]/g, "");
  const exact = records.filter((r) => r.ticker === t || r.ticker.replace(/[.\-]/g, "") === t.replace(/[.\-]/g, ""));
  if (exact.length && !/\s/.test(asked)) return exact.slice(0, 1);
  const q = plain(asked);
  if (!q) return [];
  const named = records.map((r) => ({ r, n: plain(r.company) }));
  const run = (x) => x.replace(/ /g, "");
  for (const test of [(n) => run(n) === run(q), (n) => n.startsWith(q + " ") || q.startsWith(n + " "), (n) => (" " + n + " ").includes(" " + q + " ")]) {
    const hit = named.filter((x) => x.n && test(x.n)).map((x) => x.r);
    if (hit.length) return hit;
  }
  return [];
}

const tidy = (m) => String(m || "").replace(/\s*\(%\)\s*$/, "").replace(/\s+/g, " ").trim();
const cell = (s) => String(s == null ? "" : s).replace(/\|/g, "/").replace(/\s+/g, " ").trim();
const WHERE = { above: "above the range", within: "within the range", below: "below the range" };

export function tally(pairs) {
  const n = { above: 0, within: 0, below: 0, single: 0 };
  for (const p of pairs) n[p.position && n[p.position] !== undefined ? p.position : "single"]++;
  return n;
}
function tallyText(n) {
  const parts = [n.above && `${n.above} above the range`, n.within && `${n.within} within it`, n.below && `${n.below} below it`].filter(Boolean);
  if (n.single) parts.push(`${n.single} guided as a single figure, so given no verdict`);
  return parts.join(", ");
}
// A pair's result, and by how much it missed a range or a single figure.
function outcome(p) {
  if (WHERE[p.position]) return WHERE[p.position];
  return "single-figure guide, no verdict";
}
const same = (metric, wanted) => {
  const words = { sales: "revenue", revenues: "revenue", earnings: "eps", margins: "margin" };
  const norm = (s) => plain(s).replace(/earnings per share/g, "eps").split(" ").map((w) => words[w] || w);
  const have = norm(metric);
  return norm(wanted).every((w) => have.includes(w));
};

export function recordText(shown, wanted) {
  const name = `${displayName(shown.company)} (${shown.ticker})`;
  // One heading per measure, however the company's own name for it varied between releases.
  const label = new Map();
  for (const m of (shown.coverage && shown.coverage.metrics) || []) for (const n of [m.metric, ...(m.alsoCalled || [])]) label.set(tidy(n).toLowerCase(), tidy(m.metric));
  const nameOf = (p) => label.get(tidy(p.metric).toLowerCase()) || tidy(p.metric);
  let pairs = shown.pairs || [], current = (shown.currentGuidance || []).filter((g) => !/^(no figure)?$/.test(formatFigure(g, g.unit)));
  const all = [...new Set(pairs.map(nameOf))];
  if (wanted) {
    pairs = pairs.filter((p) => same(nameOf(p), wanted));
    current = current.filter((g) => same(g.metric_as_written, wanted));
    if (!pairs.length && !current.length) return `${name} has no scored guide on "${wanted}". Measures it does have: ${all.join(", ") || "none"}.`;
  }
  const out = [`# ${name}: guidance against results`, ""];
  out.push(`${wanted ? `On "${wanted}": ` : ""}${pairs.length} guide${pairs.length === 1 ? "" : "s"} matched to the result that followed: ${tallyText(tally(pairs)) || "none"}.`);
  const asOf = shown.latestRelease && shown.latestRelease.filed;
  if (asOf) out.push(`Up to the earnings release filed ${asOf}.`);
  if (shown.withheldForReview) out.push(`${shown.withheldForReview} more comparison${shown.withheldForReview === 1 ? " was" : "s were"} held back because the gap was too large to take at face value.`);

  const groups = new Map();
  for (const p of pairs) { const k = nameOf(p); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); }
  const PER = wanted ? 16 : 6;
  for (const [metric, list] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
    list.sort((a, b) => (periodSortKey(a.period) < periodSortKey(b.period) ? 1 : -1));
    out.push("", `## ${metric}`, `${tallyText(tally(list))}.`, "", "| Period | Guided | Reported | Result |", "|---|---|---|---|");
    for (const p of list.slice(0, PER)) out.push(`| ${periodLabel(p.period)} | ${cell(formatFigure(p.guide, p.unit) || p.guideWords)} | ${formatValue(p.actual, p.unit)} | ${outcome(p)} |`);
    if (list.length > PER) out.push("", `${list.length - PER} earlier one${list.length - PER === 1 ? "" : "s"} not listed; ask for this measure by name to see more.`);
  }
  if (current.length) {
    out.push("", "## Guiding for now", "", "| Measure | Period | Guide |", "|---|---|---|");
    for (const g of current.slice(0, 14)) out.push(`| ${cell(tidy(g.metric_as_written))} | ${periodLabel(g.period)} | ${cell(formatFigure(g, g.unit))} |`);
  }
  out.push("", `"Above" and "below" say where a result fell, not whether that was good: a cost or tax rate above its guide is worse. Each result is set against the last guide given before it, from the company's own earnings releases. No consensus estimates. Not investment advice. How it is worked out: ${SITE}/guidance`);
  return out.join("\n");
}

export function listText(records) {
  const shown = records.filter((r) => r.publishable).sort((a, b) => (a.ticker < b.ticker ? -1 : 1));
  return [`# Guidance Scorecard: ${shown.length} companies`, "", "| Ticker | Company | Guides matched and where they landed |", "|---|---|---|",
    ...shown.map((r) => `| ${r.ticker} | ${cell(displayName(r.company))} | ${cell(String(r.headline || "").replace(/ matched pairs?:/, ":").replace(/\.$/, "").replace(/the guided range/g, "the range").replace(/against a single figure rather than a range/, "single-figure, no verdict"))} |`),
    "", "Counts are across all measures, costs included, so more \"above\" does not always mean better. Open one with guidance_record."].join("\n");
}
