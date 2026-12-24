/**
 * Wrong verdicts found on 24 Dec 2026, each as the filing printed it, with the
 * look-alikes that must NOT change beside them. Run: npm test (no network, no model).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { scorePair, scoreAll } from "../src/score.js";
import { forEmail } from "../src/records.js";

const pair = (o) => ({ comparable: true, guide_period: "2025FY", ...o, guide: { low: null, high: null, value: null, ...o.guide } });

test("a volume guided in millions and reported in thousands is compared in millions", () => {
  const p = (low, high, actual, quote) => scorePair(pair({ metric_as_written: "production", unit: "other", shape: "range", guide: { low, high }, actual,
    guide_quote: `production is expected to be ${low} to ${high} million barrels of oil equivalent per day.`, quote }));
  const within = p(2.29, 2.32, 2302, "Total reported ConocoPhillips production 2,302 2,399");
  assert.equal(within.score.position, "within");
  assert.equal(within.actual, 2.302);
  assert.equal(p(2.34, 2.38, 2389, "Total reported ConocoPhillips production 2,389 1,902").score.position, "above");
  const short = scorePair(pair({ metric_as_written: "production", unit: "other", guide: { low: 1.88, high: 1.92 }, actual: 1902,
    guide_quote: "First-quarter 2024 production is expected to be 1.88 to 1.92 MMBOED.", quote: "underlying production 1,902 1,859" }));
  assert.equal(short.score.position, "within");
});

test("a volume in the same scale, or with no word for its scale, is left alone", () => {
  const a = scorePair(pair({ metric_as_written: "units", unit: "other", guide: { low: 2, high: 3 }, actual: 2.5, guide_quote: "2 to 3 million units", quote: "2.5" }));
  assert.equal(a.actual, 2.5);
  const b = scorePair(pair({ metric_as_written: "stores", unit: "other", guide: { low: 2, high: 3 }, actual: 2100, guide_quote: "open 2 to 3 stores", quote: "2,100 stores" }));
  assert.equal(b.actual, 2100);
});

test("an outflow or a loss has one sign, whichever way each side printed it", () => {
  const loss = scorePair(pair({ metric_as_written: "corporate segment: adjusted corporate segment net loss", unit: "USD billions", guide: { low: 0.8, high: 0.9 }, actual: -0.829, quote: "Adjusted corporate segment net loss (829)" }));
  assert.equal(loss.score.position, "within");
  assert.equal(loss.score.flags.length, 0);
  const interest = scorePair(pair({ metric_as_written: "Interest Expense", unit: "USD millions", guide: { value: -1100 }, actual: 1185, quote: "Interest expense 1,185" }));
  assert.equal(interest.actual, -1185);
  assert.equal(interest.score.delta, -85);
  const corporate = scorePair(pair({ metric_as_written: "Corporate expense", unit: "USD millions", guide: { value: 250 }, actual: -244.6, quote: "$ (244.6)" }));
  assert.equal(corporate.score.delta, -5.4);
});

test("a profit that became a loss, and the reverse, keep their signs", () => {
  const eps = scorePair(pair({ metric_as_written: "GAAP diluted EPS", unit: "USD per share", guide: { low: 2.23, high: 2.43 }, actual: -2.89, quote: "Diluted (loss) earnings per share ($2.89)" }));
  assert.equal(eps.score.position, "below");
  assert.equal(eps.actual, -2.89);
  const either = scorePair(pair({ metric_as_written: "net income (loss)", unit: "USD millions", guide: { low: 90, high: 110 }, actual: -100, quote: "(100)" }));
  assert.equal(either.score.position, "below");
  const lossGuided = scorePair(pair({ metric_as_written: "adjusted net loss", unit: "USD millions", guide: { value: -35 }, actual: 40, quote: "40" }));
  assert.equal(lossGuided.actual, 40);
  const other = scorePair(pair({ metric_as_written: "Other (income) expense, net", unit: "USD millions", guide: { value: 100 }, actual: -90, quote: "(90)" }));
  assert.equal(other.actual, -90);
});

test("a target for several years together is not scored against one year", () => {
  const p = scorePair(pair({ metric_as_written: "free cash flow", unit: "USD billions", shape: "at_least", guide: { value: 5 }, actual: 1.794, score: { position: "below", flags: [] },
    guide_quote: "cumulative operating cash flow and free cash flow projections of over $6 billion and over $5 billion" }));
  assert.equal(p.comparable, false);
  assert.equal(p.score, undefined);
  const one = scorePair(pair({ metric_as_written: "Core Operating ROE", unit: "percent", shape: "at_least", guide: { value: 10 }, actual: 11.1,
    guide_quote: "10%+ Core Operating ROE for full year 2025 along with the three-year financial targets we provided" }));
  assert.equal(one.score.position, "within");
});

test("an adjusted guide is not scored as the GAAP one", () => {
  const p = scorePair(pair({ metric_as_written: "GAAP diluted EPS", unit: "USD per share", shape: "at_least", guide: { value: 6.8 }, actual: 6.31,
    guide_quote: "plans to reaffirm the Company's 2024 full year adjusted diluted earnings per share (EPS) guidance of greater than $6.80." }));
  assert.equal(p.comparable, false);
  const both = scorePair(pair({ metric_as_written: "GAAP diluted EPS", unit: "USD per share", guide: { low: 1.85, high: 2.05 }, actual: 1.9,
    guide_quote: "GAAP diluted EPS of $1.85 to $2.05 and non-GAAP adjusted diluted EPS of $1.55 to $1.80" }));
  assert.equal(both.score.position, "within");
  const non = scorePair(pair({ metric_as_written: "Non-GAAP EPS", unit: "USD per share", guide: { low: 1, high: 2 }, actual: 1.5, guide_quote: "adjusted EPS of $1 to $2" }));
  assert.equal(non.score.position, "within");
});

test("a row labelled only 'Total' is not matched to a total of something else", () => {
  const p = scorePair(pair({ metric: "capex", metric_as_written: "Total", unit: "USD billions", guide: { value: 3.4 }, actual: 21.593, guide_quote: "Total (a) $ 3.4 $ 4.1", quote: "Total revenues $ 5,397 $ 4,781 $ 21,593" }));
  assert.equal(p.comparable, false);
  const right = scorePair(pair({ metric: "capex", metric_as_written: "Total", unit: "USD billions", guide: { value: 3.4 }, actual: 3.3, guide_quote: "Total (a) $ 3.4", quote: "Total capital expenditures $ 3,300" }));
  assert.equal(right.score.delta, -0.1);
  // annual.js looks the figure up by its measure, and quotes the guide's line.
  const tagged = scorePair(pair({ metric: "capex", metric_as_written: "Total", unit: "USD billions", guide: { value: 3.4 }, actual: 3.284, guide_quote: "Total (a) $ 3.4 $ 4.1", quote: "Total (a) $ 3.4 $ 4.1" }));
  assert.equal(tagged.score.delta, -0.1);
});

test("a misread guide is not shown to a reader as one the company failed to answer", () => {
  const pairs = scoreAll([pair({ metric_as_written: "free cash flow", unit: "USD billions", shape: "at_least", guide: { value: 5 }, actual: 1.794, guide_quote: "cumulative free cash flow of over $5 billion" })]).pairs;
  assert.equal(forEmail({ ticker: "X", pairs }).unanswered.length, 0);
});

test("scoring twice gives the same answer", () => {
  const once = scorePair(pair({ metric_as_written: "production", unit: "other", guide: { low: 2.29, high: 2.32 }, actual: 2302, guide_quote: "2.29 to 2.32 million barrels", quote: "2,302" }));
  assert.deepEqual(scorePair(once), once);
});

/* 24 Dec 2026: every stored result (82 companies) checked against its filing. */
const pr = (o) => scorePair({ comparable: true, basis: "gaap", shape: "range", ...o });

test("a guide that leaves something out is not scored against a figure that has it in", () => {
  const pfe = { metric: "revenue", metric_as_written: "operational revenue growth", unit: "percent", guide: { low: 9, high: 11, value: null },
    guide_quote: "excluding revenues from Comirnaty (3) and Paxlovid, Pfizer continues to expect full-year 2024 operational revenue growth of 9% to 11% compared to 2023 revenues",
    actual: 7, actual_found_as: "Oper.", quote: "TOTAL REVENUES $ 17,763 $ 14,570 22% 21% $ 63,627 $ 59,553 7% 7%" };
  assert.equal(pr(pfe).comparable, false);
  assert.equal(pr({ ...pfe, actual: 12, quote: "Excluding contributions from Comirnaty and Paxlovid, revenues grew 12% operationally" }).score.position, "above");
  const enph = { metric: "other", metric_as_written: "GAAP gross margin", unit: "percent", guide: { low: 41, high: 44, value: null }, actual: 47.5, actual_found_as: "Gross margin (GAAP)", quote: "Gross margin (GAAP) 46.8 % 45.2 % 47.5 %" };
  assert.equal(pr({ ...enph, guide_quote: "GAAP gross margin to be within a range of 41.0% to 44.0%, before net IRA benefit" }).comparable, false);
  assert.equal(pr({ ...enph, guide: { low: 47, high: 50, value: null }, guide_quote: "gross margin to be within a range of 47.0% to 50.0% with net IRA benefit and 39.0% to 42.0% excluding net IRA benefit" }).score.position, "within");
  // The exclusion belongs to cash flow, not to the capital expenditure in the same sentence; a currency is not a business.
  assert.equal(pr({ metric: "capex", metric_as_written: "capital expenditures", unit: "USD billions", shape: "point", guide: { low: null, high: null, value: 2.2 }, actual: 2.064, quote: "Purchases of PP&E 2,064",
    guide_quote: "This consists of cash flow from operations excluding the IRS tax litigation deposit (non-GAAP) of approximately $11.4 billion, less capital expenditures of approximately $2.2 billion" }).comparable, true);
});

test("growth guided from a named base is scored only on that base", () => {
  const mkc = { metric: "operating_income", metric_as_written: "Operating income", unit: "percent", guide: { low: 11, high: 13, value: null }, guide_quote: "Operating income in 2023 is expected to grow by 11% to 13% from $864 million in 2022.", actual: 11.64, quote: "Adjusted operating income $ 311.3 $ 277.9 $ 1,024.2 $ 917.4" };
  assert.equal(pr(mkc).comparable, false);
  assert.equal(pr({ ...mkc, actual: 11.5, quote: "Operating income 963.0 863.6" }).score.position, "within");
});

test("plain revenues are not scored on 'Adjusted revenues'; a line that starts 'Adjusted' is an adjusted line", () => {
  const unh = { metric: "revenue", metric_as_written: "Revenues", unit: "USD billions", guide: { low: 445.5, high: 448, value: null }, guide_quote: "updating its 2025 outlook, including revenues of $445.5 billion to $448.0 billion", actual: 448.086, actual_found_as: "Adjusted revenues", quote: "Adjusted revenues (b) $448,086" };
  assert.equal(pr(unh).comparable, false);
  assert.equal(pr({ ...unh, guide_quote: "adjusted revenues of $445.5 billion to $448.0 billion", basis: "non_gaap" }).score.position, "above");
  assert.equal(pr({ ...unh, actual: 447.567, actual_found_as: "Revenues", quote: "Total revenues 447,567" }).score.position, "within");
  // Delta guides growth on its adjusted revenue without saying so in the row: left as it is.
  assert.equal(pr({ metric: "revenue", metric_as_written: "Total Revenue YoY", unit: "percent", guide: { low: 5, high: 7, value: null }, guide_quote: "Total Revenue YoY Up 5% - 7%", actual: 9.4, actual_found_as: "Total Revenue, adjusted", quote: "Total Revenue, adjusted 9.4%" }).score.position, "above");
  assert.equal(pr({ metric: "operating_income", metric_as_written: "Operating Income", unit: "USD millions", shape: "point", guide: { low: null, high: null, value: 3906 }, guide_quote: "Operating Income $ 3,906", actual: 3932.856, actual_found_as: "Operating Profit", quote: "Adjusted* ... Operating Profit $ 3,932,856" }).comparable, false);
});

test("a 'miss' the company calls a beat is two different companies' figures", () => {
  const hon = { metric: "eps", metric_as_written: "Adjusted earnings per share", basis: "non_gaap", unit: "USD per share", guide: { low: 10.6, high: 10.7, value: null }, guide_period: "2025FY", guide_quote: "Adjusted earnings per share is now expected to be in the range of $10.60 to $10.70", actual: 9.78, actual_found_as: "Adjusted Earnings Per Share", quote: "Adjusted Earnings Per Share $9.78 $8.73 12%",
    answer: { stated_vs_guide: "We concluded 2025 with strong results that exceeded the high end of our guidance for adjusted sales and adjusted EPS." } };
  assert.equal(pr(hon).comparable, false);
  assert.equal(pr({ ...hon, answer: { stated_vs_guide: "exceeding the high end of our guidance for fourth quarter sales and adjusted earnings per share" } }).score.position, "below", "about the quarter, not the year");
  assert.equal(pr({ ...hon, answer: {} }).score.position, "below");
});

test("a year guided before a split is not scored on what is left", () => {
  const b = { comparable: true, basis: "gaap", shape: "range", metric: "revenue", metric_as_written: "Sales", unit: "USD billions" };
  const y24 = { ...b, guide_period: "2024FY", guide: { low: 38.2, high: 38.4, value: null }, actual: 38.498, quote: "Sales $38,498 $36,662 5%", answeredBy: "a" };
  const y25 = { ...b, guide_period: "2025FY", guide: { low: 40.7, high: 40.9, value: null }, actual: 37.442, quote: "Sales $37,442 $34,717 8%", answeredBy: "b" };
  const cash = { ...b, metric: "other", metric_as_written: "Operating cash flow", guide_period: "2025FY", guide: { low: 6.4, high: 6.8, value: null }, actual: 6.075, quote: "Cash Flow from Operations $6,075 $5,112", answeredBy: "b" };
  const growth = { ...b, metric_as_written: "Organic growth", unit: "percent", guide_period: "2025FY", guide: { low: 6, high: 8, value: null }, actual: 7, quote: "Organic Growth 7%", answeredBy: "b" };
  const out = scoreAll([y24, y25, cash, growth]).pairs;
  assert.deepEqual(out.map((p) => p.comparable), [true, false, false, true]);
  const kept = scoreAll([y24, { ...y25, quote: "Sales $37,442 $38,498 (3%)" }, cash]).pairs;
  assert.deepEqual(kept.map((p) => p.comparable), [true, true, true], "the same company, a real miss");
});
