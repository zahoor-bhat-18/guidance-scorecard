/**
 * Which stored records have fallen behind, and nobody follows.
 *
 * The 8-K poller only watches companies someone follows, so the record of a
 * company nobody follows stops at the day it was built. A new subscriber to it
 * then gets an old sample. This finds those records: no follower on any US
 * product, and an earnings release (8-K item 2.02) filed after the newest
 * release the record has read. It prints their tickers, oldest first, at most
 * MAX_PER_RUN of them, for the weekly refresh to rebuild.
 *
 * Followed companies are left out on purpose: the live path keeps them, and a
 * refresh writing the same record at the same time could undo its write.
 *
 * Reads only. No model call, no email, no write.
 */
import { writeFile, mkdir } from "node:fs/promises";
import { secJson } from "../src/sec.js";

const MAX_PER_RUN = Number(process.env.MAX_PER_RUN) || 30;
const acct = process.env.CLOUDFLARE_ACCOUNT_ID, token = process.env.CLOUDFLARE_API_TOKEN, ns = process.env.KV_NAMESPACE_ID;
const env = { SEC_USER_AGENT: process.env.SEC_USER_AGENT };
const KV = "https://api.cloudflare.com/client/v4/accounts/" + acct + "/storage/kv/namespaces/" + ns;
const auth = { headers: { Authorization: "Bearer " + token } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function kvKeys(prefix) {
  const names = [];
  let cursor = "";
  do {
    const r = await fetch(KV + "/keys?limit=1000&prefix=" + encodeURIComponent(prefix) + (cursor ? "&cursor=" + cursor : ""), auth);
    if (!r.ok) throw new Error("KV keys " + r.status);
    const j = await r.json();
    for (const k of j.result) names.push(k.name);
    cursor = (j.result_info && j.result_info.cursor) || "";
  } while (cursor);
  return names;
}
async function kvJson(key) {
  const r = await fetch(KV + "/values/" + encodeURIComponent(key), auth);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("KV " + key + " " + r.status);
  return r.json();
}

async function main() {
  for (const [k, v] of Object.entries({ CLOUDFLARE_ACCOUNT_ID: acct, CLOUDFLARE_API_TOKEN: token, KV_NAMESPACE_ID: ns, SEC_USER_AGENT: env.SEC_USER_AGENT }))
    if (!v) throw new Error(k + " is not set.");

  // A list that can't be read must not read as "nobody follows anything".
  const list = await kvJson("subscribers");
  if (!list || typeof list !== "object") throw new Error("The subscriber list could not be read. Refreshing nothing.");
  const followed = new Set();
  for (const v of Object.values(list)) for (const f of ["tickers", "earnings", "filings"]) for (const t of v[f] || []) followed.add(String(t).toUpperCase());

  const tickers = (await kvKeys("record:")).map((k) => k.slice(7)).filter((t) => !followed.has(t.toUpperCase()));
  console.log(tickers.length + " stored records with no follower (" + followed.size + " companies followed, left to the live path).");

  const stale = [];
  for (const t of tickers) {
    try {
      const rec = await kvJson("record:" + t);
      const newest = rec && rec.releasesRead && rec.releasesRead[0] && rec.releasesRead[0].filed;
      if (!rec || !rec.cik || !newest) { console.log("  " + t + ": no usable record, skipped"); continue; }
      const subs = await secJson(env, "https://data.sec.gov/submissions/CIK" + String(rec.cik).padStart(10, "0") + ".json");
      const r = (subs.filings && subs.filings.recent) || {};
      let latest = null;
      for (let i = 0; i < (r.form || []).length; i++) {
        if (!/^8-K/.test(String(r.form[i])) || !String((r.items || [])[i] || "").includes("2.02")) continue;
        if (!latest || r.filingDate[i] > latest) latest = r.filingDate[i];
      }
      // Within 45 days counts as the same results (an amended or second 8-K), as the backfill reads them.
      if (latest && (Date.parse(latest) - Date.parse(newest)) / 86400000 >= 45) stale.push({ t, newest, latest });
      await sleep(150);
    } catch (e) {
      console.log("  " + t + ": could not be checked (" + e.message + "), skipped");
    }
  }
  stale.sort((a, b) => (a.newest < b.newest ? -1 : 1));
  for (const s of stale) console.log("  " + s.t + ": record reads to " + s.newest + ", newest release " + s.latest);
  const pick = stale.slice(0, MAX_PER_RUN).map((s) => s.t);
  console.log(stale.length + " behind; refreshing " + pick.length + " this run" + (stale.length > pick.length ? ", the rest next week." : "."));
  await mkdir("out", { recursive: true });
  await writeFile("out/stale.txt", pick.join(","));
}

main().catch((e) => { console.error(e.message); process.exit(1); });
