/**
 * The historical engine.
 *
 * Builds the eight-quarter record for each company in the universe and writes
 * it to a file per company. The workflow uploads those to KV; nothing here
 * talks to Cloudflare, so it can be run and read locally without credentials
 * beyond the two it needs to read filings and call the model.
 *
 * WHY THIS RUNS IN ACTIONS AND NOT IN THE WORKER
 *
 * Eleven releases per company, each needing its guidance extracted, plus a
 * second call per consecutive pair to find the actuals. Twenty-odd model calls
 * and forty-odd EDGAR fetches for one company. A Cloudflare Worker has ten
 * milliseconds of CPU and a subrequest cap; it cannot do this and should not
 * try. The Worker keeps the live path - one release, three calls - which fits
 * comfortably.
 *
 * This is the same split that works on the other product: the Worker watches,
 * Actions does the heavy reading.
 *
 * WHAT IT COSTS, AND WHY THAT IS ACCEPTABLE
 *
 * The full backfill is a one-off. After it, each company gains one release a
 * quarter, and the incremental run reads one release rather than eleven.
 *
 * EVERY MODULE IN src/ IS SHARED WITH THE WORKER, UNCHANGED. Not copied. If
 * the backfill and the live path disagreed about how a period is labelled or
 * which exhibit to read, the stored record and the new email would be built on
 * different rules and the mismatch would be invisible.
 */

import { metricKey as sharedMetricKey, basisSide, markGaapTwins } from "../src/metrics.js";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolveCik, companyCalendar, factsFor } from "../src/xbrl.js";
import { annualRecord } from "../src/annual.js";
import { earningsReleases, guidanceFrom, updateCandidates, guidanceUpdatesBetween, applyUpdates, completedDeals } from "../src/guidance.js";
import { requestsFrom, actualsFrom, sameSide } from "../src/actuals.js";
import { samePeriod } from "../src/period.js";
import { scoreAll, refuseRecastYears } from "../src/score.js";
import { pairUp, refuseAcrossSplit, markOpenAtAnswer, guidesToCarry, oneGuidePerFigure } from "../src/pairing.js";
import { periodLabel } from "../src/format.js";
import { revisionsBetween } from "../src/revisions.js";
import { startAnswers } from "./answers.mjs";

/* How many releases to read.
   Eight scoreable quarters needs more than eight releases, because a guide for
   a period is issued in the release BEFORE it - so the oldest guide scored
   comes from a release older than the oldest quarter scored.

   It was eleven, and that quietly made one whole class of company impossible.
   A company that guides only the full year gets ONE matched pair a year, when
   the year closes. Three matched pairs therefore needs three completed fiscal
   years, which is thirteen or fourteen releases. At eleven, Macy's produced
   two pairs per metric and failed a rule it had never been given the chance to
   pass. Fourteen is the smallest number at which an annual-only guider can
   qualify at all. */
const RELEASES = 14;

/* SEC asks for no more than ten requests a second and means it. A pause
   between companies costs nothing on a job that runs once. */
const PAUSE_MS = 1500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* A company that fails is tried once more, after this pause. Long enough for
   a busy SEC or a model hiccup to pass; short enough not to matter on a run
   that takes minutes anyway. */
const RETRY_PAUSE_MS = Number(process.env.RETRY_PAUSE_MS) || 2 * 60 * 1000;

/**
 * Is this failure an answer about the company, or a failure of ours?
 *
 *   "permanent" - the company itself is the reason: it files fewer than two
 *                 earnings releases with the SEC, or no such company exists.
 *                 Asking again gives the same answer, and it is true to tell
 *                 the subscriber there is nothing to score.
 *   "temporary" - everything else: SEC busy, the model down, a network error,
 *                 a bug. Nothing about the company is known from it, so the
 *                 subscriber is told nothing and the owner is told everything.
 *
 * Unknown failures count as temporary on purpose. Wrongly silent costs a
 * subscriber a wait; wrongly telling them "nothing to score" is a false
 * statement about a company. notify.mjs reads this from out/summary.json -
 * this is the only place the rule lives.
 */
const PERMANENT_FAILURES = [
  /Fewer than two earnings releases found/i,
  /has no company registered under/i,
];
function failureKind(message) {
  return PERMANENT_FAILURES.some((re) => re.test(String(message || ""))) ? "permanent" : "temporary";
}

/**
 * The env object the src modules expect.
 *
 * They take it as a parameter rather than reading a global, which is exactly
 * what makes them runnable in both places. In the Worker it is the bindings;
 * here it is process.env.
 */
const env = {
  SEC_USER_AGENT: process.env.SEC_USER_AGENT,
  DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
};

/**
 * One measure, however the company labelled it that year.
 *
 * The key coverage is counted on, and it has been wrong twice.
 *
 * Broadcom bakes the period into its labels - "First quarter Adjusted EBITDA
 * guidance", "Fourth quarter Adjusted EBITDA guidance" - so one measure with
 * nine matched pairs was counted as five metrics with one or two each, and a
 * company with a strong record looked like one with none.
 *
 * Walmart writes "Net sales (cc)" in some years and "Consolidated net sales
 * (cc)" in others. United writes 'Adjusted diluted earnings per share' and
 * then 'Adjusted diluted earnings per share ("EPS")'. Macy's renamed one line
 * "Core Adjusted EBITDA...". Every one of those split a count.
 *
 * So everything that is scaffolding comes off: the period, the words that mark
 * a forecast, parenthetical asides, footnote markers, and the prefixes that
 * only say "the whole company".
 */
// One definition, shared with the email and the send path (src/metrics.js):
// this copy had drifted, and UnitedHealth's EPS guide - worded three ways over
// three years - counted as three measures here and one in the email.
function metricKey(guide) {
  return sharedMetricKey(guide);
}

/* pairUp lives in src/pairing.js and is imported. This file carried its own
   copy, matching a guide to an actual by name alone, and every pairing fix
   made in the shared file stopped at the boundary. One definition. */

/**
 * Coverage, measured rather than assumed.
 *
 * The rules were set before any of this was built and they are applied here
 * rather than at display time, so a record that does not qualify is a fact
 * about the company recorded once, not a decision remade on every page load:
 *
 *   a metric needs three matched pairs to earn a block
 *   a company needs two qualifying metrics to be published
 *
 * A company that fails is still stored, with its numbers, because "how many
 * companies actually clear this bar" is the open question the universe
 * depends on and throwing away the failures would destroy the answer.
 */
function coverageOf(scoredPairs) {
  const byMetric = {};

  for (const p of scoredPairs) {
    if (!p.comparable) continue;

    // Grouped on the NORMALISED metric, not the label as written.
    //
    // Macy's renamed one line between years - "Adjusted EBITDA as a percent of
    // total revenue" became "Core Adjusted EBITDA as a percent of total
    // revenue" - and the coverage count read 1 and 1 instead of 2. Its
    // earnings-per-share label drifted the same way. A company that keeps
    // clarifying its own wording was being punished for it, and the number the
    // publication rule depends on was wrong.
    const key = metricKey(p);
    if (!byMetric[key]) {
      byMetric[key] = { labels: new Set(), periods: [] };
    }
    byMetric[key].labels.add(p.metric_as_written);
    // One period counts once. United answered 2023Q4 from two different
    // releases and the coverage list read "2023Q4, 2023Q4", inflating a count
    // the publication rule depends on.
    if (!byMetric[key].periods.includes(p.guide_period)) {
      byMetric[key].periods.push(p.guide_period);
    }
  }

  // The name shown is the cleanest of the variants, not whichever arrived
  // first. Broadcom's group was headed "Second quarter fiscal year 2026
  // Adjusted EBITDA guidance" - a label carrying a period that has nothing to
  // do with the five other quarters in the same group. Honeywell's carried
  // footnote markers: "Organic 1 Growth", "Adjusted earnings per share 2,3".
  const metrics = Object.values(byMetric).map((m) => {
    const cleaned = Array.from(m.labels)
      .map((l) => String(l)
        .replace(/([a-zA-Z)])\s+\d{1,2}(?:\s*,\s*\d{1,2})*(?=\s|$)/g, "$1")
        // Broadcom's group was still headed "First quarter Adjusted EBITDA
        // guidance" - a label naming one quarter for a group spanning six.
        .replace(/\b(first|second|third|fourth)\s+quarter\b/gi, " ")
        .replace(/\bof\s+fiscal\s+year\s*\d{2,4}\b/gi, " ")
        .replace(/\bfiscal\s+year\s*\d{2,4}\b/gi, " ")
        .replace(/\b(guidance|outlook)\b/gi, " ")
        .replace(/\s+/g, " ").trim())
      .filter((l) => l.length >= 3)
      .sort((a, b) => a.length - b.length);
    const label = cleaned[0];
    return {
    metric: label,
    alsoCalled: cleaned.filter((l) => l !== label),
    matchedPairs: m.periods.length,
    periods: m.periods,
    qualifies: m.periods.length >= 3,
  };
  }).sort((a, b) => b.matchedPairs - a.matchedPairs);

  const qualifying = metrics.filter((m) => m.qualifies);

  /* PUBLISHABLE: the company guides with numbers, and at least three guided
     figures were matched to what it then reported - across any measures.

     The old rule wanted two measures with three matched periods EACH. A
     company that guides only its full year - PepsiCo, Constellation Brands,
     most of consumer staples - produces one result per measure per year, so
     it could never get there inside the releases we read. Both were told
     "not enough guidance to score" while guiding in numbers every quarter.
     What makes a record worth sending is that there is something to compare,
     not how many times one measure repeats. */
  const matched = metrics.reduce((n, m) => n + m.matchedPairs, 0);
  const publishable = matched >= 3;

  return {
    metrics,
    qualifyingMetrics: qualifying.length,
    matchedFigures: matched,
    publishable,
    reason: publishable
      ? null
      : "Fewer than three guided figures could be matched to a reported result, so there is not enough here to publish.",
  };
}

/** One company, end to end. */
const SITE = process.env.SITE_URL || "https://flowsforfinance.com";

/* --rebuild discards the stored record and scores everything again. The
   default merges, so an ordinary run can only ADD. */
/* Arguments, split on spaces and commas whatever way they arrive. A workflow
   input box hands "DAL --rebuild" over as ONE argument, which read as a ticker
   called "DAL --REBUILD" and a rebuild flag that was never seen. */
const ARGS = process.argv.slice(2).join(" ").split(/[\s,]+/).filter(Boolean)
  // A phone turns "--" into a long dash. Read "—rebuild" as "--rebuild".
  .map((a) => a.replace(/^[\u2012\u2013\u2014\u2015]+(?=[a-z])/i, "--"));

const REBUILD = ARGS.includes("--rebuild");

/* --fresh asks the model again instead of reusing saved answers. See
   scripts/answers.mjs. The workflow downloads the saved answers to
   ANSWERS_IN before the run and uploads ANSWERS_OUT after it. */
const FRESH = ARGS.includes("--fresh");
const ANSWERS_IN = "answers/answers.json";
const ANSWERS_OUT = "out/answers/answers.json";

/**
 * The record as it stands, over the public API.
 *
 * Actions has no KV binding and the upload happens in a later step, so the
 * live record is read the same way a reader reads it. A miss is not an error:
 * a company being built for the first time has nothing to merge with.
 */
/*
 * THE STORED RECORD, READ FROM KV ITSELF. It holds the history older than
 * the fourteen releases a rebuild reads, carried over on every rebuild. It
 * was read through the public site; one failed request on 22 Oct 2026 made
 * a rebuild of UnitedHealth carry nothing, and two 2023 revisions were lost
 * without a word. Now: KV first, then the site, each tried three times. A
 * company with no stored record is new (null). If neither can be read, the
 * build of that company stops rather than write a shorter record.
 */
async function storedRecord(ticker) {
  const tries = async (fn) => { let last; for (let i = 0; i < 3; i++) { try { return await fn(); } catch (e) { last = e; await new Promise((r) => setTimeout(r, 1500 * (i + 1))); } } throw last; };
  const acct = env.CLOUDFLARE_ACCOUNT_ID, token = env.CLOUDFLARE_API_TOKEN, ns = env.KV_NAMESPACE_ID;
  if (acct && token && ns) {
    try {
      return await tries(async () => {
        const r = await fetch("https://api.cloudflare.com/client/v4/accounts/" + acct + "/storage/kv/namespaces/" + ns + "/values/" + encodeURIComponent("record:" + ticker), { headers: { Authorization: "Bearer " + token } });
        if (r.status === 404) return null;
        if (!r.ok) throw new Error("KV " + r.status);
        const json = await r.json();
        return json && Array.isArray(json.pairs) ? json : null;
      });
    } catch (e) { console.log("  " + ticker + ": stored record could not be read from KV (" + e.message + "); trying the site"); }
  }
  try {
    return await tries(async () => {
      const r = await fetch(SITE + "/api/record?ticker=" + encodeURIComponent(ticker) + "&full=1", { headers: { "User-Agent": env.SEC_USER_AGENT || "guidance-scorecard" } });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error("site " + r.status);
      const json = await r.json();
      return json && Array.isArray(json.pairs) ? json : null;
    });
  } catch (e) {
    throw new Error("the stored record could not be read (" + e.message + "); not rebuilt, so its older history is not lost");
  }
}

async function buildOne(ticker) {
  const { cik, name } = await resolveCik(env, ticker);
  const startingCalendar = await companyCalendar(env, cik);
  const releases = await earningsReleases(env, cik, RELEASES);

  if (releases.length < 2) throw new Error("Fewer than two earnings releases found.");

  // Guidance is extracted ONCE per release and used twice - for the pairing
  // against the next release's actuals, and for the revision path. Reading the
  // same document twice would double the bill for nothing.
  const guidanceByRelease = [];
  let calendar = startingCalendar;

  for (const release of releases) {
    const g = await guidanceFrom(env, cik, release, calendar);
    // The first release to settle the fiscal convention settles it for all of
    // them. Both sides of every pair must label periods the same way.
    if (g.calendar) calendar = g.calendar;
    guidanceByRelease.push(g);
    await sleep(300);
  }

  /**
   * Guidance updated BETWEEN releases, and the guides in force as a result.
   *
   * Gap i lies between releases[i + 1] (older) and releases[i]. Every 8-K in
   * it that could carry guidance is filtered for free and read only if it
   * talks about guidance with figures; what it guides replaces the older
   * release's figure for the same measure and period. See applyUpdates.
   * effectiveByGap[i] is what releases[i]'s results are scored against.
   */
  let updateFilings = [];
  try {
    updateFilings = await updateCandidates(env, cik);
  } catch (e) {
    console.error("  " + ticker + ": other 8-Ks could not be listed, mid-quarter updates not checked - " + e.message);
  }
  const keptAccessions = releases.map((r) => r.accession);
  const effectiveByGap = [];
  const appliedByGap = [];
  const updatesRead = [];
  for (let i = 0; i < releases.length - 1; i++) {
    const prior = guidanceByRelease[i + 1];
    let updates = [];
    if (updateFilings.length) {
      const found = await guidanceUpdatesBetween(env, cik, prior.release.filed, releases[i].filed, calendar, {
        exclude: keptAccessions,
        candidates: updateFilings,
      });
      updates = found.updates;
      for (const line of found.log) {
        if (!/not read further/.test(line)) console.log("  " + ticker + " update " + line);
      }
    }
    const { effective, applied, skipped } = applyUpdates(prior.guides, updates);
    effectiveByGap[i] = effective;
    appliedByGap[i] = applied;
    for (const k of skipped) {
      console.log("  " + ticker + " update " + k.filed + ": NOT applied to " + k.key + " - " + k.why
        + (k.quote ? " (" + JSON.stringify(String(k.quote).slice(0, 120)) + ")" : ""));
    }
    for (const up of updates) {
      const used = applied.filter((a) => a.filed === up.release.filed).length;
      updatesRead.push({ accession: up.release.accession, filed: up.release.filed, guides: up.guides.length, applied: used });
      console.log("  " + ticker + " update " + up.release.filed + ": " + up.guides.length + " guides read, "
        + used + " replaced an earlier guide");
    }
  }

  /**
   * The FIRST guide for each period, and the whole path of guides to it.
   *
   * A company can land inside its final full-year guide two very different
   * ways: by holding that guide all year, or by cutting twice to reach it.
   * Walmart opened fiscal 2026 guiding net sales growth of 3% to 4% and closed
   * it guiding 4.8% to 5.1%. Reporting only the final range against the result
   * says "within" and hides the fact that the range moved to meet the result.
   *
   * score.js has computed this since it was written - originalDelta, keyed on
   * metric and period - and nothing ever passed it the map. Wired up here.
   *
   * Oldest release first, so the first guide seen for a period is the earliest
   * one on record. Releases arrive newest first, hence the reverse loop.
   */
  const originals = {};
  const guidePaths = {};

  for (let i = guidanceByRelease.length - 1; i >= 0; i--) {
    const g = guidanceByRelease[i];
    for (const guide of g.guides || []) {
      if (!guide.period) continue;
      const hasNumber = typeof guide.low === "number"
        || typeof guide.high === "number" || typeof guide.value === "number";
      if (!hasNumber) continue;

      const key = (guide.metric_as_written || "") + "|" + guide.period;
      const figure = {
        low: guide.low ?? null,
        high: guide.high ?? null,
        value: guide.value ?? null,
        // Kept so a path never runs from a growth rate into dollars, or from
        // $bn into $m unconverted - Carnival's 2026 net income read
        // "12 -> 3.07 -> 3,080". The email converts or drops by unit.
        unit: guide.unit || null,
      };

      if (!(key in originals)) originals[key] = figure;

      // One entry per DISTINCT figure. A guide reaffirmed unchanged across
      // four releases is one point on the path, not four.
      const path = guidePaths[key] || (guidePaths[key] = []);
      const last = path[path.length - 1];
      const same = last && last.low === figure.low
        && last.high === figure.high && last.value === figure.value;
      if (!same) path.push({ ...figure, filed: g.release.filed });
    }

    // Then any mid-quarter updates filed after this release and before the
    // next one, in date order - "$0.70 to $1.00 -> $0.30 to $0.50".
    for (const a of (i > 0 ? appliedByGap[i - 1] : []) || []) {
      const path = guidePaths[a.key] || (guidePaths[a.key] = []);
      const last = path[path.length - 1];
      const same = last && last.low === a.figure.low
        && last.high === a.figure.high && last.value === a.figure.value;
      if (!same) path.push({ ...a.figure, filed: a.filed });
    }
  }

  /* The company's tagged facts, fetched once and used twice: the share splits
     below, which every per-share pair is checked against, and the annual
     measures further down. Without them no split can be seen, so the run
     says so rather than scoring across one silently. */
  let tagged = null;
  try {
    tagged = await factsFor(env, cik, calendar);
  } catch (e) {
    console.error("  " + ticker + ": tagged facts unavailable, share splits cannot be checked - " + e.message);
  }
  const shareChanges = (tagged && tagged.shareChanges) || [];
  for (const c of shareChanges) {
    console.log("  " + ticker + ": share count changed x" + c.ratio + " between " + c.from + " and " + c.to);
  }

  // Completed acquisitions and disposals (8-K item 2.01): a pair with one
  // between its guide and its result is cautioned (see markAcrossDeals).
  let deals = [];
  try {
    deals = await completedDeals(env, cik);
  } catch (e) {
    console.error("  " + ticker + ": completed deals cannot be checked - " + e.message);
  }
  for (const d of deals) console.log("  " + ticker + ": completed deal filed " + d.filed + " (" + d.accession + ")");

  // Newest first, so releases[i + 1] is the one before releases[i].
  const allPairs = [];
  const allRevisions = [];

  for (let i = 0; i < releases.length - 1; i++) {
    const current = releases[i];
    const priorGuidance = guidanceByRelease[i + 1];
    const currentGuidance = guidanceByRelease[i];

    // Asked about everything as extracted, effects included, so the questions
    // are identical to earlier runs and the saved answers are reused. Only
    // priorGuidance.guides - effects removed - is paired and revised below.
    const requests = requestsFrom(priorGuidance.asExtracted || priorGuidance.guides, calendar);

    let actuals = [];
    if (requests.length) {
      const result = await actualsFrom(env, cik, current, requests, calendar);
      actuals = result.actuals;
    }

    // The guides in force when the period ended: the older release's, with
    // any mid-quarter update applied. Same labels, so same questions above.
    const inForce = effectiveByGap[i] || priorGuidance.guides;
    const paired = refuseAcrossSplit(pairUp(inForce, actuals), {
      changes: shareChanges,
      deals,
      guideFiled: priorGuidance.release.filed,
      actualFiled: current.filed,
    });
    const scored = scoreAll(markOpenAtAnswer(paired, current.filed, calendar), originals);
    for (const p of scored.pairs) {
      allPairs.push({
        ...p,
        fromRelease: priorGuidance.release.accession,
        answeredBy: current.accession,
        answeredByFiled: current.filed,
        guidePath: guidePaths[(p.metric_as_written || "") + "|" + (p.guide_period || "")] || null,
      });
    }

    /* Guides from OLDER releases whose period this release reports and the
       release before it did not restate - see guidesToCarry. Asked in a
       question of their own, so the question above, and its saved answer,
       are exactly as before. */
    const older = [];
    for (let j = i + 2; j < guidanceByRelease.length; j++) {
      older.push({
        guides: effectiveByGap[j - 1] || guidanceByRelease[j].guides,
        filed: guidanceByRelease[j].release.filed,
        accession: guidanceByRelease[j].release.accession,
      });
    }
    const carried = guidesToCarry(older, inForce, current.filed, priorGuidance.release.filed, calendar);
    if (carried.length) {
      const carriedResult = await actualsFrom(env, cik, current, requestsFrom(carried, calendar), calendar);
      const carriedPairs = refuseAcrossSplit(pairUp(carried, carriedResult.actuals), {
        changes: shareChanges,
        deals,
        guideFiled: priorGuidance.release.filed,
        actualFiled: current.filed,
      });
      const carriedScored = scoreAll(markOpenAtAnswer(carriedPairs, current.filed, calendar), originals);
      for (const p of carriedScored.pairs) {
        console.log("  " + ticker + " carried " + p.metric_as_written + " " + p.guide_period + " from "
          + p.guide_filed + " to the release of " + current.filed + ": "
          + (p.comparable && p.score ? p.score.summary : "not scored - " + p.why));
        allPairs.push({
          ...p,
          fromRelease: p.carried_from,
          answeredBy: current.accession,
          answeredByFiled: current.filed,
          guidePath: guidePaths[(p.metric_as_written || "") + "|" + (p.guide_period || "")] || null,
        });
      }
    }

    // Against the guide in force too: a cut made mid-quarter was not made by
    // this release, and must not be reported as if it were.
    const moved = revisionsBetween(inForce, currentGuidance.guides, {
      reportedPeriods: actuals.map((a) => a.period).filter(Boolean),
      shareChanges,
      beforeFiled: priorGuidance.release.filed,
      afterFiled: current.filed,
    });
    for (const r of moved.revisions) {
      allRevisions.push({ ...r, release: current.accession, filed: current.filed });
    }

    await sleep(300);
  }

  // A guide that vanishes from one release and comes back in the next was
  // never withdrawn - the extraction simply missed it once. Delta produced
  // "was guided at $6.5 to $7.5 ... does not appear in this one" immediately
  // followed by "is guided for the first time at $6.5 to $7.5". Only a guide
  // that never reappears anywhere in the history is worth reporting as absent.
  // "Guided for the first time" said twice about the same metric and period is
  // the same extraction variance as the vanishing guides above, seen from the
  // other side: the guide was missed in one release, so its reappearance looks
  // like a debut. Only the earliest is a debut.
  const debuted = new Set();
  for (let i = allRevisions.length - 1; i >= 0; i--) {
    const r = allRevisions[i];
    if (r.direction !== "new") continue;
    const k = r.metric_as_written + "|" + r.period;
    if (debuted.has(k)) r.direction = "repeat debut";
    else debuted.add(k);
  }

  const everGuided = new Set();
  for (const r of allRevisions) {
    if (r.direction !== "not repeated") everGuided.add(r.metric_as_written + "|" + r.period);
  }
  const revisions = allRevisions.filter((r) => {
    // A debut demoted above says "for the first time" and is no longer true of
    // itself. Dropped rather than rewritten: the real debut is still listed.
    if (r.direction === "repeat debut") return false;
    if (r.direction === "not repeated") {
      return !everGuided.has(r.metric_as_written + "|" + r.period);
    }
    return true;
  });

  /**
   * ONE PAIR PER MEASURE PER PERIOD.
   *
   * The loop above pairs each release's guides against the next release's
   * actuals, so a period guided in four releases produced four pairs for the
   * same measure and the same period. Walmart's fiscal 2026 net sales appeared
   * twice in one email - "guided 4.8% to 5.1%, reported 5.1%" directly above
   * "guided 3% to 4%, reported 4.25%" - two contradictory answers to the same
   * question, because one release had mislabelled a figure as the full year.
   *
   * Kept: the pair answered by the LATEST release. The period is reported once,
   * by the release that closes it, and that release is the last one to carry a
   * figure for it. An earlier release claiming the same period has misread
   * something.
   *
   * A comparable pair always beats a refused one. Otherwise a late mislabel
   * that got refused would bury a good pair from the release before it.
   */
  /* The basis is part of what a pair is. McCormick guides GAAP EPS ($2.46 to
     $2.51) AND adjusted EPS ($2.62 to $2.67) for the same year, and the
     measure key strips "adjusted" - so once both scored, one silently
     replaced the other. GAAP and adjusted guides of one measure are two
     pairs, not one. */
  // Only an EXPLICIT GAAP guide is told apart: Delta's unlabelled "Earnings
  // Per Share" table row and its "adjusted EPS" sentence are one measure,
  // and must stay one pair.
  // GAAP only when the label says so, the GAAP re-check supplied the figure,
  // or the guide's own sentence also guides the adjusted twin - never on the
  // model's own basis guess, which varies run to run. See basisSide.
  const basisTag = (p) => basisSide(p);
  const pairKey = (p) => metricKey(p) + "|" + basisTag(p) + "|" + (p.guide_period || "");

  // One reported figure answers one guide - see oneGuidePerFigure.
  // A bare guide beside an adjusted one with other figures is the GAAP one.
  markGaapTwins(allPairs);
  const setAside = oneGuidePerFigure(allPairs);
  if (setAside) console.log("  " + ticker + ": " + setAside + " pairs set aside - the same reported figure had been scored against more than one guide");

  // Revision lines from releases older than the window - see the rebuild note below.
  let olderRevisions = [];

  const bestByPeriod = new Map();
  for (const p of allPairs) {
    const key = pairKey(p);
    const held = bestByPeriod.get(key);

    if (!held) { bestByPeriod.set(key, p); continue; }
    /* TWO MEASURES, NOT TWO READINGS. UnitedHealth guided 2023 "net
       earnings" of $23.60-23.75 a share and "adjusted net earnings" of
       $24.85-25.00, in different releases, and reported $23.86 and $25.12.
       Once "adjusted" is set aside they share a key, and one was dropped.
       Both scored, with different guides and different results, and only
       one saying adjusted: the bare one is the GAAP measure, kept beside. */
    const ADJ = /adjusted|non-?gaap|comparable|\bcore\b|underlying/i;
    if (p.comparable && held.comparable && typeof p.actual === "number" && typeof held.actual === "number"
        && Math.abs(p.actual - held.actual) > 1e-9 && JSON.stringify(p.guide) !== JSON.stringify(held.guide)
        && ADJ.test(String(p.metric_as_written || "")) !== ADJ.test(String(held.metric_as_written || ""))) {
      const bare = ADJ.test(String(p.metric_as_written || "")) ? held : p;
      const adj = bare === p ? held : p;
      bare.side_hint = "gaap";
      bestByPeriod.set(key, adj);
      const gkey = metricKey(bare) + "|gaap|" + (bare.guide_period || "");
      const g = bestByPeriod.get(gkey);
      if (!g || String(bare.answeredByFiled || "") > String(g.answeredByFiled || "")) bestByPeriod.set(gkey, bare);
      continue;
    }
    if (Boolean(p.comparable) !== Boolean(held.comparable)) {
      if (p.comparable) bestByPeriod.set(key, p);
      continue;
    }
    if (String(p.answeredByFiled || "") > String(held.answeredByFiled || "")) {
      bestByPeriod.set(key, p);
    }
  }
  let collapsed = Array.from(bestByPeriod.values());

  /**
   * A REBUILD DOES NOT FORGET A RESULT IT CANNOT FIND AGAIN.
   *
   * --rebuild re-scores everything with the current rules - but each rebuild
   * that changed the questions lost a few results the model had found before:
   * Carnival's cost per ALBD for 2023, MSC's operating margin, Conagra's
   * pension income. The model is not more right the second time, only
   * different, and "no figure found" is not new information. The same holds
   * for an answer refused this time but right last time: Constellation's
   * fiscal 2025 GAAP EPS (-$0.45) came back as the adjusted figure on one
   * rebuild and was refused.
   *
   * So where this run found NO figure for a guide, and the stored record had
   * scored the same guide (same label, period and figures), the stored answer
   * is put back through the CURRENT pairing and scoring rules. If today's
   * rules refuse it, it stays refused; refusals, and anything this run did
   * find, are untouched. Marked kept_from_previous_build.
   */
  if (REBUILD) {
    const previous = await storedRecord(ticker);
    if (previous) {
      const same = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);
      let restored = 0;
      collapsed = collapsed.map((fresh) => {
        // Not found, or found but refused for the ANSWER it got (an adjusted
        // figure for a GAAP guide, and the like). Refusals about the guide
        // itself - a period not yet ended, a share split, a change of scope -
        // are never second-guessed.
        if (fresh.comparable) return fresh;
        if (/had not ended|split|scope|acquisition|disposal|later guide for the same figure|both adjusted and as reported|stated twice in the release/i.test(String(fresh.why || ""))) return fresh;
        const old = (previous.pairs || []).find((o) => o.comparable
          && o.metric_as_written === fresh.metric_as_written
          && o.guide_period === fresh.guide_period && same(o.guide, fresh.guide));
        if (!old || typeof old.actual !== "number") return fresh;
        // Not an answer from the other side: a "Core EPS" figure kept for a
        // diluted (GAAP) guide is the mistake the current rules now refuse.
        if (!sameSide(fresh.metric_as_written, old.actual_found_as || (old.answer && old.answer.found_as))) return fresh;
        const g = {
          metric: fresh.metric, metric_as_written: fresh.metric_as_written, basis: fresh.basis,
          unit: fresh.unit, shape: fresh.shape, period: fresh.guide_period, period_text: fresh.guide_period_text,
          low: fresh.guide.low, high: fresh.guide.high, value: fresh.guide.value,
          quote: fresh.guide_quote, segment: fresh.segment, from_words: fresh.guide_words,
        };
        const a = {
          metric_as_written: fresh.metric_as_written, guide_period: fresh.guide_period,
          period: old.actual_period || fresh.guide_period, period_text: old.actual_period_text || null,
          value: old.actual, unit: old.actual_unit || old.unit, quote: old.quote,
          found_as: old.actual_found_as || null, basis: old.basis,
        };
        const redone = pairUp([g], [a])[0];
        if (!redone || !redone.comparable) return fresh;
        const scored = scoreAll([{ ...fresh, ...redone, fromRelease: fresh.fromRelease, answeredBy: fresh.answeredBy,
          answeredByFiled: fresh.answeredByFiled, guidePath: fresh.guidePath, guide_filed: fresh.guide_filed,
          kept_from_previous_build: true, why: undefined }], null).pairs[0];
        restored++;
        return scored;
      });
      if (restored) console.log("  " + ticker + ": " + restored + " result(s) this run could not find kept from the previous build");

      /**
       * A REBUILD DOES NOT SHORTEN THE RECORD.
       *
       * The backfill reads the latest fourteen releases. Each new release
       * pushes the oldest out of that window, so a rebuild the day after a
       * company reported silently dropped its oldest quarter: Lamb Weston
       * lost all seven fiscal 2023 rows and RPM its five Q4 2023 rows on
       * 6 October 2026. History is the product; it has to grow.
       *
       * Whatever the stored record holds that was answered AT OR BEFORE the
       * oldest release now in the window cannot be rebuilt - the guide it was
       * scored against is in a release no longer read - so it is carried
       * over as it stands. Anything inside the window is rebuilt as before.
       */
      const oldest = releases.length ? String(releases[releases.length - 1].filed) : "";
      if (oldest) {
        const have = new Set(collapsed.map(pairKey));
        let carriedOver = 0;
        for (const o of previous.pairs || []) {
          if (!o.answeredByFiled || String(o.answeredByFiled) > oldest) continue;
          const key = pairKey(o);
          if (have.has(key)) continue;
          have.add(key);
          collapsed.push({ ...o, kept_beyond_window: true });
          carriedOver++;
        }
        olderRevisions = (previous.revisions || []).filter((r) => r.filed && String(r.filed) <= oldest);
        if (carriedOver || olderRevisions.length) {
          console.log("  " + ticker + ": " + carriedOver + " pair(s) and " + olderRevisions.length
            + " revision line(s) older than the fourteen releases read were kept from the stored record");
        }
      }
    }
  }

  /* Again, now that results kept from the previous build are back in: one of
     those can be the second guide scored against a figure (it was, on the
     first run of this rule - nothing was set aside, because the duplicate
     arrived after the check). */
  const setAsideLate = oneGuidePerFigure(collapsed);
  if (setAsideLate) console.log("  " + ticker + ": " + setAsideLate + " more set aside after results were kept from the previous build");

  /**
   * A BACKFILL MAY ONLY ADD.
   *
   * The model does not return the same thing twice on the same filings. One
   * Walmart run scored 35 pairs, the next 33 - the three Q1 2027 pairs simply
   * did not come back, from releases that had produced them an hour earlier.
   * Every re-run was a gamble on the model having a good day, and a bad day
   * silently deleted months of record a subscriber had already read.
   *
   * So a stored pair for a measure and period is kept, and a new run only
   * fills periods the record does not have. Records converge instead of
   * oscillating, and re-running becomes safe - which it has to be, because
   * filling the gaps a bad run left is the only way to get them back.
   *
   * --rebuild opts out, for when a stored pair is genuinely wrong. Deliberate,
   * named, and not the default.
   */
  let merged = collapsed;
  let kept = 0;

  if (!REBUILD) {
    const previous = await storedRecord(ticker);
    if (previous) {
      const byKey = new Map();
      for (const p of collapsed) {
        byKey.set(pairKey(p), p);
      }
      for (const p of previous.pairs || []) {
        const key = pairKey(p);
        const fresh = byKey.get(key);

        /**
         * A SCORED PERIOD IS FINAL. Only --rebuild changes one.
         *
         * The first version of this rule protected a stored scored pair from a
         * refusal, and left two scored pairs to fight it out last-wins. So the
         * churn continued in a quieter form: Delta's Q4 2023 revenue read
         * "11%, within" after one run and "6%, below by 3pp" after the next -
         * the same guide, the same filing, a different answer, and the second
         * one silently replacing a figure a subscriber had already read.
         *
         * A subscriber cannot tell a corrected figure from a re-rolled one.
         * Neither can we, from inside a run: the model is not more right the
         * second time, only different. So the first scored answer stands, and
         * changing it is a decision someone takes with --rebuild rather than a
         * side effect of running the backfill again.
         *
         * What a re-run is still for: filling periods that have no scored pair
         * yet. That is how Delta went from four scored revenue periods to
         * eight. Gaps fill; answers do not move.
         */
        if (p.comparable) {
          if (fresh && fresh.comparable) kept += 1;
          byKey.set(key, p);
          continue;
        }

        // A COMPARABLE STORED PAIR BEATS A REFUSED NEW ONE.
        //
        // Keeping a stored pair only where this run produced nothing was not
        // enough. A run that comes back empty-handed does not produce nothing
        // for that key - it produces a refusal, which took the slot and left
        // the good stored pair out. Walmart's Q1 2027 came back three
        // different ways in one email: scored on EPS, "not reported" on
        // operating income, "not guided" on net sales. All three had been
        // scored an hour earlier, and the company had guided and reported all
        // three.
        //
        // "Not guided" is a statement about management. A run having a bad
        // minute is not grounds for making it.
        if (fresh && (fresh.comparable || !p.comparable)) continue;

        byKey.set(key, p);
        kept += 1;
      }
      merged = Array.from(byKey.values());
    }
  }

  /**
   * The annual measures, from tagged facts rather than from a release.
   *
   * One extra HTTP fetch per company and no model calls. Kept entirely apart
   * from the pairs above - different source, different rules, its own table -
   * so nothing that works today can be disturbed by it.
   *
   * A failure here is not a failure of the record. Companyfacts is occasionally
   * unavailable and these measures are an addition, not the product.
   */
  let annual = [];
  try {
    if (!tagged) throw new Error("tagged facts were not available");
    annual = annualRecord(guidanceByRelease, tagged.facts, scoreAll);
  } catch (e) {
    console.error("  " + ticker + ": annual measures unavailable - " + e.message);
  }

  merged = refuseRecastYears(merged);
  const coverage = coverageOf(merged);
  const comparable = merged.filter((p) => p.comparable);

  return {
    ticker,
    company: name,
    cik,
    builtAt: new Date().toISOString(),
    calendar: calendar.meta,
    releasesRead: releases.map((r) => ({ accession: r.accession, filed: r.filed })),
    // The splits seen on the cover pages, kept so the email can tell a guide
    // path that crosses one from a real cut. Only when they could be read:
    // an empty list would claim "no splits" when the answer is "unknown".
    ...(tagged ? { shareChanges } : {}),
    updatesRead,
    coverage,
    landed: {
      above: comparable.filter((p) => p.score && p.score.position === "above").length,
      within: comparable.filter((p) => p.score && p.score.position === "within").length,
      below: comparable.filter((p) => p.score && p.score.position === "below").length,
      noVerdict: comparable.filter((p) => p.score && p.score.position === null).length,
      flagged: comparable.filter((p) => p.score && p.score.flags && p.score.flags.length).length,
    },
    pairs: merged,
    carriedOver: kept,
    // Guides set aside as currency or deal effects (see isEffectGuide), so a
    // wrongly set-aside guide can be seen rather than silently missing.
    effectsSetAside: guidanceByRelease.flatMap((g) => (g.effects || []).map((e) =>
      String(e.metric_as_written || "?") + " for " + periodLabel(e.period) + ": \""
      + String(e.quote || "").replace(/\s+/g, " ").slice(0, 140) + "\"")),
    annual,
    revisions: revisions.concat(olderRevisions),
    currentGuidance: guidanceByRelease[0].guides,
    // Guides from older releases for periods still running at the latest
    // release, which it did not restate - so a live send can carry them to
    // the release that reports them, as the backfill does above.
    openGuides: guidesToCarry(
      guidanceByRelease.slice(1).map((g, k) => ({
        guides: effectiveByGap[k] || g.guides,
        filed: g.release.filed,
        accession: g.release.accession,
      })),
      guidanceByRelease[0].guides,
      "9999-12-31",
      guidanceByRelease[0].release.filed,
      calendar
    ),
  };
}

/**
 * The run, written so it can be read on a phone.
 *
 * Downloading a zip, unzipping it and opening 60KB of JSON is not a way to
 * check whether a run worked. This goes straight onto the Actions run page:
 * the table answers "did it work", and the per-company detail answers "why
 * not" without opening anything.
 *
 * The full records stay in the artifact for when the detail is actually
 * needed.
 */
function markdownFor(records, failures) {
  const lines = [];
  lines.push("## Backfill");
  lines.push("");
  lines.push("| | company | pairs | metrics 3+ | publishable | above | within | below | no verdict | flagged | revisions |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|");

  for (const r of records) {
    if (r.error) {
      lines.push("| " + r.ticker + " | - | - | - | FAILED | | | | | | |");
      continue;
    }
    lines.push("| " + r.ticker + " | " + r.company + " | " + r.comparablePairs + " | "
      + r.qualifyingMetrics + " | " + (r.publishable ? "**yes**" : "no") + " | "
      + r.landed.above + " | " + r.landed.within + " | " + r.landed.below + " | "
      + (r.landed.noVerdict || 0) + " | " + (r.landed.flagged || 0) + " | "
      + r.revisions + " |");
  }

  for (const r of records) {
    lines.push("");
    lines.push("### " + r.ticker + (r.company ? " — " + r.company : ""));

    if (r.error) {
      lines.push("");
      lines.push("Failed (" + (r.kind || "temporary") + "): " + r.error);
      continue;
    }

    lines.push("");
    lines.push(r.fiscal || "");
    lines.push("");

    if (r.metrics && r.metrics.length) {
      lines.push("**Matched pairs by metric**");
      lines.push("");
      for (const m of r.metrics) {
        lines.push("- " + m.matchedPairs + " — " + m.metric
          + (m.qualifies ? "" : " (below the three needed)")
          + (m.alsoCalled && m.alsoCalled.length
            ? "  \n  also called: " + m.alsoCalled.join("; ")
            : "")
          + "  \n  " + m.periods.join(", "));
      }
    } else {
      lines.push("No metric produced a single matched pair.");
    }

    if (r.reason) {
      lines.push("");
      lines.push("Not published: " + r.reason);
    }

    if (r.rejections && Object.keys(r.rejections).length) {
      lines.push("");
      lines.push("**Why pairs were refused**");
      lines.push("");
      for (const [why, n] of Object.entries(r.rejections)) {
        lines.push("- " + n + " — " + why);
      }
    }

    if (r.sampleScores && r.sampleScores.length) {
      lines.push("");
      lines.push("**Scored**");
      lines.push("");
      for (const s of r.sampleScores) lines.push("- " + s);
    }

    if (r.unreadablePeriods && r.unreadablePeriods.length) {
      lines.push("");
      lines.push("**Period wording that could not be resolved**");
      lines.push("");
      for (const t of r.unreadablePeriods) lines.push("- `" + t + "`");
    }

    if (r.effectsSetAside && r.effectsSetAside.length) {
      lines.push("");
      lines.push("**Set aside as currency or deal effects, not guides**");
      lines.push("");
      for (const t of r.effectsSetAside) lines.push("- " + t);
    }

    if (r.periodMismatches && r.periodMismatches.length) {
      lines.push("");
      lines.push("**Periods that did not match**");
      lines.push("");
      for (const t of r.periodMismatches) lines.push("- " + t);
    }

    if (r.sampleRevisions && r.sampleRevisions.length) {
      lines.push("");
      lines.push("**Revisions, most recent first**");
      lines.push("");
      for (const s of r.sampleRevisions) lines.push("- " + s);
    }
  }

  if (failures) {
    lines.push("");
    lines.push("**" + failures + " company/companies failed. See the log.**");
  }

  /* The same thing again, fenced, so GitHub puts a copy button on it. Reading
     a rendered table is easier; getting it OUT of one on a phone means
     selecting text by hand. Both, rather than choosing. */
  const plain = lines.join("\n");
  lines.push("");
  lines.push("<details><summary>Copy the whole summary</summary>");
  lines.push("");
  lines.push("FENCE");
  lines.push(plain.split("FENCE").join("'''"));
  lines.push("```");
  lines.push("");
  lines.push("</details>");

  return lines.join("\n") + "\n";
}

async function main() {
  if (!env.SEC_USER_AGENT) throw new Error("SEC_USER_AGENT is not set.");
  if (!env.DEEPSEEK_API_KEY) throw new Error("DEEPSEEK_API_KEY is not set.");

  const fromArg = ARGS.filter((a) => !a.startsWith("--")).join(",").trim();
  const universe = JSON.parse(await readFile("config/universe.json", "utf8"));
  const tickers = fromArg
    ? fromArg.split(",").map((t) => t.trim().toUpperCase()).filter(Boolean)
    : universe.tickers;

  await mkdir("out", { recursive: true });

  // Before any model call, so every one goes through the store.
  const answers = await startAnswers({ from: ANSWERS_IN, fresh: FRESH });
  console.log(answers.stats.loaded + " saved model answers on file." + (FRESH ? " --fresh: none will be reused." : ""));

  const summary = [];
  let failures = 0;

  for (const ticker of tickers) {
    try {
      console.log("Building " + ticker + "...");
      // One more try for a failure of ours; none for an answer about the
      // company. Saved model answers make the second attempt free for every
      // question the first one already asked.
      let record;
      for (let attempt = 1; ; attempt++) {
        try {
          record = await buildOne(ticker);
          break;
        } catch (e) {
          if (attempt >= 2 || failureKind(e.message) === "permanent") throw e;
          console.error("  " + ticker + " attempt 1 failed: " + e.message + " - trying again in "
            + (RETRY_PAUSE_MS / 60000) + " minutes.");
          await sleep(RETRY_PAUSE_MS);
        }
      }
      await writeFile("out/" + ticker + ".json", JSON.stringify(record, null, 2));

      const comparable = record.pairs.filter((p) => p.comparable);
      const rejections = {};
      for (const p of record.pairs) {
        if (p.comparable) continue;
        // NOT "<period>". GitHub renders the job summary as markdown and ate
        // the angle brackets as an HTML tag, so every rejection line read
        // "the guide is for and the figure reported is for ".
        const why = String(p.why || "unknown").replace(/\b20\d\d(FY|Q[1-4])\b/g, "that period");
        rejections[why] = (rejections[why] || 0) + 1;
      }

      summary.push({
        ticker,
        company: record.company,
        fiscal: "Year end " + record.calendar.fiscalYearEnd + ". "
          + record.calendar.labelConvention + ", from " + record.calendar.conventionFrom + ".",
        comparablePairs: comparable.length,
        carriedOver: record.carriedOver || 0,
        qualifyingMetrics: record.coverage.qualifyingMetrics,
        publishable: record.coverage.publishable,
        reason: record.coverage.reason,
        metrics: record.coverage.metrics,
        rejections,
        landed: record.landed,
        revisions: record.revisions.length,
        sampleScores: comparable.slice(0, 12).map((p) => p.score ? p.score.summary : ""),
        sampleRevisions: record.revisions.slice(0, 12).map((r) => r.summary),
        // Still unexplained: some pairs are refused because the period text
        // the model returned could not be resolved. Showing the actual wording
        // is the only way to find out what it looked like.
        unreadablePeriods: Array.from(new Set(
          record.pairs
            .filter((p) => !p.comparable && String(p.why || "").includes("period could not be read"))
            .map((p) => String(p.actual_period_text || "(none returned)"))
        )).slice(0, 8),
        // "Different periods" is grouped above with the periods blanked out,
        // so GE's nine and Coca-Cola's sixteen could not be read. Each one is
        // listed here: the measure, the period guided, the period the figure
        // was reported for, and the model's own wording for that period -
        // which is what tells a real mismatch from a mislabelled one.
        effectsSetAside: (record.effectsSetAside || []).slice(0, 12),
        periodMismatches: Array.from(new Set(
          record.pairs
            .filter((p) => !p.comparable && String(p.why || "").startsWith("Different periods"))
            .map((p) => String(p.metric_as_written || "?")
              + ": guided for " + periodLabel(p.guide_period)
              + ", reported for " + periodLabel(p.actual_period)
              + (p.actual_period_text ? ' (release wording: "' + p.actual_period_text + '")' : ""))
        )).slice(0, 20),
      });

      console.log("  " + ticker + ": " + comparable.length
        + " comparable pairs, " + record.coverage.qualifyingMetrics + " qualifying metrics, "
        + (record.coverage.publishable ? "publishable" : "not publishable"));
    } catch (e) {
      failures += 1;
      console.error("  " + ticker + " FAILED: " + e.message);
      summary.push({ ticker, error: e.message, kind: failureKind(e.message) });
    }

    // After every company, not once at the end: a run that dies on the sixth
    // company has already paid for the first five.
    await answers.save(ANSWERS_OUT);

    await sleep(PAUSE_MS);
  }

  await writeFile("out/summary.json", JSON.stringify({ builtAt: new Date().toISOString(), summary }, null, 2));
  await answers.save(ANSWERS_OUT);
  console.log(answers.line());
  // WHATTHIS RUN ACTUALLY DID, first. Three runs in a row were meant to
  // rebuild and merged instead, and the summary looked the same either way.
  const keptTotal = summary.reduce((n, s) => n + (s.carriedOver || 0), 0);
  const mode = (REBUILD
    ? "REBUILT: stored records ignored, every pair scored again."
    : "MERGED, not rebuilt: " + keptTotal + " stored pairs kept as they were.")
    + " Arguments received: " + (ARGS.join(" ") || "(none)") + "."
    // Which code ran, to match against the latest commit on GitHub, and when.
    + " Code: " + String(process.env.GITHUB_SHA || "local").slice(0, 7) + "."
    + " Run at " + new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC.";
  console.log(mode);
  await writeFile("out/summary.md", mode + "\n\n" + answers.line() + "\n\n" + markdownFor(summary, failures));

  // The silent-miss guard, carried over from the other product. A run where
  // everything failed must not look like a run where everything worked, or a
  // broken key sits there for a week producing empty records.
  if (failures === tickers.length) {
    throw new Error("Every company failed. Not writing this run off as a success.");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
