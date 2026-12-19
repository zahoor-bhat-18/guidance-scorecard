/**
 * The preview: sent before a company reports.
 *
 * Zahoor's product, as agreed on 15 Oct 2026, is three emails a quarter for
 * each company followed: this one before the report, Release Watch minutes
 * after the 8-K, Filing Watch when the 10-Q lands. This one says, for the
 * quarter about to be reported:
 *
 *   - when the report is expected (estimated from the date the company
 *     reported the same quarter a year earlier, and said to be an estimate);
 *   - the guide in force for that quarter and for the year;
 *   - how results have landed against the company's own guide, measure by
 *     measure: how often above, within, below, and by how much from the
 *     guide's midpoint;
 *   - that record applied to today's guide - arithmetic on the company's own
 *     history, shown with its working, and only where there are at least four
 *     scored periods. It is labelled as arithmetic, never as a forecast.
 *
 * Everything here is read from the stored record (records.js). Nothing new is
 * fetched and no model is asked.
 */

import { metricKey, emailSide, displayLabel } from "./metrics.js";
import { formatFigure, formatValue, periodLabel, displayName } from "./format.js";

const MIN_FOR_ARITHMETIC = 4;
const HISTORY_SHOWN = 8;

/* The kinds of measure a reader looks for first, in this order. */
const KEY_ORDER = [
  /\beps\b|earnings per (\w+ )?share/i,
  /revenue|sales|net yield|comparable|organic|net interest income|\bnii\b/i,
  /operating (income|profit|margin)|ebitda|\bebit\b|net income|gross margin|segment margin/i,
  /free cash flow|\bfcf\b|cash flow/i,
];
function rank(label) {
  for (let i = 0; i < KEY_ORDER.length; i++) if (KEY_ORDER[i].test(label)) return i;
  return 9;
}

function unitKind(u) {
  const x = String(u || "").toLowerCase();
  if (/percent|%|basis points|bps|points/.test(x)) return "rate";
  if (/per share/.test(x)) return "per-share";
  if (/usd|\$|dollar/.test(x)) return "money";
  return "other";
}

/* One identity for a guide and the record's rows of the same measure: the
   measure's name, its kind of unit, and its GAAP or adjusted side. */
function keyOf(label, unit, basis, quote) {
  const side = emailSide({ metric_as_written: label, basis, quote });
  return metricKey({ metric_as_written: label, unit }) + "|" + unitKind(unit) + "|" + side;
}

const isQuarter = (p) => /Q[1-4]$/.test(String(p || ""));
const yearOf = (p) => Number(String(p || "").slice(0, 4));
const plusYear = (p) => (yearOf(p) + 1) + String(p).slice(4);

function addDays(iso, n) {
  const d = new Date(String(iso) + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function longDate(iso) {
  const d = new Date(String(iso) + "T00:00:00Z");
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/* The guide's middle: the midpoint of a range, a single figure, or the floor
   or ceiling the company named. */
function midOf(g) {
  if (!g) return null;
  if (typeof g.low === "number" && typeof g.high === "number") return (g.low + g.high) / 2;
  if (typeof g.value === "number") return g.value;
  if (typeof g.low === "number") return g.low;
  if (typeof g.high === "number") return g.high;
  return null;
}

/* How far a result landed from its guide's middle: per cent of the middle for
   amounts, points for rates. Null when the middle is too close to zero for a
   percentage to mean anything. */
function gapOf(actual, mid, unit) {
  if (typeof actual !== "number" || typeof mid !== "number") return null;
  if (unitKind(unit) === "rate") return actual - mid;
  if (Math.abs(mid) < 1e-9 || Math.abs(mid) < Math.abs(actual) * 0.05) return null;
  return (actual - mid) / Math.abs(mid) * 100;
}

function median(xs) {
  const s = xs.slice().sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const r1 = (x) => Math.round(x * 10) / 10;
function gapWords(g, unit) {
  if (g === null) return "";
  const v = r1(g);
  const sign = v > 0 ? "+" : v < 0 ? "−" : "";
  return sign + Math.abs(v) + (unitKind(unit) === "rate" ? "pp" : "%");
}
function applied(mid, gap, unit) {
  return unitKind(unit) === "rate" ? mid + gap : mid * (1 + gap / 100);
}
/* A figure computed from a guide is written to the guide's own precision, and
   never more precisely than a cent or a tenth. */
function computedFigure(x, unit, like) {
  const d = String(like).includes(".") ? Math.min(2, String(like).split(".")[1].length) : 0;
  const places = unitKind(unit) === "per-share" ? 2 : Math.max(d, 1);
  // Arithmetic on a guide is not precise to the million: three figures are enough ("$13.5bn", not "$13.538bn", AMD 3 Nov 2026).
  if (unitKind(unit) !== "per-share" && Math.abs(x) >= 1000) { const step = 10 ** (Math.floor(Math.log10(Math.abs(x))) - 2); return formatValue(Math.round(x / step) * step, unit); }
  return formatValue(Number(x.toFixed(places)), unit);
}

/**
 * The next report: which period, and roughly when.
 *
 * The release four back is the same quarter a year earlier. What it reported
 * (its answered pairs) names the period, one year on; its date, one year on,
 * is the estimate. Where the record is too short, nothing is estimated.
 */
export function nextReport(record) {
  const rel = (record.releasesRead || []).slice().sort((a, b) => String(b.filed).localeCompare(String(a.filed)));
  if (rel.length < 4) return null;
  const sameLastYear = rel[3];
  /* Only a period that was over by then can have been reported by that
     release. GE's October 2025 release carries its 2028 targets; read as
     "reported", they made the next report "2029" and the preview said GE
     gives no guidance (20 Oct 2026). */
  const relYear = Number(String(sameLastYear.filed).slice(0, 4));
  const answered = (record.pairs || []).filter((p) => p.answeredBy === sameLastYear.accession && p.guide_period)
    .map((p) => p.guide_period).filter((p) => Number(String(p).slice(0, 4)) <= relYear + 1);   // +1: a fiscal year labelled ahead of the calendar (ConAgra's FY2026 ends May 2026)
  let period = null;
  const quarters = answered.filter(isQuarter).sort();
  const years = answered.filter((p) => /FY$/.test(p)).sort();
  if (quarters.length) period = plusYear(quarters[quarters.length - 1]);
  else if (years.length) period = plusYear(years[years.length - 1]);
  let interim = false;
  if (!period) {
    // No pair answered by that release: the earliest quarter now guided.
    const guided = (record.currentGuidance || []).map((g) => g.period).filter(isQuarter).sort();
    period = guided[0] || null;
  }
  if (!period) {
    /* A company that guides only the year (P&G, Elevance, Intuitive) has
       nothing scored at its interim reports, so the release a year earlier
       answered nothing. Its next report is a quarter inside the year now
       guided; the preview is about that year's guide. */
    const years = (record.currentGuidance || []).map((g) => g.period).filter((p) => /FY$/.test(String(p))).sort();
    period = years[0] || null;
    interim = Boolean(period);
  }
  const expected = addDays(sameLastYear.filed, 364);
  return { period, interim, expected, lastYear: sameLastYear.filed, latestFiled: rel[0].filed, latestAccession: rel[0].accession };
}

/**
 * The preview's content, or null when there is nothing worth sending: no
 * report estimated, or no guide in force for the period about to be reported
 * or its year.
 */
export function previewOf(record) {
  const next = nextReport(record);
  if (!next || !next.period) return null;
  const fy = yearOf(next.period) + "FY";
  const wanted = new Set([next.period, fy]);

  const guides = (record.currentGuidance || []).filter((g) => wanted.has(g.period)
    && [g.low, g.high, g.value].some((x) => typeof x === "number"));
  if (!guides.length) return null;

  // The record, by identity.
  const history = new Map();
  for (const p of record.pairs || []) {
    if (!p.comparable || !p.score || typeof p.actual !== "number") continue;
    const k = keyOf(p.metric_as_written, p.unit, p.basis, p.guide_quote) + "|" + (isQuarter(p.guide_period) ? "q" : "y");
    if (!history.has(k)) history.set(k, []);
    const actual = typeof p.score.actualAsGuided === "number" ? p.score.actualAsGuided : p.actual;
    // A single-figure guide has no range to be within: the result is above,
    // below, or on the figure (at the precision the company guided).
    let position = p.score.position;
    if (!position && p.guide && typeof p.guide.value === "number") {
      position = actual > p.guide.value ? "above" : actual < p.guide.value ? "below" : "at";
    }
    history.get(k).push({ period: p.guide_period, guide: p.guide, actual, position,
      flagged: Boolean(p.score.flags && p.score.flags.length), unit: p.unit });
  }

  const rows = [];
  const seen = new Set();
  for (const g of guides) {
    const label = displayLabel([String(g.metric_as_written || g.metric || "")]);
    const k = keyOf(g.metric_as_written, g.unit, g.basis, g.quote);
    if (seen.has(k + g.period)) continue;
    seen.add(k + g.period);
    const past = (history.get(k + "|" + (isQuarter(g.period) ? "q" : "y")) || [])
      .filter((h) => h.period < g.period && !h.flagged)
      .sort((a, b) => String(b.period).localeCompare(String(a.period)))
      .slice(0, HISTORY_SHOWN);
    const gaps = past.map((h) => gapOf(h.actual, midOf(h.guide), g.unit)).filter((x) => x !== null);
    const count = { above: 0, within: 0, below: 0, at: 0 };
    for (const h of past) if (count[h.position] !== undefined) count[h.position]++;
    const mid = midOf(g);
    const med = median(gaps);
    const arithmetic = gaps.length >= MIN_FOR_ARITHMETIC && typeof mid === "number"
      && !(g.bound === "floor" || g.bound === "ceiling")
      ? {
          n: gaps.length,
          median: med,
          low: Math.min(...gaps),
          high: Math.max(...gaps),
          atMedian: computedFigure(applied(mid, med, g.unit), g.unit, mid),
          atLow: computedFigure(applied(mid, Math.min(...gaps), g.unit), g.unit, mid),
          atHigh: computedFigure(applied(mid, Math.max(...gaps), g.unit), g.unit, mid),
          midText: computedFigure(mid, g.unit, mid),
        }
      : null;
    rows.push({
      // A footnote marker is not part of the name: "Adjusted (3) diluted EPS" (Pfizer, 3 Nov 2026).
      measure: String(label).replace(/\s*\(\d{1,2}\)(?=\s|$)/g, "").replace(/\s{2,}/g, " ").trim(),
      period: periodLabel(g.period),
      quarter: isQuarter(g.period),
      guide: formatFigure(g, g.unit) + (g.from_words ? "*" : ""),
      words: g.from_words || null,
      unit: g.unit,
      rank: rank(label),
      past,
      count,
      gaps,
      arithmetic,
    });
  }
  rows.sort((a, b) => (b.quarter - a.quarter) || (a.rank - b.rank));
  return { next, rows: rows.slice(0, 8) };
}

/* ITS HABIT (1 Nov 2026): the preview's one-word answer, from the measure
   with the longest scored record (key measures first). Fixed rules:
     Guides low         above its own guide in three quarters of the periods or more
     Over-promises      below it in half or more
     Guides a little low / high  three in four results on one side of the
                        midpoint, by a median of 1% (0.5pp for a percentage)
     Guides accurately  within or on the figure in 60% or more
     Mixed record       anything else
   Three scored periods at least; fewer say nothing. */
function habitOf(rows) {
  // Costs, capital spending and tax are not promises about results: a capex guide missed is not over-promising.
  const cands = rows.filter((r) => r.past && r.past.length >= 3 && !/capex|capital|investment in property|expense|\bcosts?\b|\btax|share count|shares|dividend|repurchase/i.test(r.measure))
    .sort((a, b) => (a.rank - b.rank) || (b.past.length - a.past.length));
  const r = cands[0];
  if (!r) return null;
  const one = (x) => habitLine(x);
  const second = cands.find((x) => x !== r && x.measure.toLowerCase() !== r.measure.toLowerCase());
  const first = one(r), also = second ? one(second) : null;
  return { word: first.word, line: first.line + (also ? " " + also.line : "") };
}

function habitLine(r) {
  const n = r.past.length, c = r.count;
  // Inside the range but on one side of its midpoint, time after time, is a habit too: AMD's revenue came in
  // within its guide in 5 of 8 quarters, every one of them above the midpoint (+1.5% to +7.3%), and the
  // preview called that "Guides accurately" (3 Nov 2026).
  const g = r.gaps || [], cut = r.unit === "percent" ? 0.5 : 1, gm = g.length ? median(g) : 0;
  const leans = g.length >= 3 ? (g.filter((x) => x > 0).length / g.length >= 0.75 && gm >= cut ? "up" : g.filter((x) => x < 0).length / g.length >= 0.75 && gm <= -cut ? "down" : "") : "";
  let word = c.above / n >= 0.75 ? "Guides low" : c.below / n >= 0.5 ? "Over-promises" : leans === "up" ? "Guides a little low" : leans === "down" ? "Guides a little high" : (c.within + c.at) / n >= 0.6 ? "Guides accurately" : "Mixed record";
  const unit = r.quarter ? "quarters" : "years";
  const side = word === "Guides low" ? "above" : word === "Over-promises" ? "below" : word === "Guides accurately" ? "within" : null;
  const k = side === "within" ? c.within + c.at : side ? c[side] : null;
  const med = r.gaps.length ? median(r.gaps) : null;
  const unitW = r.quarter ? "quarters" : "years";
  if (leans && !side) {
    const kk = g.filter((x) => (leans === "up" ? x > 0 : x < 0)).length;
    return { word, line: r.measure + ": " + (leans === "up" ? "above" : "below") + " the midpoint of its own guide in " + kk + " of the last " + g.length + " " + unitW + ", by a median of " + gapWords(med, r.unit) + (c[leans === "up" ? "above" : "below"] ? "; " + (leans === "up" ? "above" : "below") + " the range in " + c[leans === "up" ? "above" : "below"] : "; within the range every time") + "." };
  }
  const line = side
    ? r.measure + ": " + side + " its own guide in " + k + " of the last " + n + " " + unit + (med != null ? ", by a median of " + gapWords(med, r.unit) + " against the midpoint" : "") + "."
    : r.measure + ": " + [c.above && "above in " + c.above, (c.within + c.at) && "within in " + (c.within + c.at), c.below && "below in " + c.below].filter(Boolean).join(", ") + " of the last " + n + " " + unit + ".";
  return { word, line };
}

function recordLine(r) {
  const n = r.past.length;
  if (!n) return "No scored history for this measure yet.";
  const parts = [];
  if (r.count.above) parts.push("above in " + r.count.above);
  if (r.count.within) parts.push("within in " + r.count.within);
  if (r.count.at) parts.push("on the figure in " + r.count.at);
  if (r.count.below) parts.push("below in " + r.count.below);
  const unit = r.quarter ? (n === 1 ? "quarter" : "quarters") : (n === 1 ? "year" : "years");
  let line = (n === 1 ? "Of the one " + unit + " scored: " : "Of the last " + n + " " + unit + " scored: ") + parts.join(", ") + ".";
  if (r.gaps.length) {
    line += " Median " + gapWords(median(r.gaps), r.unit) + " against the guide's midpoint"
      + (r.gaps.length > 1 ? " (from " + gapWords(Math.min(...r.gaps), r.unit) + " to " + gapWords(Math.max(...r.gaps), r.unit) + ")" : "") + ".";
  }
  return line;
}

function arithmeticLine(r) {
  const a = r.arithmetic;
  if (!a) return "";
  return "Applied to this guide (midpoint " + a.midText + "): " + a.atMedian + " at the median; "
    + a.atLow + " to " + a.atHigh + " across the last " + a.n + ".";
}

/* HTML-escape. */
function esc(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Filing Watch's colours and fonts: one look across the three products (28 Oct 2026).
const INK = "#16191D", GREEN = "#0F4C5C", SOFT = "#6B7280", LINE = "#E4E6E9", PAGE = "#EEEDE9";
const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";
const SERIF = "Georgia,'Iowan Old Style','Times New Roman',serif";

/**
 * The email itself: { subject, text, html }, or null.
 */
export function renderPreview(record, opts = {}) {
  const pv = previewOf(record);
  if (!pv || !pv.rows.length) return null;
  // One measure guided twice for the same period, once in dollars and once as
  // a percentage (Amazon: net sales $197bn to $202bn, and 9% to 12%): the
  // percentage is the growth, and says so.
  const same = new Map();
  for (const r of pv.rows) { const k = r.measure.toLowerCase() + "|" + r.period; same.set(k, (same.get(k) || 0) + 1); }
  pv.rows = pv.rows.map((r) => (same.get(r.measure.toLowerCase() + "|" + r.period) > 1 && /%\s*$/.test(String(r.guide)) && !/growth|margin|rate|change|ratio|%/i.test(r.measure) ? { ...r, measure: r.measure + " growth" } : r));
  const company = displayName(record.company || record.ticker);
  const short = company.replace(/,?\s+(Inc|Corp|Corporation|Co|Company|Ltd|plc|Holdings?|Group)\.?$/i, "").replace(/,\s*$/, "");
  /* The report date: the stored earnings-calendar date when there is one
     (opts.reportDate, from scripts/dates.mjs), said as such; otherwise last
     year's date, said to be an estimate. */
  const dated = Boolean(opts.reportDate);
  const when = longDate(dated ? opts.reportDate : pv.next.expected);
  const slot = opts.reportTime === "pre-market" ? ", before the market opens" : opts.reportTime === "post-market" ? ", after the market closes" : "";
  // A company that guides only the year: its quarter is named as results, and the guide as the full-year guide.
  const period = pv.next.interim ? "results" : periodLabel(pv.next.period);
  const guideWord = pv.next.interim ? "the full-year guide" : "the guide";
  const subject = dated
    ? (opts.altDate
      ? short + " reports " + period + " on " + when.replace(/,? \d{4}$/, "") + " or " + longDate(opts.altDate).replace(/,? \d{4}$/, "") + ": " + guideWord + " and its record"
      : short + " reports " + period + (opts.tomorrow ? " tomorrow" : " on " + when.replace(/,? \d{4}$/, "")) + ": " + guideWord + " and its record")
    : short + " reports " + period + " around " + when.replace(/,? \d{4}$/, "") + ": " + guideWord + " and its record";
  const dateLine = dated
    ? (opts.dateByCompany ? "Date as announced by the company."
      : opts.altDate ? "The earnings calendars disagree (" + longDate(opts.reportDate) + " or " + longDate(opts.altDate) + ") and the company's own page could not be read, so this comes before the earlier one."
      : "Date from the earnings calendars; the company has not confirmed it on a page we can read, and can still move it.")
    : "Estimated: it reported the same quarter last year on " + longDate(pv.next.lastYear) + ".";
  const lead = dated
    ? (opts.altDate ? short + " reports " + period + " on " + when + " or " + longDate(opts.altDate) + ". " + dateLine : short + " reports " + period + " on " + when + slot + ". " + dateLine)
    : short + " is expected to report " + period + " on or around " + when + ". " + dateLine;
  const leadAll = lead + (pv.next.interim ? " It guides the full year only, so below is the full-year guide in force and how its results have landed against it." : "");
  const anyWords = pv.rows.some((r) => r.words);
  const anyArith = pv.rows.some((r) => r.arithmetic);

  const t = [];
  t.push(company + " (" + record.ticker + ") · preview");
  t.push("");
  t.push(leadAll);
  t.push("");
  const habit = habitOf(pv.rows);
  if (habit) { t.push("ITS HABIT: " + habit.word.toUpperCase()); t.push(habit.line); t.push(""); }
  t.push("THE GUIDE IN FORCE");
  for (const r of pv.rows) t.push("- " + r.measure + ", " + r.period + ": " + r.guide);
  t.push("");
  /* A measure with nothing scored yet is named once, in one line, not given
     a heading each (Starbucks, 29 Oct 2026: seven headings, each "No scored
     history"). Where nothing at all is scored, the line says why. */
  const scored = pv.rows.filter((r) => r.past && r.past.length), unscored = pv.rows.filter((r) => !(r.past && r.past.length));
  const unscoredLine = unscored.length
    ? (scored.length ? "Not scored yet: " : "None of these guides has a result to set it against yet. Not scored yet: ")
      + Array.from(new Set(unscored.map((r) => r.measure + (r.quarter ? " (quarter)" : " (year)")))).join("; ") + "."
    : "";
  t.push("HOW RESULTS HAVE LANDED AGAINST THE GUIDE");
  for (const r of scored) {
    t.push(r.measure + " (" + (r.quarter ? "quarters" : "full years") + ")");
    t.push("   " + recordLine(r));
    if (r.arithmetic) t.push("   " + arithmeticLine(r));
  }
  if (unscoredLine) t.push(unscoredLine);
  t.push("");
  if (anyArith) t.push("\"Applied to this guide\" is arithmetic on the company's own record: today's guide moved by the gaps it has had before. It is not a forecast.");
  if (anyWords) t.push("* Given in words, read by a fixed rule (low single digits 1-3%, mid 4-6%, high 7-9%; figures written out as words taken as written).");
  t.push("Results marked as possibly misread are left out of the record above." + (dated ? "" : " Dates are estimates until the company announces them."));
  t.push("Minutes after the release, Release Watch says whether the results came in above, within or below this guide.");
  t.push("");
  t.push("Thanks,");
  t.push("Zahoor · Flows for Finance · hello@flowsforfinance.com");
  if (opts.unsubscribeUrl) { t.push(""); t.push("Unsubscribe: " + opts.unsubscribeUrl); }

  const h = [];
  const label = (x) => '<div style="font-size:12px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:' + SOFT + ';">' + esc(x) + "</div>";
  h.push('<div style="margin:0;padding:22px 0;background:' + PAGE + ';">');
  h.push('<div style="max-width:616px;margin:0 auto;background:#ffffff;font-family:' + SANS + ";color:" + INK + ';font-size:15px;line-height:1.45;">');
  // Header and "the read", as Filing Watch prints them.
  h.push('<div style="background:#0A3742;padding:20px 30px 18px;">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>'
    + '<td style="font:700 27px/1.1 ' + SANS + ';color:#FFFFFF;letter-spacing:-.015em">' + esc(record.ticker) + '</td>'
    + '<td align="right" style="font:400 11px/1.5 ' + SANS + ';color:#8FC0CC;letter-spacing:.04em;text-transform:uppercase">Preview</td></tr>'
    + '<tr><td colspan="2" style="font:400 13px/1.5 ' + SANS + ';color:#B9D6DD;padding-top:4px">' + esc(company) + '</td></tr></table></div>');
  h.push('<div style="background:' + GREEN + ';padding:24px 30px 26px;">'
    + '<div style="font:600 10px/1.4 ' + SANS + ';letter-spacing:.16em;text-transform:uppercase;color:#8FC0CC;padding-bottom:11px">The next report</div>'
    + '<div style="font:400 20px/1.4 ' + SERIF + ';color:#F2F7F8">' + esc("Reports " + period + (dated ? (opts.tomorrow ? " tomorrow, " : " on ") + when + slot : " around " + when)) + "</div>"
    + '<div style="font:400 13px/1.55 ' + SANS + ';margin-top:10px;color:#B9D6DD">' + esc((dated ? dateLine : "Estimated from last year: it reported the same quarter on " + longDate(pv.next.lastYear) + ".") + (pv.next.interim ? " It guides the full year only: below is the full-year guide in force and how its results have landed against it." : "")) + "</div>"
    + "</div>");

  if (habit) {
    const tone = habit.word === "Guides low" || habit.word === "Guides a little low" ? "#1F6E43" : habit.word === "Guides a little high" ? "#8C1D18" : habit.word === "Over-promises" ? "#8C1D18" : habit.word === "Guides accurately" ? "#1D4E89" : "#9A6A0B";
    h.push('<div style="padding:22px 30px 18px;border-bottom:1px solid #EEF0F2;">' + label("Its habit")
      + '<div style="font:700 22px/1.3 ' + SANS + ';color:' + tone + ';margin-top:8px;">' + esc(habit.word) + "</div>"
      + '<div style="font-size:14px;line-height:1.55;color:' + INK + ';margin-top:6px;">' + esc(habit.line) + "</div></div>");
  }
  h.push('<div style="padding:22px 30px 6px;">' + label("The guide in force"));
  h.push('<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;margin-top:8px;font-size:14px;">');
  for (const r of pv.rows) {
    h.push('<tr><td style="padding:8px 8px 8px 0;border-bottom:1px solid ' + LINE + ';">' + esc(r.measure)
      + '<div style="font-size:12px;color:' + SOFT + ';">' + esc(r.period) + "</div></td>"
      + '<td align="right" style="padding:8px 0;border-bottom:1px solid ' + LINE + ';white-space:nowrap;"><b>' + esc(r.guide) + "</b></td></tr>");
  }
  h.push("</table></div>");

  h.push('<div style="padding:16px 30px 6px;">' + label("How results have landed against the guide"));
  for (const r of scored) {
    h.push('<div style="margin-top:14px;font-size:14px;"><b>' + esc(r.measure) + '</b> <span style="color:' + SOFT + ';font-size:12px;">' + esc(r.quarter ? "quarters" : "full years") + "</span>");
    h.push('<div style="color:' + INK + ';font-size:13px;margin-top:3px;">' + esc(recordLine(r)) + "</div>");
    if (r.arithmetic) h.push('<div style="color:' + GREEN + ';font-size:13px;margin-top:3px;">' + esc(arithmeticLine(r)) + "</div>");
    if (r.past.length) {
      h.push('<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;margin-top:6px;font-size:12px;color:' + SOFT + ';font-variant-numeric:tabular-nums;">');
      for (const p of r.past.slice(0, 4)) {
        const gap = gapOf(p.actual, midOf(p.guide), r.unit);
        h.push('<tr><td style="padding:3px 8px 3px 0;border-bottom:1px solid ' + LINE + ';">' + esc(periodLabel(p.period)) + "</td>"
          + '<td style="padding:3px 8px;border-bottom:1px solid ' + LINE + ';">guided ' + esc(formatFigure(p.guide, r.unit)) + "</td>"
          + '<td align="right" style="padding:3px 0;border-bottom:1px solid ' + LINE + ';">reported ' + esc(formatValue(p.actual, r.unit)) + (gap === null ? "" : " (" + esc(gapWords(gap, r.unit)) + ")") + "</td></tr>");
      }
      h.push("</table>");
    }
    h.push("</div>");
  }
  if (unscoredLine) h.push('<div style="margin-top:14px;font-size:13px;color:' + SOFT + ';">' + esc(unscoredLine) + "</div>");
  h.push("</div>");

  const notes = [];
  if (anyArith) notes.push("“Applied to this guide” is arithmetic on the company’s own record: today’s guide moved by the gaps it has had before. It is not a forecast.");
  if (anyWords) notes.push("* Given in words, read by a fixed rule (low single digits 1-3%, mid 4-6%, high 7-9%; figures written out as words taken as written).");
  notes.push("Results marked as possibly misread are left out." + (dated ? "" : " Dates are estimates until the company announces them."));
  notes.push("Minutes after the release, Release Watch says whether the results came in above, within or below this guide.");
  h.push('<div style="padding:12px 30px 0;font-size:12px;color:' + SOFT + ';">' + notes.map(esc).join("<br>") + "</div>");
  h.push('<div style="padding:16px 30px 20px;font-size:12px;line-height:1.5;color:' + SOFT + ";border-top:1px solid " + LINE + ';margin-top:14px;">'
    + "Thanks,<br>Zahoor · Flows for Finance · hello@flowsforfinance.com<br><br>"
    + "Every figure is read from the company's own filings on EDGAR."
    + (opts.unsubscribeUrl ? '<br><br><a href="' + esc(opts.unsubscribeUrl) + '" style="color:' + SOFT + ';">Unsubscribe</a>' : "")
    + (opts.postalAddress ? " · " + esc(opts.postalAddress) : "")
    + "</div></div></div>");

  return { subject, text: t.join("\n"), html: h.join("\n"), next: pv.next };
}


/**
 * The day before a company with no numeric guidance reports: said once, in
 * a short email, so the reader knows why there is no preview (the product
 * structure, 17 Oct 2026). Release Watch and Filing Watch follow as usual.
 */
export function renderNoGuidePreview(record, opts = {}) {
  const company = displayName(record.company || record.ticker);
  const short = company.replace(/,?\s+(Inc|Corp|Corporation|Co|Company|Ltd|plc|Holdings?|Group)\.?$/i, "").replace(/,\s*$/, "");
  const when = opts.reportDate ? longDate(opts.reportDate) : "";
  const slot = opts.reportTime === "pre-market" ? ", before the market opens" : opts.reportTime === "post-market" ? ", after the market closes" : "";
  const n = (record.releasesRead || []).length;
  const subject = short + " reports " + (opts.tomorrow ? "tomorrow" : "on " + when.replace(/,? \d{4}$/, "")) + ": no guidance in figures to set it against";
  const body = [
    short + " reports " + (when ? "on " + when + slot : "next") + ".",
    "It gives no numeric guidance in its filings - we read its last " + n + " earnings releases - so there is no guide to set the results against.",
    "Minutes after the release, Release Watch sends what changed. Filing Watch follows when the 10-Q reaches the SEC.",
  ];
  const t = [company + " (" + record.ticker + ") · preview", "", ...body, "", "Thanks,", "Zahoor · Flows for Finance · hello@flowsforfinance.com"];
  if (opts.unsubscribeUrl) { t.push(""); t.push("Unsubscribe: " + opts.unsubscribeUrl); }
  const h = '<div style="margin:0;padding:20px 0;background:' + PAGE + ';"><div style="max-width:616px;margin:0 auto;background:#ffffff;font-family:' + SANS + ";color:" + INK + ';font-size:15px;line-height:1.5;padding:22px;">'
    + '<div style="font-size:13px;color:' + SOFT + ';">' + esc(company + " (" + record.ticker + ") · preview") + "</div>"
    + body.map((x) => "<p>" + esc(x) + "</p>").join("")
    + '<div style="font-size:12px;color:' + SOFT + ';border-top:1px solid ' + LINE + ';padding-top:12px;margin-top:14px;">Thanks,<br>Zahoor · Flows for Finance · hello@flowsforfinance.com'
    + (opts.unsubscribeUrl ? '<br><br><a href="' + esc(opts.unsubscribeUrl) + '" style="color:' + SOFT + ';">Unsubscribe</a>' : "")
    + (opts.postalAddress ? " · " + esc(opts.postalAddress) : "") + "</div></div></div>";
  return { subject, text: t.join("\n"), html: h };
}
