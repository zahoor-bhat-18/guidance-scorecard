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
