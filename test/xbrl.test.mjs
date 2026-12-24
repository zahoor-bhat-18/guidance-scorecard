// Fiscal calendars and tagged figures, on the kinds of small company that broke them (24 Dec 2026). No network, no model.
import test from "node:test"; import assert from "node:assert/strict";
import { companyCalendar, factsFor } from "../src/xbrl.js";
const web = (pages) => { globalThis.fetch = async (u) => { const k = Object.keys(pages).find((x) => String(u).includes(x)); return k ? new Response(typeof pages[k] === "string" ? pages[k] : JSON.stringify(pages[k]), { status: 200 }) : new Response("", { status: 404 }); }; };
const subs = (fye, rows) => ({ name: "X", fiscalYearEnd: fye, filings: { recent: { form: rows.map((r) => r[0]), accessionNumber: rows.map((r) => r[1]), filingDate: rows.map((r) => r[2]), reportDate: rows.map((r) => r[3]) } } });
const cover = (fy, end) => `<table>${fy ? `<tr><td>Document Fiscal Year Focus</td><td>${fy}</td></tr>` : ""}<tr><td>Document Period End Date</td><td>${end}</td></tr></table>`;
const env = { SEC_USER_AGENT: "test" };

test("a cover without its fiscal year: the next report's is used (IBEX)", async () => {
  web({ "submissions/CIK1.": subs("0630", [["10-Q", "0-26-2", "2026-11-05", "2026-09-30"], ["10-K", "0-26-1", "2026-09-10", "2026-06-30"]]), "0261/R1.htm": cover("", "Jun. 30, 2026"), "0262/R1.htm": cover("2027", "Sep. 30, 2026") });
  assert.equal((await companyCalendar(env, "1")).labelOffset, 0);
});
test("no cover at all: June is named by its end, January by its start", async () => {
  web({ "submissions/CIK2.": subs("0630", [["10-K", "0-26-1", "2026-09-10", "2026-06-30"]]), "submissions/CIK3.": subs("0131", [["10-K", "0-26-1", "2026-03-10", "2026-01-31"]]) });
  assert.equal((await companyCalendar(env, "2")).labelOffset, 0); assert.equal((await companyCalendar(env, "3")).labelOffset, 1);
});
test("SEC's year-end field is out of date: the annual report's own date is used; a 52-week year is left alone", async () => {
  web({ "submissions/CIK4.": subs("1231", [["10-K", "0-26-1", "2026-06-29", "2026-04-24"]]), "0261/R1.htm": cover("2026", "Apr. 24, 2026"), "submissions/CIK5.": subs("1231", [["10-K", "0-26-9", "2026-02-20", "2026-01-03"]]) });
  assert.deepEqual((await companyCalendar(env, "4")).fye, { month: 4, day: 24 }); assert.deepEqual((await companyCalendar(env, "5")).fye, { month: 12, day: 31 });
});
test("a company that changed its revenue tag keeps its recent revenue (RBC, Insulet); two tags are never subtracted", async () => {
  const f = (start, end, val, form = "10-Q", filed = end) => ({ start, end, val, form, filed, accn: "a" });
  const q = (y) => [f(`${y}-01-01`, `${y}-03-31`, 1e8), f(`${y}-04-01`, `${y}-06-30`, 1e8), f(`${y}-07-01`, `${y}-09-30`, 1e8)];
  web({ "submissions/CIK6.": subs("1231", []), "companyfacts/CIK6.": { facts: { "us-gaap": {
    RevenueFromContractWithCustomerExcludingAssessedTax: { units: { USD: [...q(2024)] } }, Revenues: { units: { USD: [f("2024-01-01", "2024-12-31", 5e8, "10-K"), f("2026-07-01", "2026-09-30", 2e8)] } } } } } });
  const { facts } = await factsFor(env, "6");
  assert.equal(facts["revenue|2026Q3"].value, 200); assert.equal(facts["revenue|2024Q2"].value, 100); assert.equal(facts["revenue|2024Q4"], undefined);
});
