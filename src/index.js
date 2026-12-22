/**
 * Worker entry point.
 *
 * /api/facts?ticker=M       every XBRL fact this tool can use, for one company
 * /api/releases?ticker=M    the earnings 8-Ks, newest first, no model called
 * /api/guidance?ticker=M    guidance read out of ONE release
 * /api/actuals?ticker=M     guides from the PREVIOUS release, the figures this
 *                           release reports against them, and which of those
 *                           pairs refer to the same period
 * /api/period?ticker=M      the period normaliser, over phrasings this product
 *                           has actually met. No model, no cost.
 * /api/text?ticker=M        the release as the extractor sees it. No model.
 * /api/records              every stored record, and when each was built
 * /api/record?ticker=M      one stored record, as a subscriber would see it
 * /api/preview?ticker=M     the email itself, rendered. Nothing is sent.
 * /api/signup               POST an address and tickers; sends a confirmation link
 * /confirm?t=               the click that actually subscribes someone
 * /unsubscribe?e=&s=        a signed link, confirmed on a page before removing
 * /__health?key=             what the Worker can see, for when it goes quiet
 * /api/check?tickers=M,WMT  the whole battery across several companies at once
 * /sec?url=...              host-locked EDGAR proxy, for the browser
 *
 * Nothing is scored or stored yet.
 */

import { connector, CONNECTOR_PATH } from "./connector.js";
import { WorkerEntrypoint } from "cloudflare:workers";
import { proxy, json, secJson } from "./sec.js";
import { factsFor, resolveCik, companyCalendar } from "./xbrl.js";
import { earningsReleases, guidanceFrom, readFiling, refineCalendar } from "./guidance.js";
import { requestsFrom, actualsFrom } from "./actuals.js";
import { resolvePeriod, samePeriod } from "./period.js";
import { scoreAll } from "./score.js";
import { pairUp } from "./pairing.js";
import { revisionsBetween } from "./revisions.js";
import { releaseText } from "./text.js";
import { readRecord, listRecords, forEmail, headline } from "./records.js";
import { GCC_CODES, GCC_SAUDI_BLOCKED, gccLabel } from "./gcc_codes.js";
import { renderEmail } from "./email.js";
import {
  cleanEmail, cleanTickers, hold, confirm, usedConfirmation, pendingConfirmation, remove, readList, watchedTickers, watchedByProduct, cleanProducts, PRODUCTS, PRODUCT_NAMES, MAX_COMPANIES,
  confirmUrl, unsubscribeUrl, send, confirmationEmail, signatureValid, page,
} from "./subscribers.js";

/**
 * Period phrasings seen so far, kept as a fixture.
 *
 * Every one is real, copied from output this product has produced for Macy's,
 * Broadcom, Walmart, Delta, United and Honeywell. Keeping them here means the
 * normaliser can be re-checked against the whole set after any change, in one
 * request, without spending a model call.
 */
const PERIOD_FIXTURES = [
  { text: "full year 2026", direction: "future" },
  { text: "Fiscal 2026", direction: "future" },
  { text: "FY27", direction: "future" },
  { text: "Q3 FY27", direction: "future" },
  { text: "3Q26", direction: "future" },
  { text: "fourth quarter of fiscal year 2026", direction: "future" },
  { text: "third quarter", direction: "future" },
  { text: "full year", direction: "future" },
  { text: "second quarter fiscal 2027", direction: "future" },
  { text: "the June quarter", direction: "future" },

  { text: "13 Weeks Ended May 2, 2026", direction: "past" },
  { text: "first quarter 2026", direction: "past" },
  { text: "three months ended June 30, 2026", direction: "past" },
  { text: "second quarter", direction: "past" },
  { text: "Three Months Ended July 31, 2026", direction: "past" },
  { text: "June quarter 2026", direction: "past" },
  { text: "March quarter", direction: "past" },

  // Should all decline, and say why.
  { text: "26 Weeks Ended August 1, 2026", direction: "past" },
  { text: "six months ended June 30, 2026", direction: "past" },
  { text: "second half", direction: "future" },
  { text: "May 2, 2026", direction: "past" },
  { text: "$21.5 billion to $21.75 billion", direction: "future" },
];

/* pairUp lives in src/pairing.js and is imported. This file carried its own
   copy, matching a guide to an actual by name alone, and every pairing fix
   made in the shared file stopped at the boundary. One definition. */

/** One company, end to end, reduced to what is worth reading. */
async function checkOne(env, ticker, full) {
  const { cik, name } = await resolveCik(env, ticker);
  const releases = await earningsReleases(env, cik, 12);
  if (releases.length < 2) {
    return { ticker, company: name, error: "Fewer than two earnings releases found." };
  }

  const current = releases[0];
  const prior = releases[1];

  const startingCalendar = await companyCalendar(env, cik);

  // Free part: which exhibits, which convention, and whether the text is clean.
  const filing = await readFiling(env, cik, current.accession);
  const calendar = refineCalendar(startingCalendar, filing.text);
  const mojibake = /[\u00C2\u00C3][\u0080-\u00BF\u2019\u201C\u201D\u2022\u2014\u2122]/.test(filing.text);

  const summary = {
    ticker,
    company: name,
    fiscalYearEnd: calendar.meta.fiscalYearEnd,
    convention: calendar.meta.labelConvention,
    conventionFrom: calendar.meta.conventionFrom,
    conventionChangedByText: Boolean(calendar.meta.conventionWas),
    exhibitsRead: filing.files.map((f) => f.file),
    textChars: filing.chars,
    mojibakeDetected: mojibake,
    releases: releases.length,
    mergedAsOneEvent: (releases.mergedFilings || []).length,
  };

  if (!full) return summary;

  const priorGuidance = await guidanceFrom(env, cik, prior, startingCalendar);
  // The calendar goes with the guides, as it does in the backfill and the live
  // send. Without it the request never learns that Delta calls its second
  // quarter the June quarter, and this diagnostic shows a request the backfill
  // no longer sends - which is worse than no diagnostic.
  const requests = requestsFrom(priorGuidance.guides, calendar);

  if (!requests.length) {
    const onlyNew = await guidanceFrom(env, cik, current, calendar);
    const firstMoved = revisionsBetween(priorGuidance.guides, onlyNew.guides);
    return {
      ...summary,
      guides: priorGuidance.guides.length,
      requested: 0,
      comparable: 0,
      rejections: {},
      moved: firstMoved.tally,
      revisions: firstMoved.revisions.map((r) => r.summary),
    };
  }

  const result = await actualsFrom(env, cik, current, requests, priorGuidance.calendar || calendar);
  const scored = scoreAll(pairUp(priorGuidance.guides, result.actuals));
  const pairs = scored.pairs;

  const currentGuidance = await guidanceFrom(env, cik, current, priorGuidance.calendar || calendar);
  const moved = revisionsBetween(priorGuidance.guides, currentGuidance.guides, {
    reportedPeriods: result.actuals.map((a) => a.period).filter(Boolean),
  });

  const rejections = {};
  for (const p of pairs) {
    if (p.comparable) continue;
    const reason = String(p.why || "unknown").replace(/\b20\d\d(FY|Q[1-4])\b/g, "<period>");
    rejections[reason] = (rejections[reason] || 0) + 1;
  }

  return {
    ...summary,
    guides: priorGuidance.guides.length,
    guarded: priorGuidance.guarded,
    unresolvedGuidePeriods: priorGuidance.unresolvedPeriods,
    requested: result.requested,
    found: result.found,
    basisMismatches: result.basisMismatches,
    comparable: pairs.filter((p) => p.comparable).length,
    landed: scored.tally,
    rejections,
    comparablePairs: pairs.filter((p) => p.comparable).map((p) => ({
      metric: p.metric_as_written,
      period: p.guide_period,
      guide: p.guide,
      actual: p.actual,
      unit: p.unit,
      position: p.score ? p.score.position : null,
      summary: p.score ? p.score.summary : null,
    })),
    moved: moved.tally,
    revisions: moved.revisions.map((r) => r.summary),
  };
}

/**
 * Ticker -> CIK for just the tickers being watched, remembered in KV.
 *
 * WHY: the poll used to read and parse the whole "tickers:cik" table - every
 * listed US company - on every run, once a minute, to look up the handful of
 * tickers anyone follows. On the free plan a Worker run gets about 10ms of
 * CPU, and parsing that table is most of it; Cloudflare was sending a daily
 * warning that the account's Workers were running over.
 *
 * The answer only changes when the watch list does, so it is worked out once
 * and kept under "watch:ciks", with the list it was built for. Any change to
 * the list (a confirm, an unsubscribe) rebuilds it on the next poll. It also
 * expires after a week, which picks up refreshes of the full table.
 */
const WATCH_CIKS_KEY = "watch:ciks";
const WATCH_CIKS_TTL = 7 * 24 * 60 * 60;

async function watchedCiks(env, watching) {
  const sig = [...watching].sort().join(",");
  try {
    const cached = await env.CACHE.get(WATCH_CIKS_KEY, "json");
    if (cached && cached.sig === sig && cached.map) return cached.map;
  } catch { /* rebuild below */ }

  const all = await env.CACHE.get("tickers:cik", "json");
  if (!all) return null;
  const map = {};
  for (const t of watching) if (all[t]) map[t] = all[t];
  try {
    await env.CACHE.put(WATCH_CIKS_KEY, JSON.stringify({ sig, map }), { expirationTtl: WATCH_CIKS_TTL });
  } catch { /* an optimisation, never a requirement */ }
  return map;
}

/**
 * The poll.
 *
 * EDGAR's "current filings" feed, every minute, filtered to 8-Ks. Anything
 * from a ticker somebody follows fires a repository_dispatch, and GitHub
 * Actions does the reading and sending - the same split as the other product,
 * because the Worker cannot do twenty model calls and Actions cannot poll
 * every minute for free.
 *
 * A filing stays in the feed for hours, so each accession is remembered for an
 * hour after dispatch. Without that guard the other product billed a full
 * minute of Actions every minute to rediscover nothing.
 */
async function poll(env) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) return;

  const byProduct = await watchedByProduct(env);
  // GCC Watch's Saudi codes are not EDGAR tickers: the 8-K poller leaves them out.
  delete byProduct.gcc;
  const watching = Array.from(new Set(Object.values(byProduct).flat()));
  if (!watching.length) return;

  const feed = "https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=8-K"
    + "&company=&dateb=&owner=include&count=100&output=atom&t=" + Date.now();

  const r = await fetch(feed, {
    headers: { "User-Agent": env.SEC_USER_AGENT, Accept: "application/atom+xml" },
    cf: { cacheTtl: 0 },
  });
  if (!r.ok) return pollProblem(env, "EDGAR feed answered " + r.status);

  const xml = await r.text();

  // Map the tickers being watched to the CIKs the feed carries.
  const ciks = await watchedCiks(env, watching);
  if (!ciks) return pollProblem(env, "tickers:cik is missing from KV - run the tickers workflow");

  const wanted = new Map();
  for (const t of watching) if (ciks[t]) wanted.set(String(Number(ciks[t])), t);

  /* Each filing is acted on once. A ticker used to be let through again every hour while its 8-K stayed in the
     feed: on 13 Nov 2026 one META 8-K that was not an earnings release started a run every hour for ten hours.
     Now the feed's filings (accession numbers) are remembered for three days, per product; only a filing not
     seen before starts a run. A ticker whose email is held for its outlook (below) still goes through. */
  const hits = new Set();
  const filings = new Map(); // ticker -> accession numbers in the feed
  for (const f of feedFilings(xml)) {
    const t = wanted.get(f.cik);
    if (!t) continue;
    hits.add(t);
    if (!filings.has(t)) filings.set(t, new Set());
    if (f.acc) filings.get(t).add(f.acc);
  }
  // Tickers with no filing new to this product; the accession numbers to mark once its dispatch is accepted.
  const unseen = async (product, ticker) => {
    const accs = Array.from(filings.get(ticker) || []);
    if (!accs.length) return { fresh: true, accs };
    const left = [];
    for (const acc of accs) if (!(await env.CACHE.get(product + ":seen:" + acc))) left.push(acc);
    return { fresh: left.length > 0, accs: left };
  };
  const markSeen = async (product, accs) => {
    for (const acc of accs) await env.CACHE.put(product + ":seen:" + acc, "1", { expirationTtl: 3 * 86400 });
  };
  const heldOver = new Set();
  /* A held email whose outlook never came. send.mjs holds the email of a
     company that files its outlook later the same day (JPMorgan) and lists
     it in awaiting:index; after six hours the send is started anyway, and it
     sends the results it has. Six hours plus a minute, so the send script's
     own clock agrees the hold is over. */
  let held = {};
  try {
    held = JSON.parse((await env.CACHE.get("awaiting:index")) || "{}") || {};
    for (const [t, at] of Object.entries(held)) {
      if (watching.includes(t) && Date.now() - Date.parse(at) > (6 * 60 + 1) * 60 * 1000) { hits.add(t); heldOver.add(t); }
    }
  } catch (e) {
    // A broken index must not stop the poller; the next filing still dispatches.
  }

  if (!hits.size) return;

  /* THE SHARED WATCHER. One poll, two products. A ticker followed on Release
     Watch starts its own run, in this repository's Actions (public, so the
     minutes are free), with its own one-hour mark; the Guidance Scorecard
     dispatch below is unchanged. Neither waits for the other. */
  const earningsWanted = new Set(byProduct.earnings || []);
  const rw = [], rwAccs = [];
  for (const ticker of hits) {
    if (!earningsWanted.has(ticker) || (await env.CACHE.get("rw:dispatched:" + ticker))) continue;
    const u = heldOver.has(ticker) ? { fresh: true, accs: [] } : await unseen("rw", ticker);
    if (!u.fresh) continue;
    rw.push(ticker); rwAccs.push(...u.accs);
  }
  if (rw.length) {
    const d = await fetch("https://api.github.com/repos/" + env.GITHUB_REPO + "/dispatches", {
      method: "POST",
      headers: { Authorization: "Bearer " + env.GITHUB_TOKEN, Accept: "application/vnd.github+json", "User-Agent": "guidance-scorecard", "Content-Type": "application/json" },
      body: JSON.stringify({ event_type: "release-watch", client_payload: { tickers: rw.join(",") } }),
    });
    if (!d.ok) await pollProblem(env, "GitHub refused the Release Watch dispatch for " + rw.join(",") + ": " + d.status);
    else {
      for (const ticker of rw) await env.CACHE.put("rw:dispatched:" + ticker, String(Date.now()), { expirationTtl: 3600 });
      await markSeen("rw", rwAccs);
      await env.CACHE.put("poll:lastEarnings", new Date().toISOString() + " dispatched " + rw.join(","));
    }
  }
  const guidanceWanted = new Set(byProduct.guidance || []);
  for (const t of Array.from(hits)) if (!guidanceWanted.has(t)) hits.delete(t);
  if (!hits.size) return;

  const fresh = [], gsAccs = [];
  for (const ticker of Array.from(hits)) {
    if (heldOver.has(ticker) || held[ticker]) continue;
    const u = await unseen("gs", ticker);
    if (!u.fresh) hits.delete(ticker);
    else gsAccs.push(...u.accs);
  }
  for (const ticker of hits) {
    const seen = await env.CACHE.get("dispatched:" + ticker);
    /* A company whose email is held for its outlook filing is let through
       after ten minutes, not an hour: the outlook can be filed soon after the
       release, and a busy hour pushes it out of the 100-filing feed before
       the hour's mark expires - and the email would then go without it. */
    if (seen && held[ticker]) {
      const at = Number(seen);
      if (Number.isFinite(at) && Date.now() - at > 10 * 60 * 1000) { fresh.push(ticker); continue; }
    }
    if (seen) continue;
    fresh.push(ticker);
  }
  if (!fresh.length) return;

  // Marked as sent only once GitHub has ACCEPTED the dispatch. It used to be
  // marked first and the answer never read, so a refused dispatch left the
  // ticker silenced for an hour with nothing anywhere saying why.
  const d = await fetch("https://api.github.com/repos/" + env.GITHUB_REPO + "/dispatches", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + env.GITHUB_TOKEN,
      Accept: "application/vnd.github+json",
      "User-Agent": "guidance-scorecard",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ event_type: "earnings-release", client_payload: { tickers: fresh.join(",") } }),
  });
  if (!d.ok) {
    return pollProblem(env, "GitHub refused the dispatch for " + fresh.join(",") + ": " + d.status + " "
      + (await d.text().catch(() => "")).slice(0, 200));
  }
  for (const ticker of fresh) {
    await env.CACHE.put("dispatched:" + ticker, String(Date.now()), { expirationTtl: 3600 });
  }
  await markSeen("gs", gsAccs);

  await env.CACHE.put("poll:last", new Date().toISOString() + " dispatched " + fresh.join(","));
}

/**
 * Every CIK in EDGAR's current-filings feed.
 *
 * THE BUG THIS REPLACES. The poller looked for "CIK=1234" - the form the
 * feed's HTML page uses in its links. The Atom version this Worker asks for
 * never writes that: it names the filer as "Carnival Corp Ltd. (0000815097)"
 * in each title and links to ".../edgar/data/815097/...". So no filing ever
 * matched, nothing was ever dispatched - poll:last was still empty when
 * Carnival filed its results on 29 September 2026 - and no email went out.
 * All three forms are read now, so a change in the feed's layout in one place
 * does not silence it again.
 */
/** The feed's filings: { cik, acc } per entry (acc is the accession number, "0001125345-26-000077"). */
export function feedFilings(xml) {
  const out = [];
  for (const e of String(xml || "").split(/<entry>/i).slice(1)) {
    const cik = (/\/edgar\/data\/(\d+)\//.exec(e) || /\((\d{10})\)/.exec(e) || [])[1];
    const acc = (/accession-number=(\d{10}-\d{2}-\d{6})/.exec(e) || /AccNo:(?:&lt;\/b&gt;|<\/b>)?\s*(\d{10}-\d{2}-\d{6})/.exec(e) || [])[1];
    if (cik) out.push({ cik: String(Number(cik)), acc: acc || null });
  }
  return out;
}

export function feedCiks(xml) {
  const out = new Set();
  const text = String(xml || "");
  for (const m of text.matchAll(/CIK=(\d+)/gi)) out.add(String(Number(m[1])));
  for (const m of text.matchAll(/\((\d{10})\)/g)) out.add(String(Number(m[1])));
  for (const m of text.matchAll(/\/edgar\/data\/(\d+)\//g)) out.add(String(Number(m[1])));
  return out;
}

/**
 * A poll that could not do its job, written where /__health shows it.
 *
 * At most one write an hour per problem: the poll runs every minute, and the
 * free plan allows a thousand KV writes a day.
 */
/* GCC Watch's check for new Gulf results, started from here every two hours (at :17 past even UTC hours).
   GitHub's own schedule for it ran only 3-4 times a day instead of 12 (Nov 2026): scheduled jobs on the free
   tier are delayed or dropped when GitHub is busy, so results reached subscribers up to 8 hours late. This
   minute cron is reliable; the GitHub schedule stays as a backup, and a second run in the same hour sends
   nothing twice (each filing is recorded as sent). */
async function gccTick(env, at) {
  const t = new Date(at || Date.now());
  if (t.getUTCMinutes() !== 17 || t.getUTCHours() % 2 !== 0) return;
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) return;
  try {
    const byProduct = await watchedByProduct(env);
    if (!(byProduct.gcc || []).length) return;
    const r = await fetch("https://api.github.com/repos/" + env.GITHUB_REPO + "/dispatches", {
      method: "POST",
      headers: { Authorization: "Bearer " + env.GITHUB_TOKEN, Accept: "application/vnd.github+json", "User-Agent": "guidance-scorecard", "Content-Type": "application/json" },
      body: JSON.stringify({ event_type: "gcc-check", client_payload: {} }),
    });
    if (!r.ok) await pollProblem(env, "GCC check could not be started: GitHub answered " + r.status);
  } catch (e) { await pollProblem(env, "GCC check could not be started: " + e.message); }
}

async function pollProblem(env, message) {
  try {
    const held = await env.CACHE.get("poll:problem");
    if (held && held.indexOf(message) !== -1) return;
    await env.CACHE.put("poll:problem", new Date().toISOString() + " " + message, { expirationTtl: 3600 });
  } catch { /* the health page will simply show nothing */ }
}

/* ------------------------------------------------------------------
 * New companies on request
 *
 * Someone signs up for a ticker nobody has asked for before. Once they
 * confirm, the backfill is started for it in GitHub Actions, and when it
 * finishes scripts/notify.mjs tells everyone following it whether the company
 * puts enough numeric guidance in its releases to score.
 *
 * Started on CONFIRMATION, not signup, so a typo or a bot costs nothing.
 * Not capped: see the note below.
 * ------------------------------------------------------------------ */

/* No cap on tickers per signup and none on new companies a day (removed 30
   Sep 2026, at the owner's request, to add companies faster for testing).
   The human check (Turnstile) is the guard now. The cost of a new company is
   about thirty paid model questions, once. */

/**
 * Cloudflare Turnstile: is this a person?
 *
 * Every signup sends an email to the address typed in, so an unprotected form
 * is a way for a bot to make this domain send mail to anyone - which ruins
 * the sending reputation the product depends on, and costs a backfill per
 * made-up request.
 *
 * Until TURNSTILE_SECRET is set the check is skipped, so deploying this
 * before the keys exist does not lock everyone out. Once it is set, a signup
 * without a valid token is refused, and so is one Cloudflare cannot verify -
 * failing closed, because failing open is exactly what a bot would exploit.
 */
async function passedTurnstile(env, token, ip) {
  if (!env.TURNSTILE_SECRET) return { ok: true, skipped: true };
  if (!token) return { ok: false, error: "Please complete the check above the button, then try again." };
  try {
    const form = new FormData();
    // Trimmed: a pasted secret often carries a trailing newline or space.
    form.append("secret", String(env.TURNSTILE_SECRET).trim());
    form.append("response", String(token));
    if (ip) form.append("remoteip", ip);
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const d = await r.json();
    if (d.success) return { ok: true };
    // Cloudflare's own reason, so a wrong key is told apart from a failed check:
    // invalid-input-secret means TURNSTILE_SECRET is not this widget's secret.
    const why = (d["error-codes"] || []).join(", ");
    return { ok: false, error: "The check did not go through. Please try it again." + (why ? " (" + why + ")" : "") };
  } catch {
    return { ok: false, error: "The check could not be confirmed just now. Please try again in a moment." };
  }
}
// How long a request blocks another for the same ticker. Long enough to
// cover a backfill that is queued or running; a finished one leaves a record,
// and a ticker with a record is never requested again.
const REQUEST_HOLD = 6 * 60 * 60;

async function requestBackfill(env, tickers) {
  const out = { started: [], alreadyUnderway: [], overLimit: [], failed: [] };
  if (!tickers.length) return out;

  const day = "backfills:" + new Date().toISOString().slice(0, 10);
  const used = parseInt((await env.CACHE.get(day)) || "0", 10) || 0;

  const go = [];
  for (const t of tickers) {
    if (await env.CACHE.get("requested:" + t)) out.alreadyUnderway.push(t);
    else go.push(t);
  }
  if (!go.length) return out;

  const r = await fetch("https://api.github.com/repos/" + env.GITHUB_REPO + "/dispatches", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + env.GITHUB_TOKEN,
      Accept: "application/vnd.github+json",
      "User-Agent": "guidance-scorecard",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ event_type: "backfill-request", client_payload: { tickers: go.join(",") } }),
  });

  if (!r.ok) {
    out.failed = go;
    return out;
  }

  for (const t of go) await env.CACHE.put("requested:" + t, new Date().toISOString(), { expirationTtl: REQUEST_HOLD });
  await env.CACHE.put(day, String(used + go.length), { expirationTtl: 2 * 24 * 60 * 60 });
  out.started = go;
  return out;
}

/**
 * Samples, at once, after a confirmation.
 *
 * Someone who follows a company may wait months for its next filing, so each
 * confirmed signup is sent the email each product would have sent for the
 * company's latest filing, marked as a sample - for ONE company, chosen at
 * confirm for the most products it can show, so six emails at most.
 *
 * Only after the address is confirmed, so a form cannot be used to send them
 * to strangers. At most SAMPLE_DAILY a day across the site and two tickers
 * per product per confirmation, so cost stays bounded.
 */
const SAMPLE_DAILY = 50;
async function requestSamples(env, email, earnings, guidance, filings = []) {
  // Filing Watch briefings are the heaviest to build, so two at most.
  // Two companies per product (the confirm step picks them): six emails at most. Owner, 16 Nov 2026: one
  // company was too little to judge the product by.
  const want = { earnings: earnings.slice(0, 2), guidance: guidance.slice(0, 2), filings: filings.slice(0, 2) };
  const n = want.earnings.length + want.guidance.length + want.filings.length;
  if (!n || !env.GITHUB_TOKEN) return { sent: 0 };
  const day = "samples:" + new Date().toISOString().slice(0, 10);
  const used = parseInt((await env.CACHE.get(day)) || "0", 10) || 0;
  if (used + n > SAMPLE_DAILY) return { sent: 0, overLimit: true };
  const r = await fetch("https://api.github.com/repos/" + env.GITHUB_REPO + "/dispatches", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.GITHUB_TOKEN, Accept: "application/vnd.github+json", "User-Agent": "guidance-scorecard", "Content-Type": "application/json" },
    body: JSON.stringify({ event_type: "sample", client_payload: { email, earnings: want.earnings.join(","), guidance: want.guidance.join(","), filings: want.filings.join(",") } }),
  });
  if (!r.ok) return { sent: 0, failed: true };
  await env.CACHE.put(day, String(used + n), { expirationTtl: 2 * 24 * 60 * 60 });
  return { sent: n, ...want };
}

/**
 * For our own Workers only (a service binding; no web address reaches it). The Agent Red connector asks it to send
 * a sign-in code. The wording is fixed here, so a caller can choose the address and the code and nothing else.
 */
export class Mailer extends WorkerEntrypoint {
  /* To the owner's own public address only: how much of the AI budget is used. The caller gives the figures, not the words. */
  async budgetNote(used, budget, out) {
    const u = "$" + Number(used).toFixed(2), b = "$" + Math.round(Number(budget));
    if (!/^\$\d+\.\d\d$/.test(u) || !/^\$\d+$/.test(b)) throw new Error("Bad request");
    const lines = out
      ? ["Workflows and Agent Red have used " + u + " of the " + b + " AI budget, so new runs are now paused, on the site and in Claude. Visitors see \"paused for now\". The subscriber emails are not affected.", "To start them again, ask Claude to raise the budget."]
      : ["Workflows and Agent Red have used " + u + " of the " + b + " AI budget. At " + b + " new runs pause, on the site and in Claude. The subscriber emails are not affected.", "To keep them running, ask Claude to raise the budget."];
    const html = '<div style="background:#F4F1E8;padding:28px 0;"><div style="max-width:480px;margin:0 auto;padding:0 22px;font-family:Georgia,serif;color:#16281F;font-size:16px;line-height:1.6;"><div style="font-weight:bold;color:#0F5A3C;">Flows for Finance</div>' + lines.map((l) => '<p style="margin:18px 0 0;">' + l + "</p>").join("") + "</div></div>";
    await send(this.env, { to: "hello@flowsforfinance.com", subject: out ? "Flows for Finance: the AI budget is used up" : "Flows for Finance: " + u + " of the " + b + " AI budget is used", html, text: lines.join("\n\n"), from: "Flows for Finance", address: "hello@flowsforfinance.com" });
    return true;
  }
  async signInCode(to, code, minutes) {
    if (!/^\d{6}$/.test(String(code)) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(to))) throw new Error("Bad request");
    const m = Number(minutes) || 10;
    const text = ["Your Flows for Finance code is " + code + ".", "", "Type it into the page that asked for it. It works for " + m + " minutes.", "", "If you didn't ask for it, ignore this email; nobody can sign in without the code.", "", "Flows for Finance", "hello@flowsforfinance.com"].join("\n");
    const html = '<div style="background:#F4F1E8;padding:28px 0;"><div style="max-width:480px;margin:0 auto;padding:0 22px;font-family:Georgia,serif;color:#16281F;font-size:16px;line-height:1.6;">'
      + '<div style="font-weight:bold;color:#0F5A3C;">Flows for Finance</div><p style="margin:20px 0 8px;">Your sign-in code:</p>'
      + '<div style="font-family:ui-monospace,Menlo,monospace;font-size:32px;letter-spacing:.2em;margin:0 0 12px;">' + code + "</div>"
      + '<p style="margin:0 0 14px;">Type it into the page that asked for it. It works for ' + m + " minutes.</p>"
      + '<p style="margin:0;color:#5B7166;font-size:14px;">If you didn\'t ask for it, ignore this email; nobody can sign in without the code.</p></div></div>';
    await send(this.env, { to, subject: code + " is your Flows for Finance code", html, text, from: "Flows for Finance", address: "hello@flowsforfinance.com" });
    return true;
  }
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(poll(env));
    ctx.waitUntil(gccTick(env, event.scheduledTime));
  },

  async fetch(request, env, ctx) {
    return secured(await handle(request, env, ctx));
  },
};

/* Every page and answer goes out with these: https only, not shown inside another site, scripts only from here and
   the human check. */
const HEADERS = {
  "Strict-Transport-Security": "max-age=31536000", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin", "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://challenges.cloudflare.com; frame-ancestors 'none'; base-uri 'self'; object-src 'none'; upgrade-insecure-requests",
};
function secured(res) {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(HEADERS)) out.headers.set(k, v);
  return out;
}

/* For looking into something, not for visitors. Some of these call a paid AI model and they were open to anyone until
   22 Dec 2026, so they need the poll key, sent as the header "x-key" (or ?key=). */
const OWN_USE = new Set(["/sec", "/api/facts", "/api/releases", "/api/guidance", "/api/actuals", "/api/period", "/api/text", "/api/check", "/api/summary"]);

async function handle(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === CONNECTOR_PATH) return connector(request, env); // the Guidance Scorecard inside Claude
    if (OWN_USE.has(url.pathname) && (!env.POLL_KEY || (request.headers.get("x-key") || url.searchParams.get("key")) !== env.POLL_KEY)) return json({ error: "Not found." }, 404);

    // Everything lives on flowsforfinance.com (zahoorbhat.com redirects there). If the old guidance subdomain still
    // reaches this Worker, its pages answer "Not found"; links in emails
    // already sent (/api, /confirm, /unsubscribe) keep working.
    if (url.hostname !== "flowsforfinance.com" && url.hostname !== "zahoorbhat.com" && !url.hostname.endsWith(".workers.dev") && request.method === "GET"
        && !/^\/(?:api\/|confirm|unsubscribe|__health|sec$)/.test(url.pathname)) {
      return new Response("Not found.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }


    if (url.pathname === "/sec") {
      if (request.method !== "GET") return json({ error: "Use GET." }, 405);
      return proxy(request, env);
    }

    if (url.pathname === "/api/facts") {
      const ticker = url.searchParams.get("ticker");
      if (!ticker) return json({ error: "Add ?ticker=M" }, 400);
      try {
        const { cik, name } = await resolveCik(env, ticker);
        const { facts, meta } = await factsFor(env, cik);

        const byMetric = {};
        for (const rec of Object.values(facts)) {
          (byMetric[rec.metric] = byMetric[rec.metric] || []).push(rec);
        }
        for (const list of Object.values(byMetric)) {
          list.sort((a, b) => (a.period < b.period ? 1 : -1));
        }

        return json({
          ticker: ticker.toUpperCase(),
          company: name,
          cik,
          meta,
          metrics: Object.keys(byMetric).sort(),
          counts: Object.fromEntries(Object.entries(byMetric).map(([k, v]) => [k, v.length])),
          facts: byMetric,
        });
      } catch (e) {
        return json({ error: e.message }, 502);
      }
    }

    if (url.pathname === "/api/releases") {
      const ticker = url.searchParams.get("ticker");
      if (!ticker) return json({ error: "Add ?ticker=M" }, 400);
      try {
        const { cik, name } = await resolveCik(env, ticker);
        const releases = await earningsReleases(env, cik, 12);
        return json({
          ticker: ticker.toUpperCase(),
          company: name,
          cik,
          count: releases.length,
          mergedAsOneEvent: releases.mergedFilings || [],
          releases,
        });
      } catch (e) {
        return json({ error: e.message }, 502);
      }
    }

    if (url.pathname === "/api/guidance") {
      const ticker = url.searchParams.get("ticker");
      const wanted = url.searchParams.get("accession");
      if (!ticker) return json({ error: "Add ?ticker=M" }, 400);
      try {
        const { cik, name } = await resolveCik(env, ticker);
        const [releases, cal] = await Promise.all([
          earningsReleases(env, cik, 12),
          companyCalendar(env, cik),
        ]);
        if (!releases.length) throw new Error("No 8-K carrying item 2.02 found for " + ticker + ".");

        const release = wanted ? releases.find((r) => r.accession === wanted) : releases[0];
        if (!release) throw new Error("Accession " + wanted + " is not among the recent earnings releases.");

        const result = await guidanceFrom(env, cik, release, cal);
        return json({
          ticker: ticker.toUpperCase(),
          company: name,
          cik,
          calendar: (result.calendar || cal).meta,
          ...result,
        });
      } catch (e) {
        return json({ error: e.message }, 502);
      }
    }

    if (url.pathname === "/api/actuals") {
      const ticker = url.searchParams.get("ticker");
      const wantedCurrent = url.searchParams.get("accession");
      const wantedPrior = url.searchParams.get("prior");
      if (!ticker) return json({ error: "Add ?ticker=M" }, 400);

      try {
        const { cik, name } = await resolveCik(env, ticker);
        const [releases, startingCalendar] = await Promise.all([
          earningsReleases(env, cik, 12),
          companyCalendar(env, cik),
        ]);
        if (releases.length < 2) {
          throw new Error("Fewer than two earnings releases found for " + ticker + ", so there is nothing to pair.");
        }

        const currentIndex = wantedCurrent
          ? releases.findIndex((r) => r.accession === wantedCurrent)
          : 0;
        if (currentIndex < 0) {
          throw new Error("Accession " + wantedCurrent + " is not among the recent earnings releases.");
        }

        let prior;
        if (wantedPrior) {
          prior = releases.find((r) => r.accession === wantedPrior);
          if (!prior) throw new Error("Prior accession " + wantedPrior + " is not among the recent earnings releases.");
        } else {
          prior = releases[currentIndex + 1];
          if (!prior) throw new Error("No earlier release to score against.");
        }

        const current = releases[currentIndex];

        // Step one: what did they say they would do? This also settles the
        // fiscal convention from the release text, and the settled calendar is
        // what step two uses - both sides must label periods the same way.
        const priorGuidance = await guidanceFrom(env, cik, prior, startingCalendar);
        const calendar = priorGuidance.calendar || startingCalendar;
        const requests = requestsFrom(priorGuidance.guides, calendar);

        if (!requests.length) {
          return json({
            ticker: ticker.toUpperCase(),
            company: name,
            cik,
            calendar: calendar.meta,
            current: { accession: current.accession, filed: current.filed },
            prior: priorGuidance.release,
            note: "The previous release carried no numeric guidance, so there is nothing to look for in this one.",
            guides: priorGuidance.guides,
            requested: 0,
            found: 0,
            pairs: [],
            actuals: [],
          });
        }

        // Step two: what did they actually do?
        //
        // ?model=gemini reads this one release with Gemini instead of the
        // default, and changes nothing else - no setting, no stored record. It
        // exists so two models can be compared on the same filing, which is
        // the only comparison worth making.
        const modelParam = String(url.searchParams.get("model") || "").toLowerCase();
        const runEnv = modelParam ? { ...env, ACTUALS_MODEL: modelParam } : env;
        const result = await actualsFrom(runEnv, cik, current, requests, calendar);
        const scored = scoreAll(pairUp(priorGuidance.guides, result.actuals));
        const pairs = scored.pairs;

        // The current release's own guidance, which the live engine needs
        // anyway - the email carries what they guided next - and which is what
        // makes the revision path possible. For a full-year guider this is the
        // only finding available for three quarters out of four.
        const currentGuidance = await guidanceFrom(env, cik, current, calendar);
        const moved = revisionsBetween(priorGuidance.guides, currentGuidance.guides, {
          reportedPeriods: result.actuals.map((a) => a.period).filter(Boolean),
        });

        return json({
          ticker: ticker.toUpperCase(),
          company: name,
          cik,
          calendar: calendar.meta,
          prior: priorGuidance.release,
          guides: priorGuidance.guides,
          newGuides: currentGuidance.guides,
          comparable: pairs.filter((p) => p.comparable).length,
          notComparable: pairs.filter((p) => !p.comparable).length,
          landed: scored.tally,
          moved: moved.tally,
          revisions: moved.revisions,
          pairs,
          ...result,
        });
      } catch (e) {
        return json({ error: e.message }, 502);
      }
    }

    if (url.pathname === "/api/period") {
      const ticker = url.searchParams.get("ticker");
      const text = url.searchParams.get("text");
      const direction = url.searchParams.get("direction") || "past";
      const asOf = url.searchParams.get("asof");
      if (!ticker) return json({ error: "Add ?ticker=M" }, 400);

      try {
        const { cik, name } = await resolveCik(env, ticker);
        const startingCalendar = await companyCalendar(env, cik);
        const releases = await earningsReleases(env, cik, 1);
        const referenceDate = asOf || (releases.length ? releases[0].filed : null);

        // The convention is settled against the latest release, the same way
        // the extractors settle it, so this reports what they would use.
        let cal = startingCalendar;
        if (releases.length) {
          const filing = await readFiling(env, cik, releases[0].accession);
          cal = refineCalendar(startingCalendar, filing.text);
        }

        const cases = text ? [{ text, direction }] : PERIOD_FIXTURES;
        const results = cases.map((c) => {
          const r = resolvePeriod(c.text, cal, { referenceDate, direction: c.direction });
          return { text: c.text, direction: c.direction, period: r.period, how: r.how || null, why: r.why || null };
        });

        return json({
          ticker: ticker.toUpperCase(),
          company: name,
          cik,
          calendar: cal.meta,
          referenceDate,
          resolved: results.filter((r) => r.period).length,
          declined: results.filter((r) => !r.period).length,
          results,
        });
      } catch (e) {
        return json({ error: e.message }, 502);
      }
    }

    if (url.pathname === "/api/text") {
      const ticker = url.searchParams.get("ticker");
      const wanted = url.searchParams.get("accession");
      if (!ticker) return json({ error: "Add ?ticker=M" }, 400);

      try {
        const { cik, name } = await resolveCik(env, ticker);
        const releases = await earningsReleases(env, cik, 12);
        if (!releases.length) throw new Error("No 8-K carrying item 2.02 found for " + ticker + ".");

        const release = wanted ? releases.find((r) => r.accession === wanted) : releases[0];
        if (!release) throw new Error("Accession " + wanted + " is not among the recent earnings releases.");

        const result = await releaseText(env, cik, release.accession, {
          grep: url.searchParams.get("grep"),
          from: url.searchParams.get("from"),
          to: url.searchParams.get("to"),
        });

        return json({
          ticker: ticker.toUpperCase(),
          company: name,
          cik,
          release: { accession: release.accession, filed: release.filed, items: release.items },
          ...result,
        });
      } catch (e) {
        return json({ error: e.message }, 502);
      }
    }

    /**
     * Several companies, one request.
     *
     * Built because each round of fixing was costing six separate URLs and six
     * pastes, and a round that only covers three companies hides whatever the
     * other three would have shown.
     *
     * Free by default: exhibits, fiscal convention, encoding. Add &full=1 to
     * run the extractions too - two model calls per company, so keep the list
     * short. Rejection reasons are grouped with the period labels removed, so
     * ten different pairs failing for one reason read as one line.
     */
    if (url.pathname === "/api/check") {
      const list = String(url.searchParams.get("tickers") || "")
        .split(",")
        .map((t) => t.trim().toUpperCase())
        .filter(Boolean)
        .slice(0, 6);

      if (!list.length) return json({ error: "Add ?tickers=M,WMT,AVGO" }, 400);

      const full = url.searchParams.get("full") === "1";
      const results = [];

      for (const ticker of list) {
        try {
          results.push(await checkOne(env, ticker, full));
        } catch (e) {
          results.push({ ticker, error: e.message });
        }
      }

      return json({
        checked: results.length,
        mode: full ? "full - extractions run, two model calls per company" : "free - no model calls",
        results,
      });
    }

    /**
     * What has been stored, and when.
     *
     * The first thing to check after a backfill. A KV upload that silently did
     * nothing looks exactly like one that worked, and that question has cost
     * hours on the other product.
     */
    /**
     * The last backfill's summary, as plain text.
     *
     * Copying the job summary off a phone screen took several messages a run,
     * and the "Copy the whole summary" button did not work there. The backfill
     * now stores the same text in KV; this returns it, with a no-store header
     * so nothing in between serves yesterday's run. Nothing private in it:
     * company names, pair counts and the scored lines the emails show anyway.
     */
    /**
     * Every SEC ticker with its company name, for search-as-you-type on the
     * signup form. Read once per visitor and filtered in the browser, so typing
     * costs nothing. Written monthly by scripts/tickers.mjs.
     */
    /*
     * The public half of the human check. The site key is not a secret - it
     * is meant to sit in the page - but keeping it in the Worker's settings
     * means the page never has to be edited to change it.
     */
    if (url.pathname === "/api/turnstile") {
      // The widget "zahoorbhat subscribe" (hostnames flowsforfinance.com and zahoorbhat.com). Public by
      // design; written here so an old dashboard value cannot shadow it. The
      // matching TURNSTILE_SECRET is a Worker secret.
      return json({ siteKey: "0x4AAAAAAFWRt2FlczxmLL3x" });
    }

    if (url.pathname === "/api/tickers") {
      const list = await env.CACHE.get("tickers:names", { cacheTtl: 3600 });
      return new Response(list || "[]", {
        status: list ? 200 : 503,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": list ? "public, max-age=86400" : "no-store",
        },
      });
    }

    if (url.pathname === "/api/summary") {
      const text = await env.CACHE.get("summary:latest");
      return new Response(text || "No summary stored yet. Run the backfill once.", {
        status: text ? 200 : 404,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    if (url.pathname === "/api/records") {
      try {
        return json(await listRecords(env));
      } catch (e) {
        return json({ error: e.message }, 502);
      }
    }

    /**
     * One company's record, as a subscriber would see it.
     *
     * A single KV read. Nothing is extracted, nothing is scored, no filing is
     * fetched - all of that happened in Actions, which is the whole reason the
     * old version's five-minute wait is gone.
     *
     * ?full=1 returns the stored record untouched, including the pairs held
     * back for review and the reasons every refused pair was refused. That is
     * the version for looking into something, not the version to send.
     */
    if (url.pathname === "/api/record") {
      const ticker = url.searchParams.get("ticker");
      if (!ticker) return json({ error: "Add ?ticker=M" }, 400);

      try {
        const record = await readRecord(env, ticker);
        if (!record) {
          return json({
            error: "No record stored for " + ticker.toUpperCase() + "."
              + " Run the backfill workflow for it.",
          }, 404);
        }

        if (url.searchParams.get("full") === "1") return json(record);

        const shown = forEmail(record);
        return json({ ...shown, headline: headline(shown.landed) });
      } catch (e) {
        return json({ error: e.message }, 502);
      }
    }

    /**
     * The email, rendered but not sent.
     *
     * Opens in a browser as the subscriber would see it. &format=text returns
     * the plain-text half, which is what most mail clients on a phone will
     * actually show and is the version worth reading critically.
     *
     * Nothing is sent from here and no address is involved. Sending waits
     * until this has been read and judged right.
     */
    if (url.pathname === "/api/preview") {
      const ticker = url.searchParams.get("ticker");
      if (!ticker) return json({ error: "Add ?ticker=M" }, 400);

      try {
        const record = await readRecord(env, ticker);
        if (!record) {
          return json({ error: "No record stored for " + ticker.toUpperCase() + "." }, 404);
        }

        const shown = forEmail(record);
        const mail = renderEmail(
          { ...shown, headline: headline(shown.landed) },
          { unsubscribeUrl: "https://example.invalid/unsubscribe", postalAddress: env.POSTAL_ADDRESS }
        );

        if (url.searchParams.get("format") === "text") {
          return new Response(mail.subject + "\n\n" + mail.text, {
            headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
          });
        }
        if (url.searchParams.get("format") === "json") {
          return json(mail);
        }

        return new Response(mail.html, {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
        });
      } catch (e) {
        return json({ error: e.message }, 502);
      }
    }

    /**
     * Signing up.
     *
     * Nothing is stored against the address here beyond a pending record that
     * expires by itself in 48 hours. An address that has not clicked a link
     * sent to it is a claim, not a subscriber - anyone can type anyone's
     * address into a form.
     *
     * Tickers with no published record are NAMED BACK rather than quietly
     * accepted. The other product does the same for foreign filers, and it was
     * the right call: silently taking an address and never sending anything is
     * worse than saying no.
     */
    if (url.pathname === "/api/signup") {
      if (request.method !== "POST") return json({ error: "Use POST." }, 405);

      try {
        const body = await request.json().catch(() => ({}));

        // Human check first, before anything is read or sent: a bot that can
        // post this form can make the site email any address it likes.
        const human = await passedTurnstile(env, body.turnstile, request.headers.get("CF-Connecting-IP"));
        if (!human.ok) return json({ error: human.error }, 403);

        const email = cleanEmail(body.email);
        if (!email) return json({ error: "That does not look like an email address." }, 400);

        const asked = cleanTickers(body.tickers);
        if (!asked.length) return json({ error: "Name at least one ticker." }, 400);
        const productsAsked = cleanProducts(body.products);
        if (asked.length > MAX_COMPANIES) return json({ error: "For now you can follow up to " + MAX_COMPANIES + " companies. Remove " + (asked.length - MAX_COMPANIES) + " and try again." }, 400);
        {
          // Counted with what this address already follows, across all three products: 5 companies per address.
          const mine = (await readList(env))[email] || {};
          const have = Array.from(new Set(Object.values(PRODUCTS).flatMap((f) => mine[f] || [])));
          const extra = asked.filter((t) => !have.includes(t)).length;
          if (extra && have.length + extra > MAX_COMPANIES) {
            const left = Math.max(0, MAX_COMPANIES - have.length);
            return json({ error: "You already follow " + have.length + " " + (have.length === 1 ? "company" : "companies") + ". For now the limit is " + MAX_COMPANIES + ", so you can add " + (left ? left + " more." : "no more.") }, 400);
          }
        }

        /* GCC WATCH (4 Nov 2026): Saudi Exchange companies by their four-digit
           code, asked for on their own page (/gcc). Not looked up on EDGAR;
           the send reads Saudi Exchange, and a code with no results
           announcements simply never sends. */
        if (productsAsked.includes("gcc")) {
          if (productsAsked.length > 1) return json({ error: "Sign up for GCC Watch on its own page." }, 400);
          // Saudi: any four-digit code. Dubai and Oman: only the companies whose filings we have checked we can read.
          const ok = (t) => (/^\d{4}$/.test(t) && !GCC_SAUDI_BLOCKED.has(t)) || GCC_CODES.has(t);
          const codes = asked.filter(ok);
          const bad = asked.filter((t) => !ok(t));
          if (!codes.length) return json({ error: "Pick companies from the list, or use a four-digit Saudi Exchange code, e.g. 2222 for Saudi Aramco." }, 400);
          const token = await hold(env, email, codes, ["gcc"]);
          const site = env.SITE_URL || url.origin;
          const mail = confirmationEmail(codes, confirmUrl(site, token), env.POSTAL_ADDRESS, ["gcc"]);
          await send(env, { to: email, ...mail, from: PRODUCT_NAMES.gcc });
          return json({ ok: true, following: codes, notCovered: bad, message: "Check your inbox and click the link to confirm." + (bad.length ? " Not covered: " + bad.join(", ") + "." : "") });
        }

        // Any company registered with the SEC can be followed. One without a
        // record is built after the address is confirmed.
        const secTickers = (await env.CACHE.get("tickers:cik", "json")) || {};
        const known = asked.filter((t) => secTickers[t]);
        const unknown = asked.filter((t) => !secTickers[t]);

        /* A company that files abroad is not covered. TSMC files 6-K and 20-F,
           not 8-K and 10-Q, and the watcher reads only the US forms - so the
           page accepted TSM and nothing was ever going to arrive (October
           2026). Read from the company's own filing list; when EDGAR cannot
           be reached the ticker is let through rather than refused. */
        const foreign = [];
        const products = cleanProducts(body.products);
        /* Release Watch covers banks (SIC 6000-6299) since 20 Oct 2026, with
           its own bank email, and insurers (6300-6499) since 25 Oct 2026. The list below is kept for any future exclusion: such a
           company stays on the other products and is kept off this one. */
        const notOnEarnings = [];
        for (const t of known.slice(0, 25)) {
          try {
            const sub = await secJson(env, "https://data.sec.gov/submissions/CIK" + String(secTickers[t]).padStart(10, "0") + ".json");
            const sic = Number(sub.sic || 0);
            // All insurers are covered since 25 Oct 2026 (health insurers with the ordinary email, the rest with their own).
            const forms = ((sub.filings && sub.filings.recent && sub.filings.recent.form) || []).slice(0, 200);
            const us = forms.some((f) => /^(8-K|10-Q|10-K)(\/A)?$/.test(f));
            const abroad = forms.some((f) => /^(6-K|20-F|40-F)(\/A)?$/.test(f));
            if (abroad && !us) foreign.push(t);
          } catch (e) { /* not refused on a failed lookup */ }
        }
        const covered = known.filter((t) => !foreign.includes(t));
        const foreignNote = foreign.length
          ? foreign.join(", ") + (foreign.length > 1 ? " file" : " files") + " abroad (6-K/20-F), which these products do not cover yet."
          : "";
        if (!covered.length) {
          return json({ error: [unknown.length ? "EDGAR has no company under " + unknown.join(", ") + "." : "", foreignNote].filter(Boolean).join(" ") }, 400);
        }
        known.length = 0; known.push(...covered);

        const rwSkip = notOnEarnings.filter((t) => known.includes(t));
        const token = await hold(env, email, known, products, rwSkip.length ? { earnings: rwSkip } : {});
        const rwNote = rwSkip.length
          ? "Release Watch does not cover insurers yet, so " + rwSkip.join(", ") + (rwSkip.length > 1 ? " are" : " is")
            + " on your other products only."
          : "";
        const site = env.SITE_URL || url.origin;
        const mail = confirmationEmail(known, confirmUrl(site, token), env.POSTAL_ADDRESS, products);

        await send(env, { to: email, ...mail, from: products.length === 1 ? PRODUCT_NAMES[products[0]] : "Flows for Finance" });

        return json({
          ok: true,
          following: known,
          notCovered: [...unknown, ...foreign, ...rwSkip.map((t) => t + " (Release Watch)")],
          message: unknown.length || foreign.length || rwSkip.length
            ? "Check your inbox." + (unknown.length ? " EDGAR has no company under " + unknown.join(", ") + "." : "") + (foreignNote ? " " + foreignNote : "") + (rwNote ? " " + rwNote : "")
            : "Check your inbox and click the link to confirm.",
        });
      } catch (e) {
        return json({ error: e.message }, 502);
      }
    }

    /* The click that actually subscribes someone. */
    if (url.pathname === "/confirm") {
      const token = url.searchParams.get("t");
      if (!token) return page("Confirm", "<h1>Something is missing</h1><p>That link is incomplete.</p>");

      try {
        /* Opening the link shows a button; only the click (a POST) subscribes. Work mail systems open links
           in emails to check them, which confirmed sign-ups nobody clicked (9 Nov 2026). Links already sent
           work the same way: they open this page. */
        if (request.method !== "POST") {
          const pend = await pendingConfirmation(env, token);
          if (pend) {
            const what = cleanProducts(pend.products).map((p) => PRODUCT_NAMES[p] + ": " + (pend.tickers || []).map((t) => (p === "gcc" ? gccLabel(t) : t)).join(", "));
            return page("Confirm", "<h1>Confirm your subscription</h1>" + what.map((x) => "<p>" + x + "</p>").join("")
              + '<form method="post" action="/confirm?t=' + encodeURIComponent(token) + '"><button type="submit">Confirm</button></form>'
              + "<p style=\"font-size:13px\">If you did not sign up, close this page and nothing happens.</p>");
          }
        }
        const done = await confirm(env, token);
        if (!done) {
          // Used already: the person clicked twice, or their mail system opened the link first. They are subscribed.
          const used = await usedConfirmation(env, token);
          if (used) {
            const list = await readList(env);
            const rec = list[used.email] || {};
            const following = (used.products || []).map((p) => PRODUCT_NAMES[p] + ": " + (rec[PRODUCTS[p]] || []).map((t) => (p === "gcc" ? gccLabel(t) : t)).join(", "));
            return page("Confirmed", "<h1>You are already confirmed</h1>" + following.map((x) => "<p>" + x + "</p>").join("")
              + "<p>This link was used already, so there is nothing more to do. Emails go to the address you signed up with; if a sample has not arrived, check the spam or promotions folder.</p>");
          }
          return page("Confirm",
            "<h1>That link has expired</h1><p>Confirmation links last 48 hours. "
            + '<a href="' + (env.SITE_URL || "/") + '">Sign up again</a> and we will send a fresh one.</p>');
        }

        const newly = done.added.filter((t) => !done.alreadyHad.includes(t));
        const onGuidance = done.products.includes("guidance");
        const following = done.products.map((p) => PRODUCT_NAMES[p] + ": " + (done.record[PRODUCTS[p]] || []).map((t) => (p === "gcc" ? gccLabel(t) : t)).join(", "));

        // Where each ticker in THIS signup stands - not only the new ones.
        // Someone told "today's limit is reached, sign up again tomorrow" is
        // already following the ticker when they come back, and still needs
        // the backfill started.
        const stored = await listRecords(env);
        const recorded = new Map((stored.records || []).map((r) => [r.ticker, r]));
        const gAdded = onGuidance ? done.added : [];
        const covered = gAdded.filter((t) => recorded.has(t) && recorded.get(t).publishable);
        const thin = gAdded.filter((t) => recorded.has(t) && !recorded.get(t).publishable);
        const fresh = gAdded.filter((t) => !recorded.has(t));
        const req = await requestBackfill(env, fresh);
        /* ONE SAMPLE COMPANY, one email per product - three at most. Eight
           tickers on three products sent seven samples (17 Oct 2026). The
           company is chosen for the most products it can show: on Guidance
           Scorecard with a record ready to score, on Release Watch (not a
           bank or insurer), on Filing Watch (a US filer, so it files a 10-Q).
           Ties go to the ticker typed first. */
        const rwList = done.products.includes("earnings") ? ((done.addedFor && done.addedFor.earnings) || done.added) : [];
        const fwList = done.products.includes("filings") ? ((done.addedFor && done.addedFor.filings) || done.added) : [];
        const fits = (t) => (covered.includes(t) ? 1 : 0) + (rwList.includes(t) ? 1 : 0) + (fwList.includes(t) ? 1 : 0);
        const picks = done.added.slice().sort((a, b) => fits(b) - fits(a) || done.added.indexOf(a) - done.added.indexOf(b)).slice(0, 2);
        const pick = picks[0];
        // GCC Watch: one sample, the latest results email for the first Saudi code, from its own workflow.
        if (done.products.includes("gcc") && env.GITHUB_TOKEN) {
          // The first two Gulf codes, one email each.
          const first = ((done.addedFor && done.addedFor.gcc) || done.added).slice(0, 2).join(" ");
          if (first) {
            // Two tries; a failure is recorded (without the address) so a missing first email can be traced.
            // A confirmation on 9 Nov 2026 sent no sample and left no trace of why.
            let status = "no answer";
            for (let attempt = 0; attempt < 2; attempt++) {
              try {
                const r = await fetch("https://api.github.com/repos/" + env.GITHUB_REPO + "/dispatches", {
                  method: "POST",
                  headers: { Authorization: "Bearer " + env.GITHUB_TOKEN, Accept: "application/vnd.github+json", "User-Agent": "guidance-scorecard", "Content-Type": "application/json" },
                  body: JSON.stringify({ event_type: "gcc-sample", client_payload: { email: done.email, symbols: first } }),
                });
                status = String(r.status);
                if (r.ok) break;
              } catch (e) { status = e.message; }
            }
            if (!/^2/.test(status)) {
              try { await env.CACHE.put("gcc:sample-failed:" + new Date().toISOString(), JSON.stringify({ symbol: first, status }), { expirationTtl: 90 * 86400 }); } catch (e) { /* the subscription stands without the sample */ }
            }
          }
        }
        const sample = pick && !(done.products.length === 1 && done.products[0] === "gcc")
          ? await requestSamples(env, done.email, picks.filter((t) => rwList.includes(t)), picks.filter((t) => covered.includes(t)), picks.filter((t) => fwList.includes(t)))
          : { sent: 0 };

        const para = (text) => "<p>" + text + "</p>";
        const names = (list) => "<b>" + list.join(", ") + "</b>";

        return page("Confirmed",
          "<h1>Confirmed</h1>" + following.map((x) => para(x)).join("")
          + (done.products.includes("earnings")
              ? para("<b>Release Watch</b>: an email arrives within minutes of each company's next earnings release.")
              : "")
          + (done.skipped && (done.skipped.earnings || []).length
              ? para("<b>Release Watch</b> does not cover banks and insurers yet, so " + names(done.skipped.earnings)
                + " " + (done.skipped.earnings.length > 1 ? "are" : "is") + " on your other products only.")
              : "")
          + (done.products.includes("filings")
              ? para("<b>Filing Watch</b>: a briefing arrives when each company files its next 10-Q or 10-K.")
              : "")
          + (done.products.includes("gcc")
              ? para("<b>GCC Watch</b>: an email arrives when each company posts its next results on its exchange. Samples of the latest results, for up to two of your companies, are on their way.")
              : "")
          + (onGuidance && newly.length !== done.added.length
              ? para("You were already following " + done.added.filter((t) => done.alreadyHad.includes(t)).join(", ") + ".")
              : "")
          + (covered.length
              ? para("<b>Guidance Scorecard</b>, " + names(covered) + ": covered. An email arrives when " + (covered.length > 1 ? "each" : "it") + " next reports.")
              : "")
          + (req.started.length
              ? para("<b>Guidance Scorecard</b>, " + names(req.started) + ": new here, so we are reading "
                + (req.started.length > 1 ? "their" : "its") + " last fourteen earnings releases now. Within about"
                + " fifteen minutes you will get an email saying whether there is guidance to score.")
              : "")
          + (req.alreadyUnderway.length
              ? para("<b>Guidance Scorecard</b>, " + names(req.alreadyUnderway) + ": already being set up. You will get the same email when it is done.")
              : "")
          + (thin.length
              ? para("<b>Guidance Scorecard</b>, " + names(thin) + ": on your list, but "
                + (thin.length > 1 ? "their" : "its") + " earnings releases carry too little numeric guidance to"
                + " score. When " + (thin.length > 1 ? "each reports" : "it reports") + " you will get a short note"
                + " saying so, and the full scorecard once there is something to score.")
              : "")
          + (req.overLimit.length
              ? para("<b>Guidance Scorecard</b>, " + names(req.overLimit) + ": today's limit for new companies is reached. Sign up for "
                + (req.overLimit.length > 1 ? "them" : "it") + " again tomorrow and we will set "
                + (req.overLimit.length > 1 ? "them" : "it") + " up then.")
              : "")
          + (req.failed.length
              ? para("<b>Guidance Scorecard</b>, " + names(req.failed) + ": we could not start the setup just now. Sign up again in a few"
                + " minutes, or write to hello@flowsforfinance.com.")
              : "")
          + (sample.sent
              ? para("A sample of each email, built from the latest filings of " + picks.join(" and ") + ", is on its way: "
                + [sample.earnings.length ? "Release Watch for " + sample.earnings.join(", ") : "",
                   sample.guidance.length ? "Guidance Scorecard for " + sample.guidance.join(", ") : "",
                   sample.filings.length ? "Filing Watch for " + sample.filings.join(", ") : ""].filter(Boolean).join("; ")
                + ". It takes a few minutes.")
              : sample.overLimit ? para("Today's samples are used up; your emails start with each company's next filing.") : "")
          + para("Every email carries a link to leave."));
      } catch (e) {
        return page("Confirm", "<h1>That did not work</h1><p>" + e.message + "</p>");
      }
    }

    /**
     * Leaving.
     *
     * The link is signed, so it works for one address and cannot be guessed.
     * The GET shows a page naming the address and what it follows; the POST
     * does the removing. A one-click GET that removes on sight gets triggered
     * by link scanners and mail previewers, and the subscriber never knows.
     */
    if (url.pathname === "/unsubscribe") {
      const email = String(url.searchParams.get("e") || "").toLowerCase();
      const sig = url.searchParams.get("s");
      const product = PRODUCTS[url.searchParams.get("p")] ? url.searchParams.get("p") : null;

      try {
        if (!email || !(await signatureValid(env.UNSUB_SECRET, email, sig))) {
          return page("Unsubscribe", "<h1>That link is not valid</h1><p>Use the link in a recent email.</p>");
        }

        if (request.method === "POST") {
          const gone = await remove(env, email, product);
          return page("Unsubscribed",
            gone
              ? "<h1>Removed</h1><p>" + (product ? PRODUCT_NAMES[product] + " will send nothing further to " : "Nothing further will be sent to ") + email + ".</p>"
              : "<h1>Already gone</h1><p>" + email + " was not on the list.</p>");
        }

        const list = await readList(env);
        const record = list[email];
        if (!record) {
          return page("Unsubscribe", "<h1>Already gone</h1><p>" + email + " is not on the list.</p>");
        }

        const field = product ? PRODUCTS[product] : null;
        return page("Unsubscribe",
          "<h1>Leave " + (product ? PRODUCT_NAMES[product] : "every email") + "?</h1>"
          + "<p>This removes <b>" + email + "</b>"
          + (field ? " from " + PRODUCT_NAMES[product] + ", where it follows " + ((record[field] || []).join(", ") || "nothing") : " from every product")
          + "." + (product ? " Anything it follows on other products stays." : "") + "</p>"
          + '<form method="POST"><button type="submit">Unsubscribe</button></form>');
      } catch (e) {
        return page("Unsubscribe", "<h1>That did not work</h1><p>" + e.message + "</p>");
      }
    }

    /**
     * What the Worker can see.
     *
     * Behind the poll key. On the other product an endpoint reporting which
     * variables were visible ended an hour of guesswork in five seconds, and
     * it is the single cheapest thing in either codebase.
     */
    if (url.pathname === "/__health") {
      if (!env.POLL_KEY || url.searchParams.get("key") !== env.POLL_KEY) {
        return json({ error: "No." }, 403);
      }
      let subscribers = 0, watching = [];
      try {
        subscribers = Object.keys(await readList(env)).length;
        watching = await watchedTickers(env);
      } catch (e) {
        return json({ error: e.message }, 502);
      }
      return json({
        ok: true,
        now: new Date().toISOString(),
        sees: {
          CACHE: Boolean(env.CACHE),
          DEEPSEEK_API_KEY: Boolean(env.DEEPSEEK_API_KEY),
          RESEND_API_KEY: Boolean(env.RESEND_API_KEY),
          UNSUB_SECRET: Boolean(env.UNSUB_SECRET),
          GITHUB_TOKEN: Boolean(env.GITHUB_TOKEN),
          POLL_KEY: true,
          GITHUB_REPO: env.GITHUB_REPO || null,
          SITE_URL: env.SITE_URL || null,
        },
        subscribers,
        watching,
        lastDispatch: await env.CACHE.get("poll:last"),
        lastEarningsDispatch: await env.CACHE.get("poll:lastEarnings"),
        watchingByProduct: await watchedByProduct(env),
        // The last thing that stopped a poll, if any in the past hour.
        pollProblem: await env.CACHE.get("poll:problem"),
        // Whether the ticker-to-CIK map the poller depends on is there at all.
        cikMap: Boolean(await env.CACHE.get("tickers:cik")),
        SEC_USER_AGENT: Boolean(env.SEC_USER_AGENT),
      });
    }

    return env.ASSETS.fetch(request);
}
