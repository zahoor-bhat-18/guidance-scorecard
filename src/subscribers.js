import { gccLabel } from "./gcc_codes.js";
/**
 * Subscribers.
 *
 * IN KV, NOT IN THE REPOSITORY, and that is the whole reason this repository
 * can be public and its Actions minutes free. The other product keeps its list
 * in a committed JSON file, which is why it must stay private - and why a
 * rebase conflict in that file once produced duplicate briefings and a day of
 * debugging.
 *
 * DOUBLE OPT-IN, always. An address that has not clicked a link in an email
 * sent to it is not a subscriber, it is a claim. Anyone can type anyone's
 * address into a form.
 *
 * Two kinds of key:
 *   pending:<token>   an unconfirmed signup, expiring by itself after 48 hours
 *   subscribers       one key holding every confirmed address and its tickers
 *
 * The confirmed list is ONE key rather than a key per address, because the
 * poller reads it every minute. A key per address would mean a list operation
 * per poll, and the other product went through the KV free tier in a day doing
 * something very like that.
 */

const LIST_KEY = "subscribers";
const PENDING_PREFIX = "pending:";
const USED_PREFIX = "confirmed:";
const PENDING_TTL = 48 * 60 * 60;

/* ------------------------------------------------------------------ *
 * Signing
 * ------------------------------------------------------------------ */

function bytesToHex(buf) {
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * A link nobody can forge.
 *
 * An unsubscribe link that is only an address in a query string means anyone
 * who guesses an address can remove someone else. The signature is over the
 * address itself, so a link works for exactly one person.
 */
export async function sign(secret, value) {
  if (!secret) throw new Error("UNSUB_SECRET is not set on the Worker.");
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return bytesToHex(mac).slice(0, 32);
}

/* Compared character by character to the end regardless, so the time taken
   says nothing about how much of the signature was right. */
export async function signatureValid(secret, value, given) {
  const want = await sign(secret, value);
  if (!given || given.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

/* ------------------------------------------------------------------ *
 * Input
 * ------------------------------------------------------------------ */

export function cleanEmail(raw) {
  const email = String(raw || "").trim().toLowerCase();
  // Deliberately loose. Address syntax is far stranger than most patterns
  // allow, and the confirmation link is what actually proves an address works.
  if (!/^[^@\s]+@[^@\s.]+\.[^@\s]+$/.test(email)) return null;
  if (email.length > 254) return null;
  return email;
}

/* Each address follows up to this many companies in all, across every product, while the
   products are free and in test (owner's decision, 28 Oct 2026). The owner's
   own list is set by the whois workflow and is not limited. */
export const MAX_COMPANIES = 5;

export function cleanTickers(raw) {
  const list = String(raw || "")
    .toUpperCase()
    .split(/[^A-Z0-9.\-:_]+/)
    .map((t) => t.trim())
    // GCC Watch's Dubai and Oman codes carry their exchange: "DFM:EMAAR", "MSX:BKMB".
    .filter((t) => (t.length >= 1 && t.length <= 6 && !/[:_]/.test(t)) || /^(DFM|MSX|BHB):[A-Z0-9_-]{1,16}$/.test(t));
  return Array.from(new Set(list)).slice(0, 25);
}

/* ------------------------------------------------------------------ *
 * The list
 * ------------------------------------------------------------------ */

export async function readList(env) {
  const raw = await env.CACHE.get(LIST_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    // Refusing is right. Overwriting a list that will not parse would silently
    // unsubscribe everyone on it.
    throw new Error("The subscriber list is not readable JSON. Not touching it.");
  }
}

async function writeList(env, list) {
  await env.CACHE.put(LIST_KEY, JSON.stringify(list));
}

/**
 * A signup, held until the address proves itself.
 *
 * Returns the token for the confirmation link. Nothing is added to the
 * subscriber list here.
 */
/* The products a record can follow. "tickers" is Guidance Scorecard's list,
   kept under its old name so the records written before Release Watch
   joined still read; "earnings" is Release Watch's. */
// "gcc" (4 Nov 2026): GCC Watch, Saudi-listed companies by their four-digit Saudi Exchange code. Sent from the
// Gcc-watch- repository's code on a schedule, not by the 8-K poller; it shares the five-company limit.
export const PRODUCTS = { guidance: "tickers", earnings: "earnings", filings: "filings", gcc: "gcc" };
export const US_PRODUCTS = ["guidance", "earnings", "filings"];
export const PRODUCT_NAMES = { guidance: "Guidance Scorecard", earnings: "Release Watch", filings: "Filing Watch", gcc: "GCC Watch" };
export function cleanProducts(raw) {
  const list = (Array.isArray(raw) ? raw : String(raw || "").split(",")).map((p) => String(p).trim().toLowerCase()).filter((p) => PRODUCTS[p]);
  return list.length ? Array.from(new Set(list)) : ["guidance"];
}

export async function hold(env, email, tickers, products = ["guidance"], skip = {}) {
  const token = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  await env.CACHE.put(
    PENDING_PREFIX + token,
    // skip: tickers one product cannot cover, by product - Release Watch does
    // not cover banks and insurers, so they are kept off it alone.
    JSON.stringify({ email, tickers, products, skip, at: new Date().toISOString() }),
    { expirationTtl: PENDING_TTL }
  );
  return token;
}

/**
 * The click on the link.
 *
 * Tickers are MERGED rather than replaced. Someone who signs up for DAL and
 * later for WMT wants both - the other product overwrote the first list and it
 * was a real bug, not a theoretical one.
 */
/** A confirmation link already used: { email, products, at }, or null. */
export async function usedConfirmation(env, token) {
  const raw = await env.CACHE.get(USED_PREFIX + token);
  return raw ? JSON.parse(raw) : null;
}

/* Is this link still waiting to be confirmed? Reads without using it up. */
export async function pendingConfirmation(env, token) {
  const raw = await env.CACHE.get(PENDING_PREFIX + token);
  return raw ? JSON.parse(raw) : null;
}

export async function confirm(env, token) {
  const raw = await env.CACHE.get(PENDING_PREFIX + token);
  if (!raw) return null;

  const pending = JSON.parse(raw);
  const list = await readList(env);
  const existing = list[pending.email];

  const products = cleanProducts(pending.products);
  const record = { ...(existing || {}) };
  const skip = pending.skip || {};
  const addedFor = {};
  for (const p of products) {
    const field = PRODUCTS[p];
    // Never more than MAX_COMPANIES through the form, even from two signups
    // confirmed one after the other. A list already longer is left as it is.
    const have = record[field] || [];
    // Five companies per address across all products: a company already
    // followed on another product takes no new place.
    const all = new Set(Object.values(PRODUCTS).flatMap((f) => record[f] || []));
    const fresh = pending.tickers.filter((t) => !(skip[p] || []).includes(t) && !have.includes(t));
    const room = Math.max(0, MAX_COMPANIES - all.size);
    addedFor[p] = fresh.filter((t) => all.has(t)).concat(fresh.filter((t) => !all.has(t)).slice(0, room));
    record[field] = Array.from(new Set([...have, ...addedFor[p]]));
  }
  if (!record.tickers) record.tickers = [];
  record.confirmedAt = existing ? existing.confirmedAt : new Date().toISOString();
  record.updatedAt = new Date().toISOString();
  list[pending.email] = record;

  await writeList(env, list);
  await env.CACHE.delete(PENDING_PREFIX + token);
  // Remember the link was used, for a week: a second click (or a mail scanner that opened it first) then
  // shows "already confirmed", not "expired".
  await env.CACHE.put(USED_PREFIX + token, JSON.stringify({ email: pending.email, products, at: new Date().toISOString() }), { expirationTtl: 7 * 86400 });

  const had = (p) => (existing && existing[PRODUCTS[p]]) || [];
  return {
    email: pending.email, products, record,
    tickers: record.tickers, added: Array.from(new Set(Object.values(addedFor).flat())), addedFor, skipped: skip,
    // Guidance Scorecard's view, which the backfill below uses.
    alreadyHad: had("guidance"),
    guidanceAdded: products.includes("guidance") ? addedFor.guidance : [],
  };
}

/* Leaving one product, or all of them. An address following nothing is removed. */
export async function remove(env, email, product) {
  const list = await readList(env);
  if (!list[email]) return false;
  if (product && PRODUCTS[product]) {
    list[email][PRODUCTS[product]] = [];
    const left = Object.values(PRODUCTS).some((f) => (list[email][f] || []).length);
    if (!left) delete list[email];
  } else delete list[email];
  await writeList(env, list);
  return true;
}

/** Everyone who should get an email about this ticker. */
export async function followersOf(env, ticker) {
  const list = await readList(env);
  const want = String(ticker || "").toUpperCase();
  return Object.entries(list)
    .filter(([, v]) => (v.tickers || []).includes(want))
    .map(([email]) => email);
}

/** Every ticker anyone follows, on any product, which is what the poller watches for. */
export async function watchedTickers(env) {
  const by = await watchedByProduct(env);
  return Array.from(new Set(US_PRODUCTS.flatMap((p) => by[p] || [])));
}

/** The tickers each product's subscribers follow: { guidance: [...], earnings: [...] }. */
export async function watchedByProduct(env) {
  const list = await readList(env);
  const out = {};
  for (const [p, field] of Object.entries(PRODUCTS)) {
    const s = new Set();
    for (const v of Object.values(list)) for (const t of v[field] || []) s.add(t);
    out[p] = Array.from(s);
  }
  return out;
}

export function confirmUrl(site, token) {
  return site.replace(/\/$/, "") + "/confirm?t=" + encodeURIComponent(token);
}

export async function unsubscribeUrl(env, site, email, product) {
  const sig = await sign(env.UNSUB_SECRET, email);
  return site.replace(/\/$/, "") + "/unsubscribe?e=" + encodeURIComponent(email) + "&s=" + sig + (product ? "&p=" + product : "");
}

/* ------------------------------------------------------------------ *
 * Sending
 * ------------------------------------------------------------------ */

export async function send(env, { to, subject, html, text, unsubscribeUrl: unsub, from, address }) {
  // FLOWS_RESEND_KEY may send from flowsforfinance.com; the older key only from zahoorbhat.com. The sender follows the key.
  const key = env.FLOWS_RESEND_KEY || env.RESEND_API_KEY;
  const sender = env.FLOWS_RESEND_KEY ? (address || "guidance@flowsforfinance.com") : (env.EMAIL_FROM || "guidance@zahoorbhat.com");
  if (!key) throw new Error("RESEND_API_KEY is not set on the Worker.");

  const headers = {};
  // List-Unsubscribe WITHOUT List-Unsubscribe-Post, deliberately. With the
  // Post header the mail client removes the address silently on its own; the
  // other product chose the same, so the control opens a page that says which
  // address is going and what it was following.
  if (unsub) headers["List-Unsubscribe"] = "<" + unsub + ">";

  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + key,
    },
    body: JSON.stringify({
      from: (from || "Guidance Scorecard") + " <" + sender + ">",
      // Replies go to the address that already routes to a real inbox.
      //
      // Cloudflare Email Routing needs a rule per address and a verified
      // destination for each, and hello@ already has both. Sending from
      // guidance@ and replying to hello@ needs no new routing at all - and it
      // fixes the same silent hole in the other product, where a reply to
      // filings@ goes nowhere and nobody finds out.
      //
      // A research product where replies vanish is a bad look, and replies are
      // also what builds sending reputation fastest.
      reply_to: [env.REPLY_TO || "hello@flowsforfinance.com"],
      to: [to],
      subject,
      html,
      text,
      headers,
    }),
  });

  if (!r.ok) {
    const body = await r.text();
    throw new Error("Resend returned " + r.status + ": " + body.slice(0, 300));
  }
  return r.json();
}

/**
 * The confirmation email.
 *
 * Short, and it says what was asked for. An email that only says "click here"
 * gives someone whose address was typed in by a stranger nothing to judge.
 */
export function confirmationEmail(tickers, link, postal, products = ["guidance"]) {
  if (products.length === 1 && products[0] === "gcc") return gccConfirmationEmail(tickers, link, postal);
  const list = tickers.join(", ");
  const names = products.map((p) => PRODUCT_NAMES[p]).filter(Boolean);
  const what = names.join(" and ");
  const per = [
    products.includes("earnings") ? "Release Watch: the earnings release worked through - what the headline numbers do not show, what drove revenue, margin and EPS." : "",
    products.includes("guidance") ? "Guidance Scorecard: how its guidance has compared to what it delivered, and what it has just guided for next." : "",
    products.includes("filings") ? "Filing Watch: what is new, changed or deleted in each 10-Q and 10-K against the filings before it." : "",
    products.includes("gcc") ? "GCC Watch: each results filing on Saudi Exchange, Dubai Financial Market, Muscat Stock Exchange or Bahrain Bourse, set against the company's own past quarters, with its own reasons for the changes." : "",
  ].filter(Boolean);

  const text = [
    "Someone asked to follow " + list + " on " + what + " using this address.",
    "",
    "If that was you, confirm here:",
    link,
    "",
    "When a company reports, you get one email per product you picked:",
    ...per.map((x) => "- " + x),
    "",
    "If it was not you, ignore this. Nothing is stored until the link is clicked, and",
    "this one expires in 48 hours.",
    "",
    "Questions: just reply, or write to hello@flowsforfinance.com.",
    postal ? "\n" + postal : "",
  ].join("\n");

  const html = [
    '<div style="background:#F1F0EA;padding:26px 0;">',
    '<div style="max-width:520px;margin:0 auto;padding:0 20px;font-family:Georgia,serif;color:#16281F;font-size:16px;line-height:1.6;">',
    '<div style="font-family:ui-monospace,Menlo,monospace;font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#5B7166;">' + what + '</div>',
    '<p style="margin:18px 0 0;">Someone asked to follow <b>' + list + '</b> using this address.</p>',
    '<p style="margin:18px 0 0;"><a href="' + link + '" style="background:#16281F;color:#F1F0EA;text-decoration:none;padding:12px 20px;border-radius:8px;display:inline-block;font-family:ui-monospace,Menlo,monospace;font-size:11px;letter-spacing:.14em;text-transform:uppercase;">Confirm</a></p>',
    '<p style="margin:20px 0 0;color:#3E5248;font-size:15px;">When a company reports, you get one email per product you picked.</p>',
    per.map((x) => '<p style="margin:8px 0 0;color:#3E5248;font-size:15px;">' + x + '</p>').join(""),
    '<p style="margin:18px 0 0;color:#5B7166;font-size:13px;">If it was not you, ignore this. Nothing is stored until the link is clicked, and this one expires in 48 hours.</p>',
    '<p style="margin:18px 0 0;color:#5B7166;font-size:13px;">Questions: just reply, or write to <a href="mailto:hello@flowsforfinance.com" style="color:#5B7166;">hello@flowsforfinance.com</a>.</p>',
    postal ? '<p style="margin:16px 0 0;color:#5B7166;font-size:12px;">' + postal + '</p>' : "",
    "</div></div>",
  ].join("\n");

  return { subject: "Confirm: " + list + " on " + what, html, text };
}

/* GCC Watch's confirmation (5 Nov 2026): companies by name and exchange, and what happens after the click. */
function gccConfirmationEmail(codes, link, postal) {
  const items = codes.map(gccLabel);
  const first = items[0].replace(/ \(.*$/, "");
  const text = [
    "Please confirm your GCC Watch subscription for:",
    ...items.map((x) => "- " + x),
    "",
    "Confirm here:",
    link,
    "",
    "Once you confirm, a sample built from " + first + "'s latest results arrives within a few minutes. After that you get one email each time a company you follow posts its quarterly or annual results: the quarter against a year ago and last quarter, margins, recent quarters, and the company's own reasons for the changes.",
    "",
    "Didn't sign up? Ignore this email. Nothing is saved unless you confirm, and the link expires in 48 hours.",
    "",
    "Questions: just reply, or write to hello@flowsforfinance.com.",
    postal ? "\n" + postal : "",
  ].join("\n");
  const p = (x, style) => '<p style="margin:' + (style || "18px 0 0;") + '">' + x + "</p>";
  const html = [
    '<div style="background:#F1F0EA;padding:26px 0;">',
    '<div style="max-width:520px;margin:0 auto;padding:0 20px;font-family:Georgia,serif;color:#16281F;font-size:16px;line-height:1.6;">',
    '<div style="font-family:ui-monospace,Menlo,monospace;font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#5B7166;">GCC Watch</div>',
    p("Please confirm your GCC Watch subscription for:"),
    items.map((x) => '<div style="margin:6px 0 0;"><b>' + x.replace(/ \(/, "</b> (")  + "</div>").join(""),
    '<p style="margin:20px 0 0;"><a href="' + link + '" style="background:#16281F;color:#F1F0EA;text-decoration:none;padding:12px 20px;border-radius:8px;display:inline-block;font-family:ui-monospace,Menlo,monospace;font-size:11px;letter-spacing:.14em;text-transform:uppercase;">Confirm subscription</a></p>',
    '<p style="margin:20px 0 0;color:#3E5248;font-size:15px;">Once you confirm, a sample built from ' + first + "'s latest results arrives within a few minutes. After that you get one email each time a company you follow posts its quarterly or annual results: the quarter against a year ago and last quarter, margins, recent quarters, and the company's own reasons for the changes.</p>",
    '<p style="margin:18px 0 0;color:#5B7166;font-size:13px;">Didn\'t sign up? Ignore this email. Nothing is saved unless you confirm, and the link expires in 48 hours.</p>',
    '<p style="margin:18px 0 0;color:#5B7166;font-size:13px;">Questions: just reply, or write to <a href="mailto:hello@flowsforfinance.com" style="color:#5B7166;">hello@flowsforfinance.com</a>.</p>',
    postal ? '<p style="margin:16px 0 0;color:#5B7166;font-size:12px;">' + postal + "</p>" : "",
    "</div></div>",
  ].join("\n");
  return { subject: "Confirm your GCC Watch subscription", html, text };
}

/* A page, not JSON. These links are clicked in a mail client. */
export function page(title, body) {
  return new Response(
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + "<title>" + title + "</title>"
    + '<style>body{background:#F1F0EA;color:#16281F;font-family:system-ui,-apple-system,sans-serif;'
    + "margin:0;padding:15vh 24px;line-height:1.6}main{max-width:460px;margin:0 auto}"
    + "h1{font-family:Georgia,serif;font-weight:400;font-size:28px;margin:0 0 12px}"
    + "p{color:#3E5248}a{color:#1F8A5C}"
    + "button{font-family:inherit;font-size:15px;padding:12px 22px;background:#16281F;color:#F1F0EA;"
    + "border:0;border-radius:8px;cursor:pointer}</style></head><body><main>"
    + body + "</main></body></html>",
    { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
  );
}
