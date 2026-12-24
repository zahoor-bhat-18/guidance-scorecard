/**
 * Actuals, from the earnings release.
 *
 * The companion to guidance.js, and the part that had to be conceded.
 *
 * XBRL holds actuals exactly, but only GAAP ones, and only weeks later when
 * the 10-Q is filed. Six large caps produced four GAAP-scoreable guides
 * between them: management guides adjusted EPS, constant-currency sales and
 * segment margin, and none of those is tagged anywhere.
 *
 * Narrow on purpose. It is not asked what the company reported. It is asked,
 * for a specific list of metrics guided a quarter ago, what the figure turned
 * out to be.
 */

import { readFiling, textBesideRelease, MAX_CHARS } from "./guidance.js";
import { resolvePeriod, periodReportedBy, periodIsClosedBy } from "./period.js";
import { guidedFrom, sameBase } from "./score.js";

const MODEL = "deepseek-flash"; // thinking is turned off in the call
const ENDPOINT = "https://api.deepseek.com/chat/completions";

/* ------------------------------------------------------------------ *
 * Basis: which version of the measure
 * ------------------------------------------------------------------ */

/**
 * Which flavour of a measure is this label talking about?
 *
 * Written after a pair that looked right and was not. Walmart guided
 * "Operating income (cc) Increase 7.0% to 10.0%" and the release reports
 * operating income of $9,248m. Turning that into growth needs last year, and
 * the release gives two: $7,286m as originally reported, and $7,876m with
 * one-off charges stripped out. Same numerator, two bases, 26.9% or 17.4%.
 *
 * The guide meant 17.4% - the release says so in its own narrative for the
 * equivalent next-quarter guide, where it writes "adjusted operating income to
 * grow 2.0% to 4.0%". The guidance TABLE just says "Operating income (cc)".
 * The word adjusted is missing from the label and present in the sentence.
 *
 * So label matching alone is not enough, and the extractor took 26.9% while
 * matching the label exactly. The email would have reported a vast beat.
 *
 * Two dimensions, and both have to agree:
 *   adjustment - adjusted, core, underlying, excluding something, versus as
 *                reported
 *   currency   - constant currency versus reported
 *
 * Walmart's guide was adjusted AND constant currency. The figure taken was
 * constant currency but not adjusted. One of two matched, which is exactly why
 * it survived every other check.
 */
function markers(text) {
  const s = String(text || "");
  return {
    adjusted: /\badj(?:\.|usted)?\b|non-?gaap|\bcore\b|\bunderlying\b|excluding/i.test(s),
    cc: /\(cc\)|constant[-\s]currency/i.test(s),
    gaap: /\bgaap\b/i.test(s) && !/non-?gaap/i.test(s),
  };
}

/* Measures that usually have no adjusted version. Asking these to carry an
   "adjusted" marker would reject most of them, so they are asked for as
   reported.

   REVENUE IS THE EXCEPTION THAT PROVED THIS WRONG. Delta prints both "Total
   Revenue" (GAAP, including refinery sales to third parties) and "Total
   Revenue, adjusted" - and guides the adjusted one. Asked for "the figure as
   reported", the model took the GAAP line twice: Q4 2023 scored 6% against a
   9-12% guide, and full-year 2023 15% against "adjusted revenue growth of 20
   percent". Revenue stays on this list, so every existing question is
   unchanged; the case is handled after the answer, by recheckRevenue below. */
const NO_ADJUSTED_VERSION = new Set(["revenue", "capex", "operating_cash_flow"]);

function exemptFromAdjustment(metric, label) {
  if (NO_ADJUSTED_VERSION.has(metric)) return true;
  /* A bank's net interest income and charge-off rate have no "adjusted"
     twin to be mistaken for. JPMorgan's were asked for as "the ADJUSTED
     version", and the plain "Net interest income" line was then refused as
     "the figure taken is as reported" - or not returned at all. A label that
     says adjusted or excluding ("adjusted expense", "NII excluding Markets")
     is not touched by this: it still asks for what it says. */
  if (/\bnet interest income\b|\bnii\b|net charge-?off|\bnco\b/i.test(String(label || ""))
    && !/adjusted|excluding|\bex\b|\bcore\b/i.test(String(label || ""))) return true;
  /* Cash returned and cash spent have no adjusted twin either. P&G's "around
     $10 billion in dividends" and "$6 to $7 billion of share repurchases"
     were asked for as the ADJUSTED dividends and repurchases, and came back
     empty three years running beside "$9.9 billion in dividend payments and
     $6.5 billion of share repurchases" printed in the release. */
  if (/\bdividends?\b|repurchases?|buybacks?|cash returns?|capital (spending|expenditures?)|\bcapex\b|interest expense|depreciation|\bshares outstanding\b|share count/i.test(String(label || ""))
    && !/adjusted|\bcore\b|non-?gaap/i.test(String(label || ""))) return true;
  return /comparable sales|comp sales|net sales|\brevenue\b|capacity|capital expenditure/i
    .test(String(label || ""));
}

/**
 * What basis does this guide expect its actual to be on?
 *
 * The rule, and it follows how US companies actually guide: if the guide says
 * GAAP, it means GAAP. Otherwise it means adjusted, because adjusted is what
 * management guides and what the market judges them on. A bare "operating
 * income" in a guidance table is the adjusted one.
 *
 * Constant currency is simpler - it is only expected when the guide says so.
 */
function expectedBasis(guide) {
  const label = String(guide.metric_as_written || "");
  const mk = markers(label + " " + String(guide.quote || ""));
  const metric = guide.metric || "other";

  const exempt = exemptFromAdjustment(metric, label);
  /* "Diluted net earnings per share growth" - P&G's GAAP guide, beside its
     "core EPS" one - says GAAP without the word. The reading marked it GAAP;
     the label's own plain word agrees. It was asked for as the ADJUSTED
     version and its growth built from core EPS: 3.6% scored against a GAAP
     guide of 6% to 8%. */
  if (!mk.gaap && !markers(label).adjusted && guide.basis === "gaap" && /\b(diluted|reported|net (income|earnings))\b/i.test(label)) mk.gaap = true;
  const wantsAdjusted = !exempt && !mk.gaap;

  return {
    wantsAdjusted,
    wantsCC: mk.cc,
    exempt,
    // Not sent to the model. Read by recheckRevenue: a guide that says GAAP
    // wants the GAAP line and is never re-asked for the adjusted one.
    saysGaap: mk.gaap,
    describe: [
      wantsAdjusted ? "the ADJUSTED (non-GAAP) version" : mk.gaap ? "the GAAP version" : "the figure as reported",
      mk.cc ? "in CONSTANT CURRENCY" : null,
    ].filter(Boolean).join(", "),
  };
}

/**
 * The period the actual must be for, in words.
 *
 * The omission that wasted an entire backfill. Every one of Macy's 34 pairs
 * was rejected for a period mismatch, and the mismatch was this prompt's
 * fault: it asked for "the period that has just ENDED" and added that where a
 * table shows several columns the quarter is the one wanted.
 *
 * Macy's guides the full year. Its March release reports the fourth quarter
 * AND the full year, on the same page, in the same table. Asked for the
 * quarter, the model correctly returned the quarter - against a full-year
 * guide, which the pairing then refused. Three years of full-year outcomes
 * were sitting in those filings and none of them was ever looked for.
 *
 * So the period is named. Not as a label the release would never print, but
 * described the way the company writes it, and the model is told to return
 * nothing rather than substitute a different period.
 */
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"];

/**
 * The month a fiscal quarter ends in, from the company's own year end.
 *
 * Delta's year ends in December, so its second quarter ends in June. Walmart's
 * ends in January, so its second quarter ends in July. Broadcom's ends in
 * early November, so its second quarter ends in May.
 */
function quarterEndMonth(quarter, cal) {
  if (!cal || !cal.fye || typeof cal.fye.month !== "number") return null;
  const back = (4 - quarter) * 3;
  return MONTH_NAMES[((cal.fye.month - back - 1) % 12 + 12) % 12];
}

function describePeriod(period, cal) {
  const m = String(period || "").match(/^(\d{4})(FY|Q([1-4]))$/);
  if (!m) return null;

  const year = m[1];
  if (m[2] === "FY") {
    return "the FULL FISCAL YEAR that the company labels " + year
      + " - the twelve-month or 52-week figure, NOT the fourth quarter";
  }

  const quarter = parseInt(m[3], 10);
  const ordinal = { 1: "first", 2: "second", 3: "third", 4: "fourth" }[quarter];

  /**
   * NAMED THE WAY THE COMPANY NAMES IT, not only by its ordinal.
   *
   * Delta's July 2024 release reports revenue up 5.4% and adjusted earnings per
   * share of $2.36, in plain bullets, on the first page. The model was asked
   * for "the second quarter of the fiscal year the company labels 2024" and
   * returned nothing at all - five of six requests came back empty against a
   * document that had the answers.
   *
   * The release never says "second quarter". It says "June quarter 2024",
   * eleven times, including in its own headline. Told to find a period that
   * does not appear in the text, the model reported no period rather than
   * substituting one - which is the behaviour it was asked for.
   *
   * So the quarter is described both ways. The ordinal stays first, because it
   * is what most filers print; the month-ended form follows, computed from the
   * company's own year end rather than guessed.
   */
  const month = quarterEndMonth(quarter, cal);
  const alias = month
    ? ", which this company may call the " + month + " quarter or the quarter ended in "
      + month + ","
    : "";

  return "the " + ordinal + " quarter of the fiscal year the company labels " + year
    + alias + " - that quarter alone, not the year to date and not the full year";
}

/**
 * Is this guide a level, or a change?
 *
 * Walmart guided net sales to "increase 4.0% to 5.0%" and the answer came back
 * as 184,574 - a dollar figure, from a table row printing the quarter and the
 * year to date side by side. The model had been told the metric name and the
 * basis and nothing about what sort of answer the question had.
 *
 * The fix then assumed every change is a percentage, which was wrong the other
 * way: "Interest, net Increase approximately $200M to $300M" is a change
 * measured in dollars, and asking for a percentage produced -74.7%. So a
 * change keeps the unit the company guided it in.
 */
function expectedAnswer(shape, unit) {
  const isChange = shape === "growth_range" || shape === "growth_point";

  if (isChange && unit === "percent") {
    return {
      kind: "change", unit: "percent",
      describe: "a percentage CHANGE versus the prior year, not a dollar or share figure",
    };
  }
  if (isChange) {
    return {
      kind: "change", unit: unit || "other",
      describe: "the CHANGE versus the prior year, measured in " + (unit || "the unit the release uses")
        + " - the movement, not the level",
    };
  }
  if (unit === "percent") {
    return {
      kind: "ratio", unit: "percent",
      describe: "a percentage - a margin, rate or percentage of revenue, not an absolute figure",
    };
  }
  return {
    kind: "level", unit: unit || "other",
    describe: "an absolute figure reported in " + (unit || "the unit the release uses"),
  };
}

/**
 * The metric name, with the guidance stripped out of it.
 *
 * Broadcom returned zero actuals from three good guides, and the model was
 * right to return nothing: it had been asked to find "Third quarter revenue
 * guidance" in the third-quarter results - a metric whose name contains the
 * word guidance and a period now in the past.
 */
export function cleanMetricName(written) {
  const s = (" " + String(written || "") + " ")
    .replace(/\b(first|second|third|fourth)\s+quarter\b/gi, " ")
    .replace(/\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+quarter\b/gi, " ")
    .replace(/\bof\s+fiscal\s+year\s*\d{2,4}\b/gi, " ")
    .replace(/\bfiscal\s+(year\s+)?\d{2,4}\b/gi, " ")
    .replace(/\bfull[-\s]?year\b/gi, " ")
    .replace(/\b[1-4]Q\s?\d{0,4}\b/gi, " ")
    .replace(/\bQ[1-4]\b/gi, " ")
    .replace(/\bFY\s?\d{2,4}\b/gi, " ")
    .replace(/\b(19|20)\d{2}\b/g, " ")
    .replace(/\b(guidance|outlook|forecast|expectations?|expected|projected)\b/gi, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,.:;-]+|[\s,.:;-]+$/g, "")
    .trim();

  return s.length >= 3 ? s : String(written || "").trim();
}

/**
 * What to look for, built from the guides in the previous release.
 *
 * A guide with no number is not a request. There is nothing to score it
 * against, so looking for its actual spends a lookup to learn nothing. The
 * test is the numbers themselves rather than the shape, which covers
 * reaffirmed, withdrawn, qualitative and anything empty in one rule.
 */
export function requestsFrom(guides, cal) {
  const seen = new Set();
  const out = [];

  for (const g of guides || []) {
    const hasNumber =
      typeof g.low === "number" ||
      typeof g.high === "number" ||
      typeof g.value === "number";
    if (!hasNumber) continue;

    const written = String(g.metric_as_written || "").trim();
    if (!written) continue;

    const query = cleanMetricName(written);
    const key = query.toLowerCase() + "|" + (g.basis || "") + "|" + (g.period || "");
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      metric: g.metric || "other",
      metric_as_written: written,
      query,
      basis: g.basis || "unclear",
      unit: g.unit || "other",
      shape: g.shape || "point",
      guidePeriod: g.period || null,
      periodWanted: describePeriod(g.period, cal),
      expect: expectedAnswer(g.shape, g.unit),
      expectBasis: expectedBasis(g),
      // Not sent to the model. Read by recheckGaap: what the guide says it is
      // measured from ("compared to $2.52 of earnings per share in 2023").
      guideQuote: g.quote || null,
      // Not sent to the model either: the guide came from a filing beside
      // its release, so the result is looked for beside the next one too.
      beside: Boolean(g.filed_beside),
    });
  }
  return out;
}

const SYSTEM = [
  "You read one company earnings press release and report ACTUAL REPORTED RESULTS.",
  "",
  "You are given a list of metrics. Each carries three binding fields:",
  "  PERIOD  - which period the figure must cover",
  "  BASIS   - which version of the measure",
  "  EXPECTS - what kind of number answers it",
  "",
  "A result is a figure for a completed period. A forecast, outlook, guidance or",
  "expectation is NOT a result. Never report one. If a metric appears only as a",
  "forecast, return it with value null.",
  "",
  "PERIOD is the field most easily got wrong. A release reporting a fourth quarter",
  "also reports the full year, in the same table, and they are different numbers.",
  "Find the period asked for. If the release does not report that period, return",
  "null - never substitute a different period, however adjacent.",
  "",
  "BASIS: a release often reports the same measure twice - as reported and",
  "adjusted, reported currency and constant currency. Take the one asked for. If",
  "it asks for adjusted and only an as-reported figure exists, return null.",
  "",
  "HEADINGS: many releases list results as short lines under a heading, and the",
  "HEADING states the period and the basis for every line beneath it. For example:",
  "  June Quarter 2024 GAAP Financial Results",
  "    Earnings per share of $2.01",
  "  June Quarter 2024 Adjusted Financial Results",
  "    Earnings per share of $2.36",
  "Both lines say only 'Earnings per share', but the second is the adjusted figure",
  "for the June quarter because its heading says so. Asked for adjusted EPS, the",
  "answer is 2.36. Use the heading to tell them apart; do not return null because",
  "the line itself repeats. Put that heading, verbatim, in section, and take",
  "period_text from it when the line does not state a period of its own. A release",
  "that also has a 'Full Year' heading reports the full year there - never answer",
  "a quarter with a figure from under a full-year heading.",
  "",
  "EXPECTS: if it asks for a change and the release reports only a level, return",
  "null - do NOT return the level. If it asks for a figure in one unit and only",
  "another unit is reported, return null. A number of the wrong kind is not the",
  "actual, however close its label sits.",
  "",
  "period_text is REQUIRED whenever value is not null. Say which period the figure",
  "you took actually belongs to, in the release's own words - it is checked against",
  "what was asked for. A figure with no period cannot be used and is discarded, so",
  "returning one without the other wastes the answer.",
  "",
  "Match on meaning, not on wording. 'Net sales' and 'total revenue' may be the same",
  "figure. 'Adjusted diluted EPS' and 'adjusted earnings per share' are the same.",
  "",
  "The document may contain several exhibits, separated by ===== markers. Read all.",
  "",
  "Return one row for EVERY metric you were given, in the same order, including the",
  "ones you could not find.",
  "",
  "Reply with JSON only. No prose, no markdown fences. Shape:",
  '{"actuals":[{',
  '  "id": the id of the request this answers, copied back unchanged,',
  '  "metric": "the metric you were asked for, copied back unchanged",',
  '  "found_as": "what this release calls it, verbatim, or null",',
  '  "section": "the heading the figure sits under, verbatim, or null",',
  '  "period_text": "the period the figure covers, in the release\'s words, or null",',
  '  "value": number or null,',
  '  "unit": "USD millions|USD billions|USD per share|percent|multiple|other",',
  '  "quote": "the sentence or table row it came from, verbatim, 40 words or fewer, or null"',
  "}]}",
  "",
  "Numbers exactly as written: $4.6 billion is value 4.6 with unit USD billions, not",
  "4600. A percentage is the number without the sign: 23.5.",
  "",
  "If a metric is genuinely absent, or the release reports only the wrong period,",
  "wrong basis or wrong kind of number, value null, found_as null, quote null.",
].join("\n");

/**
 * Which model reads the release for actuals.
 *
 * DeepSeek by default. Gemini when ACTUALS_MODEL is "gemini", or when the
 * diagnostic route is asked for it with ?model=gemini.
 *
 * Switchable rather than switched, because the evidence so far is one release.
 * Delta's March quarter 2026 release prints "Earnings per share of $0.64" under
 * "March Quarter 2026 Non-GAAP Financial Results", in the first fifty lines, and
 * DeepSeek returned nothing for it with the heading instruction in place and the
 * basis check able to read the heading. The prompt was not the problem and the
 * pipeline was not the problem. Whether a different model is the answer is a
 * question for the same release, run both ways, not for a changed default.
 */
const GEMINI_MODEL = "gemini-2.5-flash";
const GEMINI_ENDPOINT = (model, key) =>
  "https://generativelanguage.googleapis.com/v1beta/models/"
  + encodeURIComponent(model) + ":generateContent?key=" + encodeURIComponent(key);

function providerOf(env) {
  return String(env.ACTUALS_MODEL || "deepseek").toLowerCase() === "gemini" ? "gemini" : "deepseek";
}

/* How long one answer may take. DeepSeek in JSON mode can, on rare prompts,
   stream whitespace until it runs out of tokens and return nothing: GE's
   rebuild on 15 Oct 2026 hung fifteen minutes on one question, twice, and the
   whole company failed. A normal answer takes well under a minute. */
const ANSWER_TIMEOUT_MS = 180000;

async function askDeepSeek(env, user) {
  if (!env.DEEPSEEK_API_KEY) throw new Error("DEEPSEEK_API_KEY is not set.");

  const r = await fetch(ENDPOINT, {
    signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(ANSWER_TIMEOUT_MS) : undefined,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + env.DEEPSEEK_API_KEY,
    },
    body: JSON.stringify({
      model: MODEL,
      thinking: { type: "disabled" },
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: user },
      ],
    }),
  });

  if (!r.ok) throw new Error("DeepSeek returned " + r.status + ": " + (await r.text()).slice(0, 300));
  const data = await r.json();
  return ((data.choices || [])[0] || {}).message?.content || "";
}

/* The same request shape the earlier scorecard used for Gemini, where it ran
   as a fallback: the system instruction goes separately from the
   conversation, and JSON is asked for by MIME type rather than by format. */
async function askGemini(env, user) {
  if (!env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is not set.");

  const r = await fetch(GEMINI_ENDPOINT(env.GEMINI_MODEL || GEMINI_MODEL, env.GEMINI_API_KEY), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json",
      },
    }),
  });

  const body = await r.text();
  if (!r.ok) throw new Error("Gemini returned " + r.status + ": " + body.slice(0, 300));

  const data = JSON.parse(body);
  const cand = (data.candidates || [])[0];
  if (!cand) throw new Error("Gemini returned no candidate: " + body.slice(0, 300));
  return ((cand.content && cand.content.parts) || []).map((x) => x.text || "").join("").trim();
}

/**
 * Ask, and when the answer is empty or not JSON, ask again in halves.
 *
 * The question is the same as it always was the first time, so saved answers
 * are reused exactly. Only a question that failed is split, and each half is
 * a new, smaller question with its own saved answer. One measure that still
 * gets nothing back is left unanswered - "not reported" - instead of failing
 * every other measure of the company with it.
 */
async function callModel(env, requests, text) {
  try {
    return await callModelOnce(env, requests, text);
  } catch (e) {
    const empty = /did not return JSON|aborted|timeout|TimeoutError/i.test(String((e && (e.name + " " + e.message)) || e));
    if (!empty) throw e;
    if (requests.length <= 1) {
      console.error("  No usable answer for " + (requests[0] && requests[0].query) + ": left unanswered.");
      return [];
    }
    const mid = Math.ceil(requests.length / 2);
    const first = await callModel(env, requests.slice(0, mid), text);
    const second = await callModel(env, requests.slice(mid), text);
    const shift = (rows, by) => rows.map((r) => (r && r.id !== undefined && r.id !== null ? { ...r, id: Number(r.id) + by } : r));
    return shift(first, 0).concat(shift(second, mid));
  }
}

async function callModelOnce(env, requests, text) {
  const user = [
    "METRICS TO FIND:",
    JSON.stringify(requests.map((r, i) => ({
      id: i,
      metric: r.query,
      period: r.periodWanted || "the period that has just ended",
      basis: r.expectBasis.describe,
      expects: r.expect.describe,
      expects_unit: r.expect.unit,
    })), null, 1),
    "",
    "RELEASE:",
    text,
  ].join("\n");

  const content = providerOf(env) === "gemini"
    ? await askGemini(env, user)
    : await askDeepSeek(env, user);
  const clean = content.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();

  let parsed;
  try {
    parsed = JSON.parse(clean);
  } catch {
    throw new Error("Model did not return JSON: " + clean.slice(0, 300));
  }

  return Array.isArray(parsed.actuals) ? parsed.actuals : [];
}

/**
 * One answer turned into an actual: basis check, period, open-period test.
 * Moved out of actualsFrom unchanged, so the revenue re-check below runs its
 * answers through exactly the same checks as every other answer.
 */
function toActual(req, row, release, cal) {
  let value = typeof row.value === "number" ? row.value : null;
  const unit = row.unit || null;

  /* A decline printed in parentheses and read as growth. Constellation's
     "Wine and Spirits net sales ... (7 %)" came back as +7, and a guided
     4%-6% decline scored as "above". When the quote shows the figure ONLY
     in parentheses, it is negative. */
  /* ...except money that leaves the business. A cash flow statement prints
     capital expenditure, dividends and buybacks in brackets because they are
     outflows ("Capital expenditures (388.1)"), and companies guide them as
     positive amounts. Conagra's capex turned negative on the first run of
     this rule. */
  const outflow = req.metric === "capex"
    || /capital expend|capex|purchases? of|repurchas|buyback|dividend|paid|investments? in/i
      .test(String(req.metric_as_written || "") + " " + String(row.found_as || ""));
  if (typeof value === "number" && value > 0 && !outflow) {
    const q = String(row.quote || "").replace(/,/g, "");
    const v = String(value);
    const vs = [v, value.toFixed(1), value.toFixed(2)];
    // A small whole number alone in brackets is a footnote marker - "Segment
    // Margin (2)" - not a negative. Only a bracketed figure that carries a %
    // or $ sign, a decimal point, or is ten or more counts.
    const inParens = vs.some((x) => {
      const m = q.match(new RegExp("\\(\\s*(\\$?)\\s*" + x.replace(".", "\\.") + "\\s*(%?)\\s*\\)"));
      return m && (m[1] || m[2] || /\./.test(x) || value >= 10);
    });
    const bare = vs.some((x) => new RegExp("(^|[^(\\d.])\\$?\\s?" + x.replace(".", "\\.") + "(?![\\d.])(?!\\s*%?\\s*\\))").test(q));
    if (inParens && !bare) value = -value;
  }

  const wantedPercent = req.expect.unit === "percent";
  const gotPercent = unit === "percent";
  const unitMismatch = value !== null && Boolean(unit) && wantedPercent !== gotPercent;

  // What the release called the figure that was taken. The quote is included
  // because a table row often carries the qualifier the label omits.
  /* The heading is read as well as the label and the line.
   *
   * Delta lists results as bullets under "June Quarter 2024 Adjusted
   * Financial Results", and the bullet reads only "Earnings per share of
   * $2.36". This check looked for the word adjusted in the label and the
   * line, found it in neither, and refused the correct adjusted figure as
   * "the figure taken is as reported" - even on the runs where the model had
   * found exactly the right number. The basis was stated; it was stated one
   * line up. */
  const found = markers(String(row.found_as || "") + " " + String(row.section || "")
    + " " + String(row.quote || ""));

  let basisMismatch = null;
  if (value !== null && row.found_as) {
    if (req.expectBasis.wantsAdjusted && !found.adjusted && !needsNoLabel(req)) {
      basisMismatch = "The guide is on an adjusted basis and the figure taken is as reported.";
    } else if (!req.expectBasis.wantsAdjusted && !req.expectBasis.exempt && found.adjusted
      /* The figure's OWN label outranks the section it sits in. Constellation
         prints "EPS (GAAP) $(0.45)" inside a table headed for comparable
         measures; the section said adjusted, the line said GAAP, and the
         right GAAP figure was refused. */
      && !(/\b(gaap|reported)\b/i.test(String(row.found_as || "") + " " + String(row.quote || "").slice(0, 60))
        && !/non-?gaap|adjusted|comparable/i.test(String(row.found_as || "") + " " + String(row.quote || "").slice(0, 60)))
      /* Nor the other line in the same quote: P&G's "Diluted EPS $6.51 $6.02
         +8% Core EPS $6.83 $6.59 +4%" was taken as "Diluted EPS" and refused
         because "Core" sits later in the quote. A label that is plainly the
         GAAP one, with no adjusted word of its own, is GAAP. */
      && !(/\b(gaap|reported|diluted|net (income|earnings))\b/i.test(String(row.found_as || ""))
        && !markers(String(row.found_as || "")).adjusted)) {
      basisMismatch = "The guide is on a GAAP basis and the figure taken is adjusted.";
    } else if (req.expectBasis.wantsCC && !found.cc) {
      basisMismatch = "The guide is in constant currency and the figure taken is not.";
    }
  }

  /* THE PERIOD COMPARED AGAINST IS NOT THE PERIOD REPORTED. United's "TRASM
     up 0.6% compared to first-quarter 2023" came back with the period
     "first-quarter 2023" - the base of the comparison - and a Q1 2024 guide
     was refused as "different periods". When the stated period is the one
     the figure is compared WITH, it is set aside and the release's own
     period is used instead (below), exactly as for an unreadable one. */
  let periodText = row.period_text;
  if (periodText) {
    const esc = String(periodText).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp("\\b(compared\\s+(?:to|with)|versus|vs\\.?|from|over)\\s+(?:the\\s+)?(?:prior[-\\s]year\\s+)?" + esc, "i")
      .test(String(row.quote || ""))) {
      periodText = null;
    }
  }
  let resolved = cal
    ? resolvePeriod(periodText, cal, { referenceDate: release.filed, direction: "past" })
    : { period: null, why: "No fiscal calendar was supplied." };

  /* The period the release must be reporting, when the stated one cannot be
   * used.
   *
   * The first version only fired when the period text was MISSING, and it
   * almost never was. Broadcom returns wording we cannot parse rather than
   * no wording at all, so nine answers a run fell through a recovery written
   * for a case that barely happens.
   *
   * So it fires whenever the period is unresolved - absent, unparseable, or
   * a phrase never met before.
   *
   * With one exception, and it is the important one. If the stated text says
   * the figure covers a year-to-date or half-year span, that is not a period
   * we failed to read, it is the WRONG period honestly reported. Overriding
   * it would pair a six-month figure against a quarterly guide, which is the
   * failure this whole product is built to avoid. Those stay refused.
   */
  let periodAssumed = false;
  if (cal && value !== null && !resolved.period) {
    /* Only text that names a year-to-date span AND NOTHING ELSE counts as
     * honestly reporting the wrong period.
     *
     * "three and nine months ended August 2, 2026" is a table HEADER: the
     * table carries the quarter and the year to date side by side, and the
     * figure taken is almost certainly the quarter. Refusing it because the
     * words "nine months" appear throws away the answer over wording that
     * describes the table rather than the figure. */
    const stated = String(row.period_text || "");
    const namesYtd = /year[-\s]to[-\s]date|six months|nine months|26 weeks|39 weeks|half[-\s]year/i.test(stated);
    // "three AND nine months" is the wording, not "three months" - the first
    // attempt missed it and refused the very case it was written for.
    const namesQuarter =
      /three months|13 weeks|quarter|three\s+and\s+(six|nine)\s+months|13\s+and\s+(26|39)\s+weeks/i
        .test(stated);
    const statedWrongSpan = namesYtd && !namesQuarter;

    /* "TWELVE MONTHS", and nothing more, is the year. Johnson & Johnson's
       fourth-quarter tables head the column just so; with no date beside it
       the text could not be placed, the figure was given the QUARTER the
       release reports, and a full-year guide was refused as "different
       periods". In the release that reports the fourth quarter, a
       twelve-month or full-year figure is the fiscal year just ended. */
    const namesYear = /\b(twelve|12)\s+months\b|\bfull[-\s]year\b|\b(fiscal\s+)?year\s+ended\b|\b(52|53)\s+weeks\b/i.test(stated)
      && !namesQuarter && !namesYtd;
    const reported = namesYear ? periodReportedBy(release.filed, cal) : null;
    if (reported && /Q4$/.test(reported)) {
      resolved = {
        period: reported.replace(/Q4$/, "FY"),
        how: 'the stated period ("' + stated + '") names a full year and no date, and this release reports the fourth quarter, so it was taken as the fiscal year just ended',
      };
      periodAssumed = true;
    } else if (!statedWrongSpan) {
      const fromFiling = periodReportedBy(release.filed, cal);
      if (fromFiling) {
        resolved = {
          period: fromFiling,
          how: "the stated period could not be read"
            + (row.period_text ? ' ("' + row.period_text + '")' : " and none was given")
            + ", so the quarter this release reports was taken from its filing date",
        };
        periodAssumed = true;
      }
    }
  }

  /* HAD THE PERIOD ENDED WHEN THIS RELEASE WAS FILED?
   *
   * Coca-Cola's July 2026 release was asked for its FY2026 free cash flow
   * and answered with $12.4bn - the raised outlook, not a result. The pair
   * then read "guided 12.2, reported 12.4": one guide scored against the
   * next. The same for its tax rate, capex and operating cash flow, in every
   * run so far. periodIsClosedBy existed for exactly this and nothing called
   * it. A figure for a period still open is an outlook, whatever the model
   * called it. Marked here, refused in pairing with its own reason. */
  const periodOpen = Boolean(
    cal && resolved.period && release && release.filed
    && !periodIsClosedBy(resolved.period, release.filed, cal)
  );

  return {
    metric: req.metric,
    metric_as_written: req.metric_as_written,
    asked_as: req.query,
    basis: req.basis,
    expected_basis: req.expectBasis.describe,
    guided_shape: req.shape,
    guided_unit: req.unit,
    guide_period: req.guidePeriod,
    period_wanted: req.periodWanted,
    expected: req.expect.describe,
    found_as: row.found_as ?? null,
    section: row.section ?? null,
    period_text: row.period_text ?? null,
    period: resolved.period,
    period_assumed: periodAssumed,
    period_open: periodOpen,
    period_how: resolved.how || null,
    period_why: resolved.why || null,
    value,
    unit,
    unit_mismatch: unitMismatch,
    basis_mismatch: basisMismatch,
    quote: row.quote ?? null,
  };
}

/**
 * Measures that never carry an "adjusted" label, because they have no GAAP
 * version to distinguish them from - or no basis at all.
 *
 * Free cash flow, organic sales, segment margin, EBITDA and comparable sales
 * are non-GAAP by definition; a release prints "Free cash flow", not
 * "Adjusted free cash flow". Fuel price per gallon, capacity and a tax rate
 * are simply facts. Honeywell's free cash flow, organic growth and segment
 * margin, and United's fuel price, were refused quarter after quarter as
 * "the figure taken is as reported" when there was no other figure to take.
 *
 * Read from the guide's own label only, so the question sent is unchanged.
 */
const NO_LABEL_NEEDED = /free cash flow|\bfcf\b|organic|segment (margin|profit)|ebitda|comparable (store )?sales|same[- ]store|comps\b|per gallon|fuel price|capacity|\basms?\b|tax rate|share count|shares outstanding/i;
function needsNoLabel(req) {
  return NO_LABEL_NEEDED.test(String(req.metric_as_written || "") + " " + String(req.query || ""));
}

/* ------------------------------------------------------------------ *
 * Revenue: the adjusted line, when the release prints one
 * ------------------------------------------------------------------ */

/**
 * Does this release print an adjusted revenue line?
 *
 * Read from the release text by code, not by the model. Delta's reads
 * "Total Revenue, adjusted $ 14,223"; narratives say "adjusted operating
 * revenue". Either form counts.
 */
const ADJUSTED_REVENUE_LINE =
  /\b(?:total\s+)?(?:operating\s+)?revenues?\s*,\s*adjusted\b|\badjusted\s+(?:total\s+)?(?:operating\s+)?revenues?\b/i;

export function printsAdjustedRevenue(text) {
  return ADJUSTED_REVENUE_LINE.test(String(text || ""));
}

/**
 * Which revenue answers need asking again, for the adjusted line.
 *
 * All three must hold:
 *   - the request is revenue and its guide does not say GAAP;
 *   - the answer is not already the adjusted figure (a plain line was taken,
 *     or nothing was found at all);
 *   - the release itself prints an adjusted revenue line.
 * A company with no adjusted revenue never gets past the third test, so its
 * answers and its costs are untouched.
 */
function revenueToRecheck(requests, actuals, text, release, cal) {
  if (!printsAdjustedRevenue(text)) return [];
  const out = [];
  requests.forEach((req, i) => {
    if (req.metric !== "revenue" || req.expectBasis.saysGaap) return;
    // A period that had not ended when the release was filed has no result
    // to find. Delta's July and October 2023 releases were each re-asked for
    // full-year 2023 revenue and, correctly, returned nothing - two paid
    // questions that could only ever come back empty.
    if (!guidePeriodClosed(req, release, cal)) return;
    const a = actuals[i];
    const found = markers(String(a.found_as || "") + " " + String(a.section || "") + " " + String(a.quote || ""));
    if (a.value !== null && found.adjusted) return;
    out.push(i);
  });
  return out;
}

/**
 * The same request, asking for the adjusted line.
 *
 * A NEW question, so it has its own fingerprint and is paid once, then saved.
 * The original question is untouched and its saved answer is still used.
 */
function adjustedRevenueRequest(req) {
  return {
    ...req,
    expectBasis: {
      wantsAdjusted: true,
      wantsCC: req.expectBasis.wantsCC,
      exempt: false,
      saysGaap: false,
      describe: "the ADJUSTED revenue line - where the release prints both a total revenue line and"
        + " an adjusted revenue line, take the ADJUSTED one"
        + (req.expectBasis.wantsCC ? ", in CONSTANT CURRENCY" : ""),
    },
  };
}

/**
 * Ask again for the adjusted revenue line, and use it only if it passes.
 *
 * The answer runs through toActual, the same checks as every other answer.
 * It replaces the original only if it came back with a number, labelled as
 * adjusted revenue, with no basis or unit problem, and for the period the
 * guide was for. Otherwise the original stands - which is right for a figure
 * that has no adjusted version.
 *
 * Every replacement keeps what it replaced, so it can be audited.
 */
async function recheckRevenue(env, requests, actuals, text, release, cal) {
  const idx = revenueToRecheck(requests, actuals, text, release, cal);
  const adjustedFor = new Map();
  if (!idx.length) return { asked: 0, replaced: 0, adjustedFor };

  const again = idx.map((i) => adjustedRevenueRequest(requests[i]));
  // Remembered for growthFromLevels: once the release is known to print an
  // adjusted revenue line, the adjusted line is the one to build growth from.
  idx.forEach((i, j) => adjustedFor.set(i, again[j]));
  let rows;
  try {
    rows = await callModel(env, again, text);
  } catch (e) {
    console.log("Revenue re-check failed for " + release.accession + ": " + e.message);
    return { asked: idx.length, replaced: 0, adjustedFor };
  }

  const byId = new Map();
  for (const row of rows) {
    if (row.id !== undefined && row.id !== null && !byId.has(Number(row.id))) byId.set(Number(row.id), row);
  }

  let replaced = 0;
  idx.forEach((i, j) => {
    const row = byId.get(j) || {};
    const cand = toActual(again[j], row, release, cal);
    const label = String(cand.found_as || "") + " " + String(cand.quote || "");
    const ok = cand.value !== null
      && !cand.basis_mismatch
      && !cand.unit_mismatch
      && !cand.period_open
      && /revenue|sales/i.test(label)
      && Boolean(cand.period)
      && (!requests[i].guidePeriod || cand.period === requests[i].guidePeriod);

    const before = actuals[i];
    console.log("Revenue re-check " + release.accession + " " + (requests[i].guidePeriod || "?")
      + ": was " + JSON.stringify(before.found_as) + " " + before.value
      + ", adjusted answer " + JSON.stringify(cand.found_as) + " " + cand.value
      + (ok ? " - REPLACED" : " - kept original"));

    if (ok) {
      actuals[i] = {
        ...cand,
        // What was asked stays as it was: the guide's own basis and wording.
        basis: before.basis,
        expected_basis: before.expected_basis,
        revenue_recheck: "replaced",
        replaced_figure: { found_as: before.found_as, value: before.value, quote: before.quote },
      };
      replaced++;
    } else {
      actuals[i] = { ...before, revenue_recheck: "kept" };
    }
  });

  return { asked: idx.length, replaced, adjustedFor };
}

/** Had the guided period ended by the time this release was filed? */
function guidePeriodClosed(req, release, cal) {
  if (!req.guidePeriod || !release || !release.filed || !cal) return true;
  return periodIsClosedBy(req.guidePeriod, release.filed, cal);
}

/* ------------------------------------------------------------------ *
 * Any adjusted guide answered with the as-reported figure
 * ------------------------------------------------------------------ */

/**
 * Ask again, explicitly, for the adjusted line.
 *
 * The revenue re-check above, for every other measure. Micron prints GAAP and
 * non-GAAP side by side - "Percent of revenue 84.6 % 74.4 % 37.7 % 84.9 % ..."
 * is one row with the GAAP quarters first and the non-GAAP quarters after -
 * and its gross margin guide, which is non-GAAP, was refused in every one of
 * nine quarters because the figure taken carried no adjusted label. Three EPS
 * quarters were lost the same way.
 *
 * Triggered by code, not by the model: only where this answer was already
 * refused for exactly that reason ("the guide is on an adjusted basis and the
 * figure taken is as reported"), for a period that has ended. A new question,
 * paid once and saved; the original is untouched. The answer is used only if
 * it passes the same checks as any other - including carrying an adjusted
 * label - and is for the guided period. Otherwise the refusal stands.
 */
async function recheckAdjusted(env, requests, actuals, adjustedFor, text, release, cal) {
  const idx = [];
  requests.forEach((req, i) => {
    const a = actuals[i];
    if (!a || !a.basis_mismatch || !req.expectBasis.wantsAdjusted) return;
    if (adjustedFor && adjustedFor.has(i)) return;       // revenue: asked already
    if (!guidePeriodClosed(req, release, cal)) return;
    idx.push(i);
  });
  if (!idx.length) return { asked: 0, replaced: 0 };

  const again = idx.map((i) => ({
    ...requests[i],
    expectBasis: {
      ...requests[i].expectBasis,
      exempt: false,
      describe: "the ADJUSTED / NON-GAAP figure. Where the release prints GAAP and non-GAAP figures"
        + " side by side, or in a reconciliation, take the NON-GAAP one, and put the heading or"
        + " column label that says it is non-GAAP (or adjusted) in section"
        + (requests[i].expectBasis.wantsCC ? ", in CONSTANT CURRENCY" : ""),
    },
  }));

  let rows;
  try {
    rows = await callModel(env, again, text);
  } catch (e) {
    console.log("Adjusted re-check failed for " + release.accession + ": " + e.message);
    return { asked: idx.length, replaced: 0 };
  }
  const byId = new Map();
  for (const row of rows) {
    if (row.id !== undefined && row.id !== null && !byId.has(Number(row.id))) byId.set(Number(row.id), row);
  }

  let replaced = 0;
  idx.forEach((i, j) => {
    const cand = toActual(again[j], byId.get(j) || {}, release, cal);
    const ok = cand.value !== null
      && !cand.basis_mismatch
      && !cand.unit_mismatch
      && !cand.period_open
      && Boolean(cand.period)
      && (!requests[i].guidePeriod || cand.period === requests[i].guidePeriod);
    const before = actuals[i];
    console.log("Adjusted re-check " + release.accession + " " + (requests[i].guidePeriod || "?") + " "
      + requests[i].metric_as_written + ": was " + JSON.stringify(before.found_as) + " " + before.value
      + ", adjusted answer " + JSON.stringify(cand.found_as) + " " + cand.value
      + (ok ? " - REPLACED" : " - kept refusal"));
    if (!ok) return;
    actuals[i] = {
      ...cand,
      basis: before.basis,
      expected_basis: before.expected_basis,
      adjusted_recheck: "replaced",
      replaced_figure: { found_as: before.found_as, value: before.value, quote: before.quote },
    };
    replaced++;
  });
  return { asked: idx.length, replaced };
}


/* ------------------------------------------------------------------ *
 * A GAAP guide answered with an adjusted figure: ask for the GAAP one
 * ------------------------------------------------------------------ */

/* Does the guide itself say it is the GAAP / reported figure? By its label
   ("reported EPS", "Tax rate: reported", "GAAP diluted EPS"), or by the
   prior-year figure it says it is measured from, when the result line found
   shows a different one (McCormick: "compared to $2.52 of earnings per share
   in 2023" - GAAP; the adjusted line shows $2.70). */
function guideIsGaap(req, a) {
  const label = String(req.metric_as_written || "");
  if (/\b(reported|gaap)\b/i.test(label) && !/non-?gaap|adjusted|comparable/i.test(label)) return true;
  const said = String(req.guideQuote || "");
  const prior = guidedFrom(said);
  if (prior !== null && a && typeof a.value === "number") {
    const nums = (String(a.quote || "").replace(/,/g, "").match(/\d+\.?\d*/g) || []).map(Number);
    if (nums.length >= 2 && !nums.some((x) => sameBase(x, prior))) return true;
  }
  /* Plain revenues in dollars, or a line that opens with "Adjusted" under a
     label that hides it: score.js will not score these on an adjusted figure
     (UnitedHealth, Netflix, 24 Dec 2026), so the GAAP one is asked for. */
  if (a && !markers(label + " " + said).adjusted && !/\bcomparable\b/i.test(label + " " + said)) {
    if (req.metric === "revenue" && /^USD (?:m|b)illions$/.test(String(req.unit || "")) && /\badjusted\b/i.test(String(a.found_as || ""))) return true;
    if (/^\W*adjusted\b/i.test(String(a.quote || "")) && !markers(String(a.found_as || "")).adjusted) return true;
  }
  return false;
}

/**
 * Ask once more, for the GAAP figure, where a GAAP guide was answered with
 * an adjusted one.
 *
 * Until now such pairs were refused (pairing.js) - safe, but the guide went
 * unscored though the release prints the GAAP figure plainly. A short,
 * saved question for just those, the mirror of the adjusted re-check above.
 * The new answer is used only if it is NOT itself labelled adjusted,
 * comparable or non-GAAP, is for the guided period, and - when the guide
 * names its prior-year figure - its line shows that figure.
 */
async function recheckGaap(env, requests, actuals, text, release, cal) {
  const idx = [];
  requests.forEach((req, i) => {
    const a = actuals[i];
    if (!a || a.value === null || a.period_open) return;
    if (!guidePeriodClosed(req, release, cal)) return;
    const took = markers(String(a.found_as || "") + " " + String(a.section || "") + " " + String(a.quote || "").slice(0, 80));
    const comparable = /\bcomparable\b/i.test(String(a.found_as || "") + " " + String(a.quote || "").slice(0, 80));
    if (!(took.adjusted || comparable)) return;
    if (!guideIsGaap(req, a)) return;
    idx.push(i);
  });
  if (!idx.length) return { asked: 0, replaced: 0 };

  const again = idx.map((i) => ({
    ...requests[i],
    expectBasis: {
      ...requests[i].expectBasis,
      wantsAdjusted: false,
      describe: "the GAAP / AS-REPORTED figure - NOT the adjusted, comparable, core or non-GAAP one."
        + " Where the release prints both, take the GAAP line, and put the label that shows it in found_as",
    },
  }));

  let rows;
  try {
    rows = await callModel(env, again, text);
  } catch (e) {
    console.log("GAAP re-check failed for " + release.accession + ": " + e.message);
    return { asked: idx.length, replaced: 0 };
  }
  const byId = new Map();
  for (const row of rows) {
    if (row.id !== undefined && row.id !== null && !byId.has(Number(row.id))) byId.set(Number(row.id), row);
  }

  let replaced = 0;
  idx.forEach((i, j) => {
    const cand = toActual(again[j], byId.get(j) || {}, release, cal);
    const where = String(cand.found_as || "") + " " + String(cand.section || "") + " " + String(cand.quote || "").slice(0, 80);
    const stillAdjusted = markers(where).adjusted || /\bcomparable\b/i.test(where);
    const prior = guidedFrom(requests[i].guideQuote);
    const shown = (String(cand.quote || "").replace(/,/g, "").match(/\d+\.?\d*/g) || []).map(Number);
    const priorOk = prior === null || shown.some((x) => sameBase(x, prior));
    const ok = cand.value !== null && !stillAdjusted && !cand.unit_mismatch && !cand.period_open
      && Boolean(cand.period) && (!requests[i].guidePeriod || cand.period === requests[i].guidePeriod) && priorOk;
    const before = actuals[i];
    console.log("GAAP re-check " + release.accession + " " + (requests[i].guidePeriod || "?") + " "
      + requests[i].metric_as_written + ": was " + JSON.stringify(before.found_as) + " " + before.value
      + ", GAAP answer " + JSON.stringify(cand.found_as) + " " + cand.value + (ok ? " - REPLACED" : " - kept"));
    if (!ok) return;
    actuals[i] = { ...cand, basis_mismatch: null, gaap_recheck: "replaced",
      replaced_figure: { found_as: before.found_as, value: before.value, quote: before.quote } };
    replaced++;
  });
  return { asked: idx.length, replaced };
}

/* ------------------------------------------------------------------ *
 * A second look at figures that came back empty
 * ------------------------------------------------------------------ */

/* The figure, or the same figure a thousand times larger or smaller, printed
   in the quote: $1.963bn is printed "$1,963 million". */
function valueInQuoteAnyScale(value, quote) {
  if (typeof value !== "number") return false;
  return [value, value * 1000, value / 1000].some((v) => numberInQuote(Number(v.toFixed(6)), quote));
}

const SECOND_LOOK_LIMIT = 30;

/* ------------------------------------------------------------------ *
 * Did the release itself measure this result against guidance?
 * ------------------------------------------------------------------ */

/* The same test score.js applies to the quoted line. */
const AGAINST_GUIDE = /\b(outperform\w*|better than|exceed\w*|ahead of|above|beat|below|short of|missed|in line with|consistent with)\b[^.]{0,80}\b(guidance|outlook|forecast)\b/i;

/* The words that name a measure in running text. */
function measureWords(label) {
  const l = String(label || "").toLowerCase();
  if (/\beps\b|earnings per (\w+ )?share/.test(l)) return /\b(eps|earnings per (\w+ )?share)\b/i;
  if (/ebitda/.test(l)) return /\bebitda\b/i;
  if (/net income|net earnings/.test(l)) return /\bnet (income|earnings)\b/i;
  if (/operating (income|profit)/.test(l)) return /\boperating (income|profit)\b/i;
  if (/free cash flow/.test(l)) return /\bfree cash flow\b/i;
  if (/revenue|sales/.test(l)) return /\b(revenues?|sales)\b/i;
  return null;
}

/**
 * The sentence, if any, in which the release measures this figure against
 * its own guidance.
 *
 * Carnival writes it in words - "adjusted net income of $134 million was
 * $170 million better than March guidance" - in the summary, while the figure
 * itself is read from a table row. The size check in score.js looked only at
 * the table row, found no such sentence, and marked a result the company had
 * itself confirmed as a probable wrong row. The whole release is searched
 * here, sentence by sentence; free, no model involved.
 */
export function statedAgainstGuide(text, label) {
  const words = measureWords(label);
  if (!words || !text) return null;
  const sentences = String(text).split(/(?<=[.;])\s+/);
  for (const s of sentences) {
    if (s.length > 600) continue;
    if (/forward[-\s]looking/i.test(s)) continue;
    if (words.test(s) && AGAINST_GUIDE.test(s)) return s.trim().slice(0, 300);
  }
  return null;
}

/**
 * Ask once more, and only, for the figures that came back empty.
 *
 * Carnival's June 2026 release was asked for 32 figures at once and the saved
 * answer came back empty for nearly all of them - EPS, EBITDA and net income
 * printed plainly in the release among them. A fresh run of the same question
 * found EPS ($0.41) and net income ($569m). A long list makes the model skip
 * figures; a short one, of only what it missed, is an easier question.
 *
 * Triggered by code: only for answers with no figure, for a period that has
 * ended by the release. A NEW question, paid once and saved; the original is
 * untouched, so every saved answer stays valid. The answer is used only if it
 * passes every check any other answer passes, is for the guided period, and
 * the figure is actually printed in the line it quotes. Otherwise the empty
 * answer stands.
 */
async function secondLook(env, requests, actuals, text, release, cal) {
  const idx = [];
  requests.forEach((req, i) => {
    const a = actuals[i];
    if (!a || a.value !== null || a.period_open) return;
    if (!req.guidePeriod || !guidePeriodClosed(req, release, cal)) return;
    // Growth guides have their own, better second step: the change is built
    // from two printed amounts (growthFromLevels, next).
    const isGrowth = (req.shape === "growth_range" || req.shape === "growth_point") && req.unit === "percent";
    if (isGrowth && priorYearPeriod(req.guidePeriod)) return;
    idx.push(i);
  });
  if (!idx.length) return { asked: 0, found: 0 };
  const ask = idx.slice(0, SECOND_LOOK_LIMIT);
  const again = ask.map((i) => requests[i]);

  let rows;
  try {
    rows = await callModel(env, again, text);
  } catch (e) {
    console.log("Second look failed for " + release.accession + ": " + e.message);
    return { asked: ask.length, found: 0 };
  }
  const byId = new Map();
  for (const row of rows) {
    if (row.id !== undefined && row.id !== null && !byId.has(Number(row.id))) byId.set(Number(row.id), row);
  }

  let found = 0;
  ask.forEach((i, j) => {
    const cand = toActual(again[j], byId.get(j) || {}, release, cal);
    const ok = cand.value !== null
      && !cand.basis_mismatch
      && !cand.unit_mismatch
      && !cand.period_open
      && Boolean(cand.period)
      && cand.period === requests[i].guidePeriod
      && valueInQuoteAnyScale(cand.value, cand.quote);
    console.log("Second look " + release.accession + " " + requests[i].guidePeriod + " "
      + requests[i].metric_as_written + ": " + JSON.stringify(cand.found_as) + " " + cand.value
      + (ok ? " - USED" : " - left empty"));
    if (!ok) return;
    actuals[i] = { ...cand, second_look: "found" };
    found++;
  });
  return { asked: ask.length, found };
}

/* ------------------------------------------------------------------ *
 * The deep look: past the character budget
 * ------------------------------------------------------------------ */

/**
 * The model reads at most MAX_CHARS of a filing. JPMorgan's 8-K carries a
 * three-megabyte supplement, and its full-year Card Services net charge-off
 * rate - guided every year - sits deep inside it: "No reported figure was
 * found" for 2023, 2024 and 2025. Wells Fargo's expense line is the same.
 *
 * For a figure every earlier step left empty, the WHOLE filing is searched in
 * code for the lines that carry the measure's words - a word missing from the
 * line itself (a segment's name: "Card Services") must be in the lines above
 * it, where a section heading sits - and only those passages, with the start
 * of the release for its dates, are put to the model. The answer passes every
 * check any other answer passes, and its figure must be in the line it quotes.
 */
const ABBREVIATIONS = [
  [/\bncos?\b/gi, "net charge-off"], [/\bnii\b/gi, "net interest income"], [/\bfcf\b/gi, "free cash flow"],
  [/\bcapex\b/gi, "capital expenditures"], [/\bopex\b/gi, "operating expenses"], [/\bsg&a\b/gi, "selling general administrative"],
];
const NOT_SEARCHED = /^(adjusted|adj|gaap|non|reported|total|the|of|and|for|per|its|our|full|year|fy|outlook|guidance|expected|approximately|excluding|including|basis|growth|change)$/;
function searchWords(label) {
  let l = String(label || "");
  for (const [re, to] of ABBREVIATIONS) l = l.replace(re, " " + to + " ");
  return Array.from(new Set(l.toLowerCase().replace(/\([^)]*\)/g, " ").replace(/[^a-z ]/g, " ").split(/\s+/)
    .filter((w) => w.length > 2 && !NOT_SEARCHED.test(w))));
}
export function deepPassages(full, label, room = 30000) {
  const words = searchWords(label);
  if (!words.length || !full) return [];
  const lines = String(full).split("\n");
  const low = lines.map((x) => x.toLowerCase());
  // By stem: "dividends" finds "dividend payments", "repurchases" finds "repurchased".
  const stem = (w) => w.length > 4 ? w.replace(/(es|s|ed|ing)$/, "") : w;
  const has = (line, w) => new RegExp("\\b" + stem(w)).test(line);
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].length > 400 || !/\d/.test(lines[i])) continue;
    const inLine = words.filter((w) => has(low[i], w));
    if (inLine.length < Math.min(2, words.length)) continue;
    const missing = words.filter((w) => !inLine.includes(w));
    if (missing.length) {
      const above = low.slice(Math.max(0, i - 120), i).join(" ");
      if (!missing.every((w) => has(above, w))) continue;
    }
    hits.push({ i, score: inLine.length });
  }
  hits.sort((a, b) => b.score - a.score || a.i - b.i);
  const out = [];
  let used = 0;
  const taken = new Set();
  for (const h of hits) {
    if (taken.has(h.i)) continue;
    const a = Math.max(0, h.i - 25), b = Math.min(lines.length - 1, h.i + 3);
    /* The column headings ("QUARTERLY TRENDS FULL YEAR / 4Q25 3Q25 ... 2025
       2024") say which figure is the year. When they sit above the window,
       they are put in front of it. */
    let head = "";
    for (let k = a - 1; k >= Math.max(0, h.i - 150); k--) {
      if (columnPeriods(lines[k]).length >= 3) { head = lines.slice(Math.max(0, k - 2), k + 1).join("\n") + "\n...\n"; break; }
    }
    const passage = (head + lines.slice(a, b + 1).join("\n")).slice(-3500);
    if (used + passage.length > room) break;
    for (let k = a; k <= b; k++) taken.add(k);
    out.push(passage);
    used += passage.length;
  }
  return out;
}

/* The deep look's passages hold both versions of a measure side by side, so
   its answer must name the same side the guide does. P&G's "diluted net
   earnings per share growth" came back as "Core EPS" 4% - the adjusted
   twin - and would have been scored as the GAAP guide's result. */
export function sameSide(asked, found) {
  const adj = /adjusted|\bcore\b|non-?gaap|comparable|underlying|excluding/i;
  const plain = /\b(diluted|gaap|reported|net (income|earnings))\b/i;
  const a = String(asked || ""), f = String(found || "");
  if (plain.test(a) && !adj.test(a) && adj.test(f)) return false;
  if (adj.test(a) && plain.test(f) && !adj.test(f)) return false;
  return true;
}

/* And the same measure. Coca-Cola's "cash flow from operations excluding the
   fairlife payment" came back from the passages as "Free Cash Flow Excluding
   the fairlife ... Payment": the passage held both lines. The answer must
   carry most of the guide's own words, and no word that makes it a different
   measure (free, gross, net, operating, pre-tax...) the guide does not have. */
const DIFFERENT_MEASURE = ["free", "gross", "net", "operating", "pretax", "pre", "after", "comparable", "constant", "organic", "per", "margin", "growth"];
export function sameMeasure(asked, found, heading) {
  // A table row is often named only by its part ("Card Services") under a
  // heading that names the measure ("Net charge-off/(recovery) rate").
  const a = searchWords(asked), f = searchWords(String(found || "") + " " + String(heading || ""));
  if (!a.length || !f.length) return false;
  const stem = (w) => (w.length > 4 ? w.replace(/(es|s|ed|ing)$/, "") : w);
  const fs = new Set(f.map(stem)), as = new Set(a.map(stem));
  const shared = a.filter((w) => fs.has(stem(w))).length;
  // A row named only by a part of the guide's own name ("Card Services" for
  // "Card Services NCO rate") is that row; the unit check still applies.
  const own = searchWords(found);
  const subset = own.length > 0 && own.every((w) => as.has(stem(w)));
  if (shared / a.length < 0.5 && !subset) return false;
  const raw = (x) => { let l = String(x || ""); for (const [re, to] of ABBREVIATIONS) l = l.replace(re, " " + to + " "); return l.toLowerCase(); };
  for (const w of DIFFERENT_MEASURE) {
    const re = new RegExp("\\b" + w + "\\b");
    if (re.test(raw(found)) && !re.test(raw(asked))) return false;
  }
  return true;
}

async function deepLook(env, requests, actuals, full, text, release, cal) {
  // Also within the budget: a short question about a few passages finds
  // what a long list of thirty skipped.
  if (!full) return { asked: 0, found: 0 };
  const idx = [];
  requests.forEach((req, i) => {
    const a = actuals[i];
    if (!a || a.value !== null || a.period_open) return;
    if (!req.guidePeriod || !guidePeriodClosed(req, release, cal)) return;
    idx.push(i);
  });
  if (!idx.length) return { asked: 0, found: 0 };
  const ask = [];
  const passages = [];
  for (const i of idx.slice(0, 8)) {
    const p = deepPassages(full, requests[i].metric_as_written, 12000);
    if (!p.length) continue;
    ask.push(i);
    passages.push(...p);
  }
  if (!ask.length) return { asked: 0, found: 0 };
  const again = ask.map((i) => requests[i]);
  const body = "THE START OF THE RELEASE (for its date and the periods it reports):\n" + String(full).slice(0, 1500)
    + "\n\nPASSAGES FROM THE SAME FILING THAT MAY CARRY THESE FIGURES:\n" + Array.from(new Set(passages)).join("\n=====\n");
  let rows;
  try {
    rows = await callModel(env, again, body.slice(0, MAX_CHARS));
  } catch (e) {
    console.log("Deep look failed for " + release.accession + ": " + e.message);
    return { asked: ask.length, found: 0 };
  }
  const byId = new Map();
  for (const row of rows) {
    if (row.id !== undefined && row.id !== null && !byId.has(Number(row.id))) byId.set(Number(row.id), row);
  }
  const flatFull = String(full).replace(/\s+/g, " ");
  let found = 0;
  ask.forEach((i, j) => {
    const cand = toActual(again[j], byId.get(j) || {}, release, cal);
    const q = String(cand.quote || "").replace(/\s+/g, " ").trim();
    const ok = cand.value !== null
      && !cand.basis_mismatch
      && !cand.unit_mismatch
      && !cand.period_open
      && Boolean(cand.period)
      && cand.period === requests[i].guidePeriod
      && valueInQuoteAnyScale(cand.value, cand.quote)
      && q.length >= 8 && flatFull.includes(q.split(/\s*(?:\.\.\.|\u2026)\s*/)[0].slice(0, 50))
      && sameSide(requests[i].metric_as_written, cand.found_as)
      && sameMeasure(requests[i].metric_as_written, cand.found_as, cand.section);
    console.log("Deep look " + release.accession + " " + requests[i].guidePeriod + " "
      + requests[i].metric_as_written + ": " + JSON.stringify(cand.found_as) + " " + cand.value
      + (ok ? " - USED" : " - left empty"));
    if (!ok) return;
    actuals[i] = { ...cand, deep_look: "found" };
    found++;
  });
  return { asked: ask.length, found };
}

/* ------------------------------------------------------------------ *
 * A figure read straight from a table whose columns are periods
 * ------------------------------------------------------------------ */

/**
 * Netflix prints one table: a row per measure, a column per quarter, the
 * last column the forecast.
 *
 *   (in millions except per share data) Q2'25 Q3'25 Q4'25 Q1'26 Q2'26 Q3'26 Forecast
 *   Operating Income $ 3,775 $ 3,248 $ 2,957 $ 3,957 $ 4,193 $ 4,268
 *
 * The forecast is read from it as a guide - and three months later the
 * result sits in the same row, one column to the left. The model, asked for
 * "operating income for the second quarter", came back empty for twenty-two
 * such guides. No reading is needed: the header names each column's period
 * and the row carries the measure's own label.
 *
 * Used only where every other step left the answer empty, only where the row
 * has exactly one figure per column, and only for the column whose heading
 * is the period guided. Returns a row in the shape the model returns, so it
 * passes through the same checks as any other answer.
 */
const COLUMN_PERIOD = /\bQ([1-4])\s?['\u2019]?\s?(\d{2}|\d{4})\b|\b([1-4])Q\s?['\u2019]?(\d{2}|\d{4})\b|\bFY\s?['\u2019]?(\d{2}|\d{4})\b/g;
function columnPeriods(line) {
  const out = [];
  for (const m of String(line).matchAll(COLUMN_PERIOD)) {
    const q = m[1] || m[3] || null;
    const yy = m[2] || m[4] || m[5];
    const year = yy.length === 2 ? 2000 + Number(yy) : Number(yy);
    out.push({ period: year + (q ? "Q" + q : "FY"), text: m[0] });
  }
  return out;
}
export function fromPeriodTable(text, req) {
  const want = req && req.guidePeriod;
  const name = String((req && req.metric_as_written) || "").toLowerCase().replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
  if (!want || !name || !text) return null;
  const lines = String(text).split("\n");
  const hits = [];
  for (let h = 0; h < lines.length; h++) {
    if (lines[h].length > 300) continue;
    const cols = columnPeriods(lines[h]);
    if (cols.length < 3) continue;
    const at = cols.findIndex((c) => c.period === want);
    if (at < 0 || cols.filter((c) => c.period === want).length !== 1) continue;
    const scale = /in billions/i.test(lines[h]) ? "USD billions" : /in thousands/i.test(lines[h]) ? "USD thousands"
      : /in millions/i.test(lines[h] + " " + (lines[h - 1] || "")) ? "USD millions" : null;
    for (let r = h + 1; r < Math.min(lines.length, h + 40); r++) {
      const raw = lines[r];
      if (!raw.trim()) continue;
      if (columnPeriods(raw).length >= 3) break;             // the next table
      const firstDigit = raw.search(/[$(]?\s?-?\d/);
      if (firstDigit < 1) continue;
      const head = raw.slice(0, firstDigit).toLowerCase().replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
      if (head !== name) continue;
      const cells = raw.slice(firstDigit).replace(/(\d),(?=\d{3})/g, "$1").match(/\(\s?\d+\.?\d*\s?\)|-?\d+\.?\d*/g) || [];
      if (cells.length !== cols.length) continue;            // one figure per column, or not this table
      const cell = cells[at];
      const value = (/^\(/.test(cell) ? -1 : 1) * Number(cell.replace(/[()\s]/g, ""));
      const percent = /%/.test(raw);
      const perShare = /per share|\beps\b/i.test(name);
      hits.push({
        id: 0,
        metric: req.query,
        found_as: raw.slice(0, firstDigit).trim(),
        section: lines[h].replace(/\s+/g, " ").trim().slice(0, 120),
        period_text: cols[at].text,
        period_exact: want,
        value,
        unit: percent ? "percent" : perShare ? "USD per share" : scale,
        quote: raw.replace(/\s+/g, " ").trim(),
      });
      break;
    }
  }
  // Two tables that disagree settle nothing.
  if (!hits.length) return null;
  if (hits.some((x) => x.value !== hits[0].value)) return null;
  return hits[0];
}

/* ------------------------------------------------------------------ *
 * Growth guides: computed from two printed amounts
 * ------------------------------------------------------------------ */

/**
 * The same period one year earlier: "2024Q3" -> "2023Q3", "2023FY" -> "2022FY".
 * Labels are the company's own, so one year back is the label year minus one.
 */
export function priorYearPeriod(period) {
  const m = String(period || "").match(/^(\d{4})(FY|Q[1-4])$/);
  return m ? String(parseInt(m[1], 10) - 1) + m[2] : null;
}

/**
 * Is this number printed in this quote?
 *
 * Commas are ignored ("14,594" is 14594) and the match must be a whole
 * number, so 14594 is not found inside 145940 or 1.14594.
 */
export function numberInQuote(value, quote) {
  if (typeof value !== "number" || !Number.isFinite(value) || !quote) return false;
  const q = String(quote).replace(/(\d),(?=\d{3}\b)/g, "$1");
  const forms = new Set([String(value), value.toFixed(1), value.toFixed(2)]);
  if (Number.isInteger(value)) forms.add(String(value));
  for (const f of forms) {
    const re = new RegExp("(^|[^\\d.])" + f.replace(".", "\\.") + "(?![\\d])");
    if (re.test(q)) return true;
  }
  return false;
}

/**
 * The basis for the PRIOR-YEAR amount: the guide's own, minus constant currency.
 *
 * Constant-currency growth is this year's figure at last year's exchange rates
 * against LAST YEAR AS REPORTED. There is no "prior year in constant currency"
 * - last year at last year's rates is simply last year. Asked for one, the
 * model rightly finds nothing: on 26 Sep 2026 Walmart's full-year net sales
 * (cc) and adjusted operating income (cc) for FY2025 and FY2026 each came back
 * with this year's amount ($709,163m, $31,096m ...) and no prior year, and
 * four pairs stayed empty. Adjusted stays adjusted; only the currency part goes.
 */
export function priorYearBasis(expectBasis) {
  if (!expectBasis || !expectBasis.wantsCC) return expectBasis;
  const main = String(expectBasis.describe || "")
    .replace(/,?\s*in CONSTANT CURRENCY/gi, "")
    .trim();
  return {
    ...expectBasis,
    wantsCC: false,
    describe: (main || "the figure as reported")
      + ", at that year's own exchange rates - NOT constant currency, which a"
      + " prior-year figure does not have",
  };
}

/** The amount for a period - a level, never a change or a percentage. */
function levelRequest(req, basisFrom, period, cal) {
  return {
    ...req,
    shape: "point",
    guidePeriod: period,
    periodWanted: describePeriod(period, cal),
    expectBasis: basisFrom.expectBasis,
    expect: {
      kind: "level",
      unit: "other",
      describe: "the AMOUNT for this period (a level, e.g. in $ millions) - NOT a change and"
        + " NOT a percentage. Where a table shows this period beside the prior year, take"
        + " this period's column. Write period_text as the whole period that column covers,"
        + " in words, e.g. 'Three months ended September 30, 2023' or 'Year ended December"
        + " 31, 2022' - even when the column heading is abbreviated (such as 'Sep 23'),"
        + " because a bare date or abbreviation cannot be checked and the answer is"
        + " discarded",
    },
  };
}

/**
 * Which answers need their growth built from two amounts.
 *
 * A guide stated as a percentage change, for a period that has ended, whose
 * answer is empty - or whose revenue answer is known to be the wrong line
 * (the release prints an adjusted revenue line, the re-check found no
 * adjusted growth, and the as-reported figure is still in place).
 *
 * Why: a release often prints the AMOUNTS and not the change. Delta's
 * October 2024 release shows adjusted operating revenue of $14,594m against
 * $14,553m and prints "-" in the % column. Asked for a percentage change, the
 * model correctly found none. The change is arithmetic on two printed
 * figures, so the code does the arithmetic.
 */
function growthToBuild(requests, actuals, adjustedFor, release, cal) {
  const out = [];
  requests.forEach((req, i) => {
    const isGrowth = req.shape === "growth_range" || req.shape === "growth_point";
    if (!isGrowth || req.unit !== "percent") return;
    if (!priorYearPeriod(req.guidePeriod)) return;
    if (!guidePeriodClosed(req, release, cal)) return;
    const a = actuals[i];
    const empty = a.value === null;
    const wrongLine = a.revenue_recheck === "kept" && a.value !== null
      && !markers(String(a.found_as || "") + " " + String(a.section || "") + " " + String(a.quote || "")).adjusted;
    if (empty || wrongLine) out.push(i);
  });
  return out;
}

/**
 * Ask for the two amounts, check them, compute the change.
 *
 * Two questions per guide, sent together: this period's amount and the same
 * period a year earlier, on the basis the guide needs (the adjusted line, for
 * revenue that has one) - the prior year without constant currency, see
 * priorYearBasis. Every answer runs through toActual like any other.
 *
 * Both amounts are used only if all of these hold:
 *   - each came back with a number, in the same unit, not a percentage;
 *   - each number is printed in its own quote;
 *   - this period's amount is for the guided period and passes the basis check;
 *   - the prior amount is for the period one year earlier, and either passes
 *     the basis check itself or sits in the same row as this period's amount.
 * The last rule exists because a comparison table often labels the adjusted
 * row plainly ("Operating revenue 14,594 14,553 41") - the row carrying the
 * verified adjusted figure for this period is the adjusted series.
 *
 * Otherwise nothing changes: an empty answer stays empty, a kept figure stays.
 */
async function growthFromLevels(env, requests, actuals, adjustedFor, text, release, cal) {
  const idx = growthToBuild(requests, actuals, adjustedFor, release, cal);
  if (!idx.length) return { asked: 0, computed: 0 };

  const asks = [];
  for (const i of idx) {
    const basisFrom = adjustedFor.get(i) || requests[i];
    asks.push(levelRequest(requests[i], basisFrom, requests[i].guidePeriod, cal));
    asks.push(levelRequest(requests[i], { expectBasis: priorYearBasis(basisFrom.expectBasis) },
      priorYearPeriod(requests[i].guidePeriod), cal));
  }

  let rows;
  try {
    rows = await callModel(env, asks, text);
  } catch (e) {
    console.log("Growth from amounts failed for " + release.accession + ": " + e.message);
    return { asked: idx.length, computed: 0 };
  }
  const byId = new Map();
  for (const row of rows) {
    if (row.id !== undefined && row.id !== null && !byId.has(Number(row.id))) byId.set(Number(row.id), row);
  }

  let computed = 0;
  idx.forEach((i, k) => {
    const curReq = asks[2 * k], priorReq = asks[2 * k + 1];
    const curRow = byId.get(2 * k) || {}, priorRow = byId.get(2 * k + 1) || {};
    const cur = toActual(curReq, curRow, release, cal);
    const prior = toActual(priorReq, priorRow, release, cal);

    const why = [];
    if (cur.value === null || prior.value === null) why.push("an amount is missing");
    else {
      if (!cur.unit || cur.unit === "percent" || String(cur.unit).toLowerCase() !== String(prior.unit || "").toLowerCase())
        why.push("units differ or are not amounts (" + cur.unit + " / " + prior.unit + ")");
      if (!numberInQuote(cur.value, curRow.quote)) why.push("this period's amount is not in its quote");
      if (!numberInQuote(prior.value, priorRow.quote)) why.push("the prior amount is not in its quote");
      if (cur.period !== curReq.guidePeriod || cur.period_assumed) why.push("this period's amount is for " + cur.period);
      if (prior.period !== priorReq.guidePeriod || prior.period_assumed) why.push("the prior amount is for " + prior.period);
      if (cur.basis_mismatch) why.push("this period's amount: " + cur.basis_mismatch);
      if (prior.basis_mismatch && !numberInQuote(cur.value, priorRow.quote)) why.push("the prior amount: " + prior.basis_mismatch);
      if (cur.period_open) why.push("the period had not ended");
      if (!(prior.value > 0)) why.push("the prior amount is not positive");
    }

    const before = actuals[i];
    const growth = why.length ? null : Math.round((cur.value / prior.value - 1) * 10000) / 100;
    console.log("Growth from amounts " + release.accession + " " + requests[i].guidePeriod
      + ": " + JSON.stringify(cur.found_as) + " " + cur.value + " vs " + JSON.stringify(prior.found_as) + " " + prior.value
      + (why.length ? " - not used (" + why.join("; ") + ")" : " = " + growth + "% - USED")
      + (before.value !== null ? ", was " + before.value : ""));

    if (why.length) return;
    actuals[i] = {
      ...cur,
      metric: before.metric,
      metric_as_written: before.metric_as_written,
      basis: before.basis,
      expected_basis: (adjustedFor.get(i) || requests[i]).expectBasis.describe,
      guided_shape: before.guided_shape,
      guided_unit: before.guided_unit,
      guide_period: before.guide_period,
      period_wanted: before.period_wanted,
      expected: before.expected,
      value: growth,
      unit: "percent",
      unit_mismatch: false,
      basis_mismatch: null,
      found_as: String(cur.found_as || "amount") + " - change computed from " + cur.value + " and " + prior.value
        + " " + cur.unit,
      quote: String(curRow.quote) + (String(priorRow.quote) === String(curRow.quote) ? "" : " | " + String(priorRow.quote)),
      growth_computed: { current: cur.value, prior: prior.value, unit: cur.unit, prior_period: prior.period },
      replaced_figure: before.value !== null
        ? { found_as: before.found_as, value: before.value, quote: before.quote }
        : (before.replaced_figure || null),
      revenue_recheck: before.revenue_recheck,
    };
    computed++;
  });

  return { asked: idx.length, computed };
}

/**
 * A GUIDE STATED AS A SHARE OF SALES.
 *
 * Walmart guides capital expenditures at "approximately 3.5% of net sales";
 * P&G "four and a half to five and a half percent of fiscal 2027 net sales";
 * PepsiCo capital spending as a share of revenue. No release prints the ratio,
 * so every one of these went unscored. The release prints both amounts - capex
 * in the cash flow statement, sales on the income statement - so the code asks
 * for the two amounts for the guided period and divides. Used only when both
 * come back as amounts for that period, in the same unit, each printed in its
 * own quote.
 */
const SHARE_OF = /\b(?:%|percent)\s+of\s+(?:(?:fiscal\s+(?:year\s+)?\d{2,4}|the\s+year'?s?|annual|full[-\s]year)\s+)?(net\s+sales|sales|net\s+revenues?|revenues?)\b/i;
async function ratioFromAmounts(env, requests, actuals, text, release, cal) {
  const idx = [];
  requests.forEach((req, i) => {
    if (req.unit !== "percent" || /^growth_/.test(String(req.shape || ""))) return;
    if (!SHARE_OF.test(String(req.guideQuote || ""))) return;
    if (!guidePeriodClosed(req, release, cal)) return;
    if (actuals[i] && actuals[i].value !== null) return;
    idx.push(i);
  });
  if (!idx.length) return { asked: 0, computed: 0 };
  const asks = [];
  for (const i of idx) {
    const req = requests[i];
    const denom = String(req.guideQuote).match(SHARE_OF)[1].replace(/\s+/g, " ");
    asks.push(levelRequest(req, req, req.guidePeriod, cal));
    asks.push(levelRequest({ ...req, query: denom.charAt(0).toUpperCase() + denom.slice(1), metric_as_written: denom },
      { expectBasis: { ...req.expectBasis, wantsAdjusted: false, describe: "as reported (GAAP)" } }, req.guidePeriod, cal));
  }
  let rows;
  try {
    rows = await callModel(env, asks, text);
  } catch (e) {
    console.log("Share of sales failed for " + release.accession + ": " + e.message);
    return { asked: idx.length, computed: 0 };
  }
  const byId = new Map();
  for (const row of rows) if (row.id !== undefined && row.id !== null && !byId.has(Number(row.id))) byId.set(Number(row.id), row);
  let computed = 0;
  idx.forEach((i, k) => {
    const numReq = asks[2 * k], denReq = asks[2 * k + 1];
    const numRow = byId.get(2 * k) || {}, denRow = byId.get(2 * k + 1) || {};
    const num = toActual(numReq, numRow, release, cal);
    const den = toActual(denReq, denRow, release, cal);
    const why = [];
    if (num.value === null || den.value === null) why.push("an amount is missing");
    else {
      if (!num.unit || num.unit === "percent" || String(num.unit).toLowerCase() !== String(den.unit || "").toLowerCase())
        why.push("units differ or are not amounts (" + num.unit + " / " + den.unit + ")");
      if (!numberInQuote(num.value, numRow.quote)) why.push("the amount is not in its quote");
      if (!numberInQuote(den.value, denRow.quote)) why.push("sales are not in their quote");
      if (num.period !== numReq.guidePeriod || num.period_assumed) why.push("the amount is for " + num.period);
      if (den.period !== denReq.guidePeriod || den.period_assumed) why.push("sales are for " + den.period);
      if (!(den.value > 0)) why.push("sales are not positive");
    }
    const share = why.length ? null : Math.round(Math.abs(num.value) / den.value * 10000) / 100;
    console.log("Share of sales " + release.accession + " " + requests[i].guidePeriod + ": "
      + JSON.stringify(num.found_as) + " " + num.value + " / " + JSON.stringify(den.found_as) + " " + den.value
      + (why.length ? " - not used (" + why.join("; ") + ")" : " = " + share + "% - USED"));
    if (why.length) return;
    const before = actuals[i];
    actuals[i] = {
      ...num,
      metric: before.metric, metric_as_written: before.metric_as_written, basis: before.basis,
      guided_shape: before.guided_shape, guided_unit: before.guided_unit, guide_period: before.guide_period,
      period_wanted: before.period_wanted, expected: before.expected,
      value: share, unit: "percent", unit_mismatch: false, basis_mismatch: null,
      computed: true,
      found_as: String(num.found_as || "amount") + " as a share of " + String(den.found_as || "sales")
        + ", computed from " + Math.abs(num.value) + " and " + den.value + " " + num.unit,
      quote: String(numRow.quote) + " | " + String(denRow.quote),
      ratio_computed: { numerator: num.value, denominator: den.value, unit: num.unit },
    };
    computed++;
  });
  return { asked: idx.length, computed };
}

/**
 * One release and a list of metrics in, the reported figures out.
 *
 * Every requested metric comes back whether found or not. A missing row and a
 * row reporting nothing must not look the same: the first is the model
 * ignoring an instruction, the second is a fact about the release.
 *
 * The basis is checked here as well as asked for in the prompt, and the check
 * is the part that matters. An instruction can be ignored; a check cannot. The
 * Walmart pair that survived everything else was found under a label that
 * matched exactly, and only comparing the markers in that label against the
 * markers in the guide catches it.
 */
/* ONE VERSION ONLY. A bare label is read as the adjusted figure, because
   that is what companies guide - but Wells Fargo prints no adjusted
   noninterest expense, so "the ADJUSTED version" was asked for and the model
   rightly returned nothing, for every year: Q4 2025 guided ~$13.5bn,
   reported $13,726m, never scored. Where the release has no adjusted line
   of the measure at all - no line carrying the measure's name together with
   adjusted, non-GAAP, core, underlying or excluding - the figure it prints
   IS the one guided, and is asked for as reported. Only requests this
   changes are asked anew; every other question is exactly as it was. */
export function onlyOneVersion(req, text) {
  if (!req || !req.expectBasis || !req.expectBasis.wantsAdjusted) return false;
  const label = String(req.metric_as_written || "");
  if (/adjusted|non-?gaap|\bcore\b|underlying|excluding|\bex\b|comparable|organic/i.test(label)) return false;
  const name = label.toLowerCase().replace(/\([^)]*\)/g, " ").replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
  /* Operating income was on this list until Amazon (29 Oct 2026): it guides
     "Operating income is expected to be between $20.0 billion and $24.0
     billion" and prints no adjusted operating income anywhere, so thirteen
     quarters were asked for "the ADJUSTED version" and left unscored. The
     test below - no adjusted line of the measure in the release - decides it
     like any other measure. EPS, EBITDA, margins and free cash flow stay off:
     their adjusted versions are often printed under other names. */
  if (name.split(" ").length < 2 || /\b(eps|earnings per share|ebitda|ebit|margin|free cash flow|fcf)\b/.test(name)) return false;
  /* "Excluding F/X" is constant currency, not an adjustment: Amazon's
     "Operating income -- Y/Y growth (decline), excluding F/X". */
  const t = String(text || "").toLowerCase().replace(/\s+/g, " ")
    .replace(/excluding (?:the (?:impact|effect)s? of )?(?:changes in )?(?:f\/x|fx|foreign (?:exchange|currency)(?: rates?)?|currency)/g, "at reported currency");
  if (!t.includes(name)) return false;
  const near = new RegExp("(adjusted|non-?gaap|\\bcore\\b|underlying|excluding)[^.]{0,60}" + name.replace(/ /g, "\\s+")
    + "|" + name.replace(/ /g, "\\s+") + "[^.]{0,40}(adjusted|non-?gaap|excluding)");
  return !near.test(t);
}

export async function actualsFrom(env, cik, release, requests, cal) {
  let filing = await readFiling(env, cik, release.accession);
  requests = requests.map((req) => onlyOneVersion(req, filing.text)
    ? { ...req, expectBasis: { ...req.expectBasis, wantsAdjusted: false, exempt: true,
        describe: "the figure as reported (the release prints no adjusted version)" + (req.expectBasis.wantsCC ? ", in CONSTANT CURRENCY" : "") } }
    : req);
  /* A guide read from a filing BESIDE its release (JPMorgan's outlook slide)
     is answered from the filing beside this one as well: the measures on the
     slide are reported on the slide. Put first, so the release's long tables
     are what the character budget cuts. Only for those guides - every other
     company's question is exactly as it was. */
  if (requests.some((r) => r.beside)) {
    const extra = await textBesideRelease(env, cik, release, MAX_CHARS / 2);
    if (extra) filing = { ...filing, text: (extra + "\n\n" + filing.text).slice(0, MAX_CHARS), besideRead: true };
  }
  const rows = await callModel(env, requests, filing.text);

  /**
   * EACH ANSWER IS MATCHED TO ITS REQUEST BY ID, NOT BY NAME.
   *
   * Matching by name alone handed one answer to two questions. Delta's release
   * is asked for "Earnings Per Share" twice - the quarter and the full year -
   * and the model returns two rows, both named "Earnings Per Share". The map
   * kept the first and gave it to both requests. When the full-year row came
   * first it was empty, because the year had not ended, and the quarter lost a
   * figure printed plainly on page one: "Earnings per share of $0.64". When it
   * came first carrying a value, the quarter was handed the year: Delta's
   * fourth-quarter EPS guide of $1.60 to $1.90 was scored against $5.82, the
   * full-year figure, and flagged as a 205% beat.
   *
   * Two different models failed this identically, which is what gave it away.
   * The fault was never in the reading.
   *
   * So every request carries an id and the model copies it back. The name is a
   * fallback only when it is unambiguous - when exactly one request and one
   * answer share it. Position is the last resort, as before.
   */
  const byId = new Map();
  const byName = new Map();
  const nameCount = new Map();
  for (const row of rows) {
    if (row.id !== undefined && row.id !== null && !byId.has(Number(row.id))) {
      byId.set(Number(row.id), row);
    }
    const k = String(row.metric || row.metric_as_written || "").trim().toLowerCase();
    if (!k) continue;
    nameCount.set(k, (nameCount.get(k) || 0) + 1);
    if (!byName.has(k)) byName.set(k, row);
  }
  const askedCount = new Map();
  for (const req of requests) {
    const k = req.query.toLowerCase();
    askedCount.set(k, (askedCount.get(k) || 0) + 1);
  }

  const actuals = requests.map((req, i) => {
    const k = req.query.toLowerCase();
    const nameIsUnique = nameCount.get(k) === 1 && askedCount.get(k) === 1;
    const row = byId.get(i) || (nameIsUnique ? byName.get(k) : null) || rows[i] || {};
    return toActual(req, row, release, cal);
  });

  // Revenue only, and only where the release prints an adjusted revenue line.
  const recheck = await recheckRevenue(env, requests, actuals, filing.text, release, cal);

  // Any other adjusted guide answered with the as-reported line: ask for the
  // adjusted one explicitly (margins, EPS, operating expenses...).
  const adjusted = await recheckAdjusted(env, requests, actuals, recheck.adjustedFor, filing.text, release, cal);
  const gaap = await recheckGaap(env, requests, actuals, filing.text, release, cal);

  // Anything still empty for a period that has ended: one more, shorter ask.
  const second = await secondLook(env, requests, actuals, filing.text, release, cal);

  // Still empty, and the release has a table with a column per period: the
  // figure is read from the guide's own row. No model call.
  let fromTable = 0;
  requests.forEach((req, i) => {
    const a = actuals[i];
    if (!a || a.value !== null || a.period_open) return;
    if (!req.guidePeriod || !guidePeriodClosed(req, release, cal)) return;
    const row = fromPeriodTable(filing.text, req);
    if (!row || !row.unit) return;
    const cand = toActual(req, row, release, cal);
    // The column heading IS the period, in the company's own labels.
    const placed = { ...cand, period: row.period_exact, period_assumed: false, period_open: false,
      period_how: "the column headed " + row.period_text + " in the release's own table" };
    /* Same row label as the guide, in the table the guide is read from: the
       basis is the same by construction, whatever word is or is not on it. */
    const labelSaysBasis = /adjusted|non-?gaap|\bgaap\b|\bcore\b/i.test(String(req.metric_as_written || ""));
    if (placed.basis_mismatch && !labelSaysBasis) placed.basis_mismatch = null;
    if (placed.value === null || placed.basis_mismatch || placed.unit_mismatch) return;
    console.log("Table " + release.accession + " " + req.guidePeriod + " " + req.metric_as_written + ": "
      + JSON.stringify(row.quote.slice(0, 80)) + " column " + row.period_text + " = " + placed.value + " - USED");
    actuals[i] = { ...placed, from_table: true };
    fromTable++;
  });

  // Still empty: look past the character budget, in the whole filing.
  const deep = await deepLook(env, requests, actuals, filing.full || filing.text, filing.text, release, cal);

  // Any growth guide still without a usable answer: build it from two amounts.
  const growth = await growthFromLevels(env, requests, actuals, recheck.adjustedFor, filing.text, release, cal);
  // A guide stated as a share of sales: the two amounts, divided.
  const ratio = await ratioFromAmounts(env, requests, actuals, filing.text, release, cal);

  // Where the release itself measures a figure against guidance, keep the
  // sentence: it confirms the pairing (score.js).
  for (const a of actuals) {
    if (a && a.value !== null && !a.stated_vs_guide) {
      a.stated_vs_guide = statedAgainstGuide(filing.text, a.metric_as_written);
    }
  }


  return {
    release: {
      accession: release.accession,
      filed: release.filed,
      items: release.items,
      pickedBy: filing.pickedBy,
      files: filing.files,
      textChars: filing.chars,
    },
    requested: requests.length,
    model: providerOf(env) === "gemini" ? (env.GEMINI_MODEL || GEMINI_MODEL) : MODEL,
    found: actuals.filter((a) => a.value !== null).length,
    unitMismatches: actuals.filter((a) => a.unit_mismatch).length,
    basisMismatches: actuals.filter((a) => a.basis_mismatch).length,
    revenueRechecked: recheck.asked,
    revenueReplaced: recheck.replaced,
    adjustedRechecked: adjusted.asked,
    adjustedReplaced: adjusted.replaced,
    gaapAsked: gaap.asked,
    gaapReplaced: gaap.replaced,
    secondLookAsked: second.asked,
    secondLookFound: second.found,
    deepLookAsked: deep.asked,
    deepLookFound: deep.found,
    growthAsked: growth.asked,
    growthComputed: growth.computed,
    ratioComputed: ratio.computed,
    actuals,
  };
}
