/**
 * The live send.
 *
 * Fired by the Worker when a watched company files an 8-K carrying item 2.02.
 * Reads that one release, scores it against the stored record, updates the
 * record, and emails everyone following the ticker.
 *
 * Three model calls, not the twenty-odd the backfill makes: the guidance from
 * the release before it is already stored, so only the new release has to be
 * read.
 *
 * --test does none of that. See testSend below.
 *
 * THIS PATH HAD DRIFTED FROM THE BACKFILL. Three rules built and tested there
 * stopped at the boundary and were never applied here: the calendar that tells
 * the model what the company calls its quarters, the collapse that keeps one
 * pair per measure and period, and the check that a company has anything worth
 * sending. All three are below.
 */

import { checkBeforeSend } from "../src/check.js";
import { readFiling as readFilingForCheck } from "../src/guidance.js";
import { resolveCik, companyCalendar, shareCountChanges } from "../src/xbrl.js";
import { earningsReleases, forgetEightKs, guidanceFrom, guidanceUpdatesBetween, applyUpdates, completedDeals, updateCandidates } from "../src/guidance.js";
import { requestsFrom, actualsFrom } from "../src/actuals.js";
import { pairUp, refuseAcrossSplit, markOpenAtAnswer, guidesToCarry, oneGuidePerFigure } from "../src/pairing.js";
import { metricKey, basisSide, markGaapTwins } from "../src/metrics.js";
import { scoreAll, refuseRecastYears } from "../src/score.js";
import { revisionsBetween } from "../src/revisions.js";
import { forEmail, headline } from "../src/records.js";
import { displayName } from "../src/format.js";
import { renderEmail, renderNothingToScore } from "../src/email.js";
import { renderPreview } from "../src/preview.js";

const env = {
  SEC_USER_AGENT: process.env.SEC_USER_AGENT,
  DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
};

const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
const CF_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const KV_ID = process.env.KV_NAMESPACE_ID;
const SITE = process.env.SITE_URL || "https://flowsforfinance.com";

/* KV over the REST API. Actions has no Worker bindings, and shelling out to
   wrangler for every read would be slower and harder to see when it fails. */
const kvUrl = (key) =>
  "https://api.cloudflare.com/client/v4/accounts/" + ACCOUNT
  + "/storage/kv/namespaces/" + KV_ID + "/values/" + encodeURIComponent(key);

async function kvGet(key) {
  const r = await fetch(kvUrl(key), { headers: { Authorization: "Bearer " + CF_TOKEN } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("KV read failed for " + key + ": " + r.status);
  return r.text();
}

async function kvPut(key, value) {
  const body = new FormData();
  body.set("value", value);
  body.set("metadata", "{}");
  const r = await fetch(kvUrl(key), {
    method: "PUT",
    headers: { Authorization: "Bearer " + CF_TOKEN },
    body,
  });
  if (!r.ok) throw new Error("KV write failed for " + key + ": " + r.status + " " + (await r.text()).slice(0, 200));
}

/* Companies whose outlook is filed beside their release (JPMorgan) get ONE
   email, sent when the outlook arrives. The tickers being held are listed in
   one key, so the Worker's poller can see a hold that has run past
   HOLD_HOURS with a single read and start the send that releases it. */
const HOLD_HOURS = 6;
/* Releases filed from this date carry a sent mark (see markSent). Earlier ones
   were sent before the mark existed and must not be sent again. */
const SENT_MARKERS_FROM = "2026-10-17";
async function holdIndex(ticker, at) {
  let idx = {};
  try { idx = JSON.parse((await kvGet("awaiting:index")) || "{}") || {}; } catch { idx = {}; }
  if (at) idx[ticker] = at; else delete idx[ticker];
  await kvPut("awaiting:index", JSON.stringify(idx));
}

async function hmac(secret, value) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

/* Every email that went out, for the owner's weekly list (release-watch scripts/digest.mjs): who got what.
   Kept 40 days in KV, never printed (this repository's logs are public); a failure here never stops a send. */
async function logSent(to, subject) {
  try {
    const key = "sentlog:" + new Date().toISOString() + ":Guidance Scorecard:" + Math.random().toString(36).slice(2, 8);
    await fetch(kvUrl(key) + "?expiration_ttl=" + 40 * 86400, { method: "PUT", headers: { Authorization: "Bearer " + CF_TOKEN, "Content-Type": "text/plain" }, body: JSON.stringify({ to, subject, product: "Guidance Scorecard" }) });
  } catch { /* the send stands */ }
}

async function sendMail(to, mail, unsub) {
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + process.env.RESEND_API_KEY,
    },
    body: JSON.stringify({
      from: "Guidance Scorecard <" + (process.env.EMAIL_FROM || "guidance@zahoorbhat.com") + ">",
      reply_to: [process.env.REPLY_TO || "hello@flowsforfinance.com"],
      to: [to],
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      headers: { "List-Unsubscribe": "<" + unsub + ">" },
    }),
  });
  if (!r.ok) throw new Error("Resend " + r.status + ": " + (await r.text()).slice(0, 200));
  await logSent(to, mail.subject);
}

/**
 * The email as it stands, to one address, changing nothing.
 *
 * This deliberately does NOT score anything.
 *
 * The obvious --test - "run the real send but skip the already-sent guard" -
 * produces a worse email than the preview route, not a better one. handle()
 * scores record.currentGuidance, which holds the guides issued IN the latest
 * release, against the actuals reported in that same release. Those are
 * different periods, samePeriod rejects every one of them, and the result is
 * an empty record built from three model calls.
 *
 * Nothing here writes. kvPut is never reached, so there is no flag to thread
 * through the write path and nothing for a later edit to quietly re-enable.
 */
async function testSend(ticker, to, sample = false) {
  const stored = await kvGet("record:" + ticker);
  if (!stored) throw new Error("No stored record for " + ticker + ". Run the backfill first.");
  const record = JSON.parse(stored);

  const view = forEmail(record);
  const unsub = SITE + "/unsubscribe?e=" + encodeURIComponent(to)
    + "&s=" + (await hmac(process.env.UNSUB_SECRET, to)) + "&p=guidance";

  /* The sample is the email Guidance Scorecard sends now: the preview, the
     day before the company reports (the product structure, 17 Oct 2026).
     Where the record has no guide in force to preview, the scored email of
     its latest release is the sample instead. */
  const mail = (sample && renderPreview(record, { unsubscribeUrl: unsub, postalAddress: process.env.POSTAL_ADDRESS, sample: true }))
    || renderEmail(
      { ...view, headline: headline(view.landed) },
      { unsubscribeUrl: unsub, postalAddress: process.env.POSTAL_ADDRESS }
    );

  if (sample) mail.subject = "Sample: " + mail.subject;
  await sendMail(to, mail, unsub);

  return {
    ticker,
    test: !sample,
    sample,
    to,
    builtAt: record.builtAt,
    release: record.releasesRead?.[0]?.accession || null,
    filed: record.releasesRead?.[0]?.filed || null,
    sent: 1,
  };
}

/**
 * The new pairs and the stored ones, as ONE pair per measure and period.
 *
 * This existed only in the backfill, and the live send simply prepended. So
 * every safeguard built there stopped at the boundary, and the first live send
 * would have begun rebuilding the duplicate rows the backfill had just been
 * taught to collapse. Walmart showed fiscal 2026 net sales twice in one email,
 * "guided 4.8% to 5.1%, reported 5.1%" directly above "guided 3% to 4%,
 * reported 4.25%", because two releases had each produced a pair for that year.
 *
 * A SCORED PERIOD IS FINAL, exactly as in the backfill. A live send answers a
 * period for the first time; it has no business rewriting one already
 * answered. If a stored pair is wrong, that is decided deliberately with
 * --rebuild, not as a side effect of a company reporting again.
 */
function mergePairs(fresh, stored) {
  markGaapTwins(fresh);
  const byKey = new Map();
  // GAAP and adjusted guides of one measure are two pairs (see backfill).
  const basisTag = (p) => basisSide(p);
  const keyOf = (p) => metricKey(p) + "|" + basisTag(p) + "|" + (p.guide_period || "");

  for (const p of fresh) byKey.set(keyOf(p), p);

  for (const p of stored) {
    const key = keyOf(p);
    const now = byKey.get(key);

    if (p.comparable) { byKey.set(key, p); continue; }
    if (now && (now.comparable || !p.comparable)) continue;
    byKey.set(key, p);
  }

  return Array.from(byKey.values());
}

/**
 * One company, one new release.
 *
 * The stored record already holds the guidance from the previous release, so
 * the guides being answered are read from KV rather than extracted again.
 */
async function handle(ticker) {
  const stored = await kvGet("record:" + ticker);
  /* NO RECORD YET IS NOT A FAILURE.
   *
   * Someone followed Conagra on 30 Sep 2026, hours after its release. The
   * poller saw the release still in EDGAR's feed and started a send while the
   * new-company backfill was still running, and the send failed: "No stored
   * record". Nothing was lost - the backfill reads the latest release itself,
   * and the new follower's "now covering" email comes from it - but the run
   * went red and read like a breakage. A company with no record is one being
   * set up; the send steps aside and says so. */
  if (!stored) {
    console.log(ticker + ": no record yet - it is being set up, and the setup reads this release itself.");
    return { ticker, skipped: "no record yet (being set up; the setup reads this release)" };
  }
  let record = JSON.parse(stored);

  const { cik, name } = await resolveCik(env, ticker);
  const calendar = await companyCalendar(env, cik);
  let releases = await earningsReleases(env, cik, 3);
  /* EDGAR's list of a company's filings lags its live feed by some minutes.
     Woken by the feed for Booking's and AMD's 3 November releases, this
     script read the list before the new 8-K was on it, found August's
     release, and stopped: "Already in the record". Neither record was
     updated, so Release Watch had no guide to set them against. When the
     feed has just woken it and the newest release in the list is days old
     and already read, the list is read again, every 90 seconds, for up to
     eight minutes. */
  const fresh = process.env.GITHUB_EVENT_NAME === "repository_dispatch";
  const stale = (r) => r.length && (record.releasesRead || []).some((x) => x.accession === r[0].accession) && (Date.now() - Date.parse(r[0].filed + "T00:00:00Z")) / 86400000 > 2;
  for (let tries = 0; fresh && tries < 5 && stale(releases); tries++) {
    console.log(ticker + ": the newest release listed is " + releases[0].filed + ", already read; reading EDGAR's list again in 90 seconds.");
    await new Promise((res) => setTimeout(res, 90000));
    forgetEightKs(cik);
    releases = await earningsReleases(env, cik, 3);
  }
  if (!releases.length) throw new Error("No earnings releases found.");

  const current = releases[0];

  // Already briefed. The feed keeps showing a filing for hours, and the other
  // product re-briefed a company because a failure left it unrecorded.
  /* THE SECOND PASS, for a company whose outlook is filed BESIDE its release.
   *
   * JPMorgan's earnings release lands at about 6:30 New York time; its
   * presentation - the only place it states an outlook, and the only place
   * it reports "adjusted expense" - is filed as a separate 8-K some three
   * and a half hours later. The first email cannot wait that long, and
   * without the second filing it has no outlook and half the results.
   *
   * So when the first pass knows a filing is still to come (see `awaiting`
   * below) it keeps the record as it stood BEFORE the release. The poller
   * starts this script again for any new 8-K from the company; when one has
   * arrived on the release's own date, the whole pass is simply done again
   * from that earlier record, now with both filings to read, and a second
   * email goes out marked as an update - if, and only if, it has more to say.
   */
  let secondPass = null;
  if ((record.releasesRead || []).some((r) => r.accession === current.accession)) {
    let waiting = null;
    try { waiting = JSON.parse((await kvGet("awaiting:" + ticker)) || "null"); } catch { waiting = null; }
    if (!waiting || waiting.accession !== current.accession || waiting.done || !waiting.record) {
      /* IN THE RECORD IS NOT THE SAME AS SENT. A rebuild reads every release
         on EDGAR, so one run between a company's 8-K and its email puts the
         new release into the record - and this script then took it as
         already sent. Johnson & Johnson's 13 October 2026 email never went
         out that way. Since SENT_MARKERS_FROM every email writes
         sent:<ticker>:<accession>; a recent release in the record without
         that mark is sent now, from the record as it stands. */
      const sentMark = await kvGet("sent:" + ticker + ":" + current.accession);
      const ageDays = (Date.now() - Date.parse(current.filed + "T00:00:00Z")) / 86400000;
      if (!sentMark && current.filed >= SENT_MARKERS_FROM && ageDays <= 3) {
        const res = await deliver({
          ticker, cik, name, current, updated: record,
          movedRevisions: (record.revisions || []).filter((r) => r.release === current.accession),
          newPairs: (record.pairs || []).filter((p) => p.comparable && p.answeredBy === current.accession).length,
          note: null, prefix: "",
          pass: "release already in the record (added by a rebuild), email not yet sent",
        });
        return res;
      }
      return { ticker, skipped: "Already in the record: " + current.accession + (sentMark ? " (sent " + sentMark + ")" : "") };
    }
    let beside = [];
    try {
      beside = (await updateCandidates(env, cik))
        .filter((f) => f.filed === current.filed && f.accession !== current.accession
          && !/(^|[^0-9.])2\.02([^0-9]|$)/.test(String(f.items || "")))
        .map((f) => f.accession).sort();
    } catch (e) {
      console.error(ticker + ": the filings beside the release could not be listed - " + e.message);
    }
    const untried = beside.filter((a) => !(waiting.tried || []).includes(a));
    if (!untried.length) {
      const hours = (Date.now() - Date.parse(waiting.at || 0)) / 3600000;
      if (waiting.held && hours >= HOLD_HOURS) {
        // The outlook never came. The email that was held goes out now, from
        // the record as the first pass left it, saying what is missing.
        const shortCo = displayName(record.company || name || ticker);
        const res = await deliver({
          ticker, cik, name, current, updated: record,
          movedRevisions: (record.revisions || []).filter((r) => r.release === current.accession),
          newPairs: (record.pairs || []).filter((p) => p.comparable && p.answeredBy === current.accession).length,
          note: shortCo + " usually files its outlook separately, later the same day. It had not been filed "
            + HOLD_HOURS + " hours after the release, so this email has the results only.",
          prefix: "",
        });
        await kvPut("awaiting:" + ticker, JSON.stringify({ accession: current.accession, done: true, at: new Date().toISOString() }));
        await holdIndex(ticker, null);
        await alertOwner(ticker, current, waiting.problems || []);
        return { ...res, pass: "held email released after " + HOLD_HOURS + " hours; no outlook filed" };
      }
      return { ticker, skipped: "Already in the record, and nothing new has been filed beside " + current.accession
        + (waiting.held ? " (email held, " + hours.toFixed(1) + "h of " + HOLD_HOURS + "h)" : "") };
    }
    secondPass = { waiting, beside, first: record };
    record = waiting.record;
    console.log(ticker + ": second pass - " + untried.join(", ") + " filed beside " + current.accession);
  }

  // The guides this release answers were extracted when the previous release
  // was read. Re-reading it would double the bill for a known answer.
  const storedGuides = record.currentGuidance || [];

  // Any guidance update filed since the last release replaces the stored
  // guide for its measure and period, as in the backfill. If the other 8-Ks
  // cannot be read, the stored guides stand and the log says so.
  let priorGuides = storedGuides;
  let updatesRead = [];
  const since = record.releasesRead?.[0]?.filed;
  if (since) {
    try {
      const found = await guidanceUpdatesBetween(env, cik, since, current.filed, calendar, {
        exclude: [current.accession, ...(record.releasesRead || []).map((r) => r.accession)],
      });
      for (const line of found.log) console.log(ticker + " update " + line);
      const { effective } = applyUpdates(storedGuides, found.updates);
      priorGuides = effective;
      updatesRead = found.updates.map((u) => ({ accession: u.release.accession, filed: u.release.filed, guides: u.guides.length }));
    } catch (e) {
      console.error(ticker + ": mid-quarter updates could not be checked - " + e.message);
    }
  }

  // THE CALENDAR GOES WITH THEM. Without it the model is asked for "the second
  // quarter of the fiscal year the company labels 2026" against a Delta
  // release that says "June quarter" and nothing else, and returns nothing -
  // which is how Delta lost five of six figures in a single release. The
  // backfill has passed this since the fix; this path did not.
  const requests = requestsFrom(priorGuides, calendar);

  let actuals = [];
  if (requests.length) {
    const result = await actualsFrom(env, cik, current, requests, calendar);
    actuals = result.actuals;
  }

  // Share splits, as in the backfill: a per-share guide from before a split
  // is not scored against a result after it. If the facts cannot be read the
  // send still goes out; the refusal simply cannot be applied, and the log
  // says so.
  let shareChanges = [];
  try {
    shareChanges = await shareCountChanges(env, cik);
  } catch (e) {
    console.error(ticker + ": share splits cannot be checked - " + e.message);
  }
  let deals = [];
  try {
    deals = await completedDeals(env, cik);
  } catch (e) {
    console.error(ticker + ": completed deals cannot be checked - " + e.message);
  }
  const scored = scoreAll(markOpenAtAnswer(refuseAcrossSplit(pairUp(priorGuides, actuals), {
    changes: shareChanges,
    deals,
    guideFiled: record.releasesRead?.[0]?.filed,
    actualFiled: current.filed,
  }), current.filed, calendar));

  // Guides from older releases for periods this release reports, which the
  // last release did not restate (United's full-year EPS). Asked separately
  // so the question above is unchanged. See guidesToCarry.
  const openGroups = (record.openGuides || [])
    .map((g) => ({ guides: [g], filed: g.filed_from, accession: g.carried_from }))
    .sort((a, b) => String(b.filed).localeCompare(String(a.filed)));
  const carried = since ? guidesToCarry(openGroups, priorGuides, current.filed, since, calendar) : [];
  let carriedPairs = [];
  if (carried.length) {
    try {
      const r = await actualsFrom(env, cik, current, requestsFrom(carried, calendar), calendar);
      carriedPairs = scoreAll(markOpenAtAnswer(refuseAcrossSplit(pairUp(carried, r.actuals), {
        changes: shareChanges, deals, guideFiled: since, actualFiled: current.filed,
      }), current.filed, calendar)).pairs;
    } catch (e) {
      console.error(ticker + ": carried guides could not be checked - " + e.message);
    }
  }

  // One reported figure answers one guide - see oneGuidePerFigure.
  oneGuidePerFigure([...scored.pairs, ...carriedPairs]);

  // What they have just guided for next, and what moved.
  const nowGuiding = await guidanceFrom(env, cik, current, calendar);
  const moved = revisionsBetween(priorGuides, nowGuiding.guides, {
    reportedPeriods: actuals.map((a) => a.period).filter(Boolean),
    shareChanges,
    beforeFiled: record.releasesRead?.[0]?.filed,
    afterFiled: current.filed,
  });

  /* Is a filing still to come? Only asked on the first pass, and only of a
     company whose guides have come from a filing beside its release before:
     its outlook is not missing, it has not been filed yet. */
  const expectsBeside = [...(record.currentGuidance || []), ...(record.openGuides || [])].some((g) => g && g.filed_beside);
  const gotBeside = ((nowGuiding.release && nowGuiding.release.companions) || []).length > 0;
  const awaiting = !secondPass && expectsBeside && !gotBeside;
  // "Not repeated" is not news when the outlook simply has not been filed.
  let movedRevisions = awaiting ? moved.revisions.filter((r) => r.direction !== "not repeated") : moved.revisions;

  /* THE CHECK. Every number traced to the filing, nothing guide-shaped left
     unread - see src/check.js. A finding that names an item takes that item
     out of the email and the record; the email still goes on time, and the
     owner is emailed every finding. */
  let problems = [];
  let findings = [];
  try {
    // The whole filing, not the model's budgeted slice: a result found deep
    // in a supplement must be traced where it was found.
    const whole = (f) => f.full || f.text;
    let text = whole(await readFilingForCheck(env, cik, current.accession));
    for (const c of (nowGuiding.release && nowGuiding.release.companions) || []) {
      text += "\n" + whole(await readFilingForCheck(env, cik, c.accession));
    }
    findings = checkBeforeSend({
      text,
      guides: nowGuiding.guides,
      seen: nowGuiding.seen,
      pairs: [...scored.pairs, ...carriedPairs],
      revisions: movedRevisions,
    });
  } catch (e) {
    findings = [{ text: "The check before sending could not run: " + e.message, drop: null }];
  }
  problems = findings.map((f) => f.text);
  // Withhold what the check could not confirm.
  const dropRevisions = new Set(findings.filter((f) => f.drop && f.drop.revision).map((f) => f.drop.revision));
  const dropQuotes = new Set(findings.filter((f) => f.drop && f.drop.guideQuote).map((f) => f.drop.guideQuote));
  for (const f of findings) {
    const p = f.drop && f.drop.pair;
    if (!p) continue;
    p.comparable = false;
    p.withheld = true;
    p.why = "Withheld: the reported figure could not be traced to the filing.";
  }
  if (dropRevisions.size) movedRevisions = movedRevisions.filter((r) => !dropRevisions.has(r));
  if (dropQuotes.size) nowGuiding.guides = nowGuiding.guides.filter((g) => !dropQuotes.has(g.quote));
  for (const p of problems) console.log(ticker + " CHECK: " + p);

  const scoredNow = [...scored.pairs, ...carriedPairs].filter((p) => p.comparable).length;
  if (secondPass) {
    const scoredFirst = (secondPass.first.pairs || []).filter((p) => p.comparable && p.answeredBy === current.accession).length;
    if (!gotBeside && scoredNow <= scoredFirst) {
      // Nothing more to say. Remembered, so the same filing is not read again.
      // A held email stays held: the outlook may still come, and the timeout
      // above sends it if it does not.
      await kvPut("awaiting:" + ticker, JSON.stringify({ ...secondPass.waiting, tried: secondPass.beside }));
      return { ticker, skipped: "The filing beside " + current.accession + " added no outlook and no result"
        + (secondPass.waiting.held ? "; email still held." : "; no second email.") };
    }
  }

  const updated = {
    ...record,
    company: name,
    builtAt: new Date().toISOString(),
    releasesRead: [{ accession: current.accession, filed: current.filed }, ...(record.releasesRead || [])],
    // With the earlier years beside it: a year guided before a split is not scored on what is left.
    pairs: refuseRecastYears(mergePairs(
      [...scored.pairs, ...carriedPairs.map((p) => ({ ...p, carried: true }))].map((p) => ({
        ...p,
        fromRelease: p.carried_from || record.releasesRead?.[0]?.accession,
        answeredBy: current.accession,
        answeredByFiled: current.filed,
        // The path, when an update replaced the guide: the release's figure,
        // then the update's. The email draws it as "was -> now".
        ...(p.guide_updated ? {
          guidePath: [
            { ...p.guide_updated.was, filed: record.releasesRead?.[0]?.filed || null },
            { ...p.guide, filed: p.guide_updated.filed },
          ],
        } : {}),
      })),
      record.pairs || []
    )),
    revisions: [
      ...movedRevisions.map((r) => ({ ...r, release: current.accession, filed: current.filed })),
      ...(record.revisions || []),
    ],
    currentGuidance: nowGuiding.guides,
    updatesRead: [...updatesRead, ...(record.updatesRead || [])],
    // Still-running guides the new release did not restate, carried to the
    // release that will report them.
    openGuides: guidesToCarry(
      [{ guides: priorGuides, filed: since, accession: record.releasesRead?.[0]?.accession }, ...openGroups],
      nowGuiding.guides, "9999-12-31", current.filed, calendar
    ),
  };

  // The record as it stood before this release, kept for the second pass.
  const heldAt = new Date().toISOString();
  if (awaiting) {
    await kvPut("awaiting:" + ticker, JSON.stringify({ accession: current.accession, at: heldAt, tried: [], record, held: true, problems }));
  }
  await kvPut("record:" + ticker, JSON.stringify(updated));
  if (secondPass) {
    await kvPut("awaiting:" + ticker, JSON.stringify({ accession: current.accession, done: true, at: new Date().toISOString() }));
    if (secondPass.waiting.held) await holdIndex(ticker, null);
  }
  if (awaiting) {
    // One email, not two: nothing goes out until the outlook is filed (or
    // HOLD_HOURS pass). The record is written so the site is current.
    await holdIndex(ticker, heldAt);
    return {
      ticker, release: current.accession, filed: current.filed,
      newPairs: scored.pairs.filter((p) => p.comparable).length,
      revisions: movedRevisions.length,
      pass: "first; email held until the outlook is filed (at most " + HOLD_HOURS + " hours)",
      sent: 0,
    };
  }

  const shortCo = displayName(updated.company || name || ticker);
  // An email already went out on the first pass only for holds made before
  // emails were held; that one is followed by a marked update.
  const wasSent = secondPass && !secondPass.waiting.held;
  const sentRes = await deliver({
    ticker, cik, name, current, updated, movedRevisions,
    newPairs: scored.pairs.filter((p) => p.comparable).length,
    note: wasSent
      ? "Update. This replaces the email sent earlier today: it adds what " + shortCo
        + " filed after its release - its outlook, and the results its guides are measured against."
      : null,
    prefix: wasSent ? "Update: " : "",
    pass: secondPass ? "second (the filing beside the release)" : undefined,
  });
  const firstProblems = secondPass ? (secondPass.waiting.problems || []) : [];
  await alertOwner(ticker, current, [...new Set([...firstProblems, ...problems])], sentRes);
  return problems.length ? { ...sentRes, checked: problems } : sentRes;
}

/* Every finding of the check, to the owner, after the subscribers' email has
   gone. Plain text: what was withheld and why, so it can be looked at. */
async function alertOwner(ticker, current, problems, sentRes = {}) {
  if (!problems.length) return;
  /* With the release-day email off, no subscriber saw anything: the findings go to the run's log only, not
     the inbox (owner, 15 Nov 2026: inbox noise). The preview the day before the next report is built from
     the checked record. */
  if (sentRes.dayOf && !sentRes.sent) {
    console.log(ticker + ": the check found (no email went to subscribers):\n- " + problems.join("\n- "));
    return;
  }
  const owner = process.env.TEST_EMAIL;
  if (!owner) { console.log(ticker + ": " + problems.length + " check findings, and no TEST_EMAIL to send them to."); return; }
  const text = ticker + " - release " + current.accession + " filed " + current.filed + "\n\n"
    // Say what actually happened: the release-day email is off, so usually nothing went to subscribers.
    + (sentRes.dayOf ? "No release-day email was sent (switched off); the record was updated and the next preview carries it."
      : sentRes.sent ? "The subscribers' email went out (" + sentRes.sent + ")." : "No subscriber email was sent.")
    + " The check found:\n\n- " + problems.join("\n- ")
    + "\n\nItems marked withheld or left out were taken out of the email and the record. The others are for a look.";
  try {
    await sendMail(owner, {
      subject: "[Check] " + ticker + ": " + problems.length + " finding" + (problems.length === 1 ? "" : "s"),
      text,
      html: "<pre style=\"white-space:pre-wrap;font-family:inherit;font-size:14px\">" + text.replace(/&/g, "&amp;").replace(/</g, "&lt;") + "</pre>",
    }, SITE);
  } catch (e) {
    console.error(ticker + ": the check findings could not be emailed - " + e.message);
  }
}

/* Everything from here sends: to each follower, one email each. */
async function deliver({ ticker, cik, name, current, updated, movedRevisions, newPairs, note, prefix, pass, only }) {
  /* NO GUIDANCE EMAIL ON RELEASE DAY (the product structure, 17 Oct 2026).
     Guidance Scorecard writes the day before - the preview. On the day,
     Release Watch says beat or miss against the guide, from this record. The
     record is still written by the caller and the release marked done; no
     subscriber email goes from here unless GUIDANCE_DAYOF_EMAIL=on. */
  if (process.env.GUIDANCE_DAYOF_EMAIL !== "on" && !only) {
    await markSent(ticker, current.accession);
    return { ticker, release: current.accession, filed: current.filed, newPairs, pass, sent: 0,
      dayOf: "off - the record is updated; the preview and Release Watch carry it" };
  }

  const withNote = (mail) => {
    if (!note) return mail;
    const box = '<div style="padding:12px 22px;background:#f4f6f7;border-bottom:1px solid #e3e8e5;font-size:13px;line-height:1.45;color:#3b4a57;">'
      + note.replace(/&/g, "&amp;").replace(/</g, "&lt;") + "</div>";
    const anchor = /(<div style="max-width:600px[^>]*>)/;
    return {
      ...mail,
      subject: (prefix || "") + mail.subject,
      html: anchor.test(mail.html) ? mail.html.replace(anchor, "$1" + box) : box + mail.html,
      text: note + "\n\n" + (mail.text || ""),
    };
  };

  /**
   * A company with no qualifying measure does not get an email.
   *
   * The record already decides this - Honeywell and JPMorgan are both marked
   * not publishable, for different reasons - and the send path never asked. A
   * subscriber would have received a page reading "No matched pairs on
   * record", which is worse than no email: it is a product saying it has
   * nothing to say, having chosen to say it.
   *
   * The record is still written first. The work is not wasted, and the day the
   * company earns a third matched period it starts sending on its own.
   *
   * NOTE: coverage is computed by the backfill and carried forward here, so
   * this reads the last backfill's verdict rather than a fresh one. That is
   * the conservative direction - a company that has just earned its third
   * period waits for the next backfill rather than sending early.
   */
  if (updated.coverage && updated.coverage.publishable === false) {
    // Not enough to score - but the follower is still told, on the day, that
    // the release came in and why there is no scorecard. Silence read as the
    // product having failed. See renderNothingToScore.
    const subscribers = JSON.parse((await kvGet("subscribers")) || "{}");
    const followers = only || Object.entries(subscribers)
      .filter(([, v]) => (v.tickers || []).includes(ticker))
      .map(([email]) => email);
    const guided = (movedRevisions || [])
      .filter((r) => ["new", "raised", "cut", "unchanged", "narrowed", "widened"].includes(r.direction))
      .map((r) => r.summary);
    let sent = 0;
    for (const email of followers) {
      const unsub = SITE + "/unsubscribe?e=" + encodeURIComponent(email)
        + "&s=" + (await hmac(process.env.UNSUB_SECRET, email)) + "&p=guidance";
      const mail = renderNothingToScore({
        company: updated.company || name,
        ticker,
        cik,
        filed: current.filed,
        accession: current.accession,
        guided,
        matched: (updated.coverage && updated.coverage.matchedFigures) || 0,
        releasesRead: (updated.releasesRead || []).length,
      }, { unsubscribeUrl: unsub, postalAddress: process.env.POSTAL_ADDRESS });
      await sendMail(email, withNote(mail), unsub);
      sent += 1;
    }
    if (!only) await markSent(ticker, current.accession);
    return {
      ticker,
      release: current.accession,
      filed: current.filed,
      newPairs,
      nothingToScore: "Not enough to score: "
        + (updated.coverage.reason || "no measure has enough matched periods yet"),
      followers: followers.length,
      sent,
    };
  }

  const view = forEmail(updated);
  const subscribers = JSON.parse((await kvGet("subscribers")) || "{}");
  const followers = only || Object.entries(subscribers)
    .filter(([, v]) => (v.tickers || []).includes(ticker))
    .map(([email]) => email);

  let sent = 0;
  for (const email of followers) {
    // One email per recipient, never a shared To: line.
    const unsub = SITE + "/unsubscribe?e=" + encodeURIComponent(email)
      + "&s=" + (await hmac(process.env.UNSUB_SECRET, email)) + "&p=guidance";
    const mail = renderEmail(
      { ...view, headline: headline(view.landed) },
      { unsubscribeUrl: unsub, postalAddress: process.env.POSTAL_ADDRESS }
    );
    await sendMail(email, withNote(mail), unsub);
    sent += 1;
  }

  if (!only) await markSent(ticker, current.accession);
  return {
    ticker,
    release: current.accession,
    filed: current.filed,
    newPairs,
    revisions: movedRevisions.length,
    pass,
    followers: followers.length,
    sent,
  };
}

/* The email for this release has gone to the followers. Kept 60 days. */
async function markSent(ticker, accession) {
  try { await kvPut("sent:" + ticker + ":" + accession, new Date().toISOString()); }
  catch (e) { console.error(ticker + ": the sent mark could not be written - " + e.message); }
}

async function releaseHeld(ticker) {
  const review = JSON.parse((await kvGet("review:" + ticker)) || "null");
  if (!review || review.done) return { ticker, skipped: "Nothing held for review." };
  const record = JSON.parse((await kvGet("record:" + ticker)) || "null");
  if (!record) return { ticker, skipped: "No record." };
  const { cik, name } = await resolveCik(env, ticker);
  const current = { accession: review.accession, filed: review.filed };
  const res = await deliver({
    ticker, cik, name, current, updated: record,
    movedRevisions: (record.revisions || []).filter((r) => r.release === current.accession),
    newPairs: (record.pairs || []).filter((p) => p.comparable && p.answeredBy === current.accession).length,
    note: null, prefix: "", pass: "released after review",
  });
  await kvPut("review:" + ticker, JSON.stringify({ ...review, done: true, releasedAt: new Date().toISOString() }));
  return res;
}

async function main() {
  // Flags come off first. Without this, --test is parsed as a ticker called
  // "--TEST" and the run fails looking for a record for it.
  const args = process.argv.slice(2);
  // A sample: the stored scorecard, sent at once to one new subscriber. Reads KV, writes nothing, like --test.
  const isSample = Boolean(process.env.SAMPLE_TO);
  const isTest = args.includes("--test") || isSample;
  const isRelease = args.includes("--release");
  const positional = args.filter((a) => !a.startsWith("--"));

  // A test run reads KV and posts an email. It does not touch EDGAR or the
  // model, so it must not demand keys for either - a missing DEEPSEEK_API_KEY
  // failing a render-only run would be a lie about what went wrong.
  const required = isTest || isRelease
    ? {
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: CF_TOKEN,
        KV_NAMESPACE_ID: KV_ID, RESEND_API_KEY: process.env.RESEND_API_KEY,
        UNSUB_SECRET: process.env.UNSUB_SECRET, ...(isTest ? (isSample ? {} : { TEST_EMAIL: process.env.TEST_EMAIL }) : { SEC_USER_AGENT: env.SEC_USER_AGENT }),
      }
    : {
        SEC_USER_AGENT: env.SEC_USER_AGENT, DEEPSEEK_API_KEY: env.DEEPSEEK_API_KEY,
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: CF_TOKEN,
        KV_NAMESPACE_ID: KV_ID, RESEND_API_KEY: process.env.RESEND_API_KEY,
        UNSUB_SECRET: process.env.UNSUB_SECRET,
      };

  for (const [name, value] of Object.entries(required)) {
    if (!value) throw new Error(name + " is not set.");
  }

  const tickers = String(positional.join(",") || "")
    .split(",").map((t) => t.trim().toUpperCase()).filter(Boolean);
  if (!tickers.length) throw new Error("Name at least one ticker.");

  const results = [];
  let failures = 0;

  for (const ticker of tickers) {
    try {
      const r = isTest
        ? await testSend(ticker, isSample ? process.env.SAMPLE_TO : process.env.TEST_EMAIL, isSample)
        : isRelease ? await releaseHeld(ticker) : await handle(ticker);
      results.push(r);
      console.log(JSON.stringify(r));
    } catch (e) {
      failures += 1;
      results.push({ ticker, error: e.message });
      console.error(ticker + " FAILED: " + e.message);
    }
  }

  // The summary says plainly which kind of run this was. A test run that read
  // like a live one is how someone concludes the product sent something it
  // did not.
  const lines = isTest
    ? ["## Test send - rendered from the stored record, nothing written, nothing scored", "",
       "| ticker | record built | to | sent |", "|---|---|---|---|"]
    : ["## Live send", "", "| ticker | release | pairs | revisions | sent |", "|---|---|---|---|---|"];

  for (const r of results) {
    if (r.error) {
      lines.push(isTest
        ? "| " + r.ticker + " | FAILED | | " + r.error + " |"
        : "| " + r.ticker + " | FAILED | | | " + r.error + " |");
    } else if (r.skipped) {
      lines.push("| " + r.ticker + " | " + r.skipped + " | | | |");
    } else if (isTest) {
      lines.push("| " + r.ticker + " | " + r.builtAt + " | " + r.to + " | " + r.sent + " |");
    } else {
      lines.push("| " + r.ticker + " | " + r.filed + " | " + r.newPairs + " | " + r.revisions + " | " + r.sent + " |");
    }
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import("node:fs/promises");
    await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
  }

  // A run where everything failed must not look like a run that worked.
  if (failures === tickers.length) throw new Error("Every ticker failed.");
}

main().catch((e) => { console.error(e); process.exit(1); });
