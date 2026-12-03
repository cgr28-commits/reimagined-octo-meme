// Reproduce: events page, City Hall -> The Spire. Read-only: no quote saved, no booking. Analytics blocked.
import { chromium } from "playwright";
const LIVE = "https://www.myairporttaxini.co.uk";
const BLOCK = /googletagmanager|google-analytics|googleadservices|doubleclick|clarity\.ms|facebook|\/quote-leads|\/track|beacon/i;
const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
await ctx.route("**/*", (r) => (BLOCK.test(r.request().url()) ? r.abort() : r.continue()));
const p = await ctx.newPage();
p.on("response", async (res) => {
  const u = res.url();
  if (/workers\.dev\/addresses|\/places|autocomplete|details/i.test(u)) {
    let body = ""; try { body = (await res.body()).toString().slice(0, 1500); } catch (e) { body = "ERR " + e; }
    console.log("NET", res.status(), u.replace(/key=[^&]+/, "key=…").slice(0, 200), "\n   ", body.replace(/\s+/g, " "));
  }
});
await p.goto(`${LIVE}/events/`, { waitUntil: "networkidle" });
const wall = p.locator("[data-cookie-consent-overlay]"); if (await wall.count()) { await wall.locator("button").filter({ hasText: /decline/i }).first().click(); }
const xm = p.locator("[data-christmas-welcome]"); if (await xm.count()) { const c = xm.locator('button[aria-label*="lose" i], button:has-text("Close")').first(); if (await c.count()) await c.click().catch(() => {}); else await p.keyboard.press("Escape"); }
await p.waitForTimeout(800);
const inputs = p.locator('input[role="combobox"], input[autocomplete="off"][placeholder]');
console.log("INPUTS", await inputs.count(), JSON.stringify(await inputs.evaluateAll((els) => els.map((e) => e.getAttribute("placeholder")))));
async function pick(idx, text, want) {
  const inp = inputs.nth(idx);
  await inp.click(); await inp.fill(""); await inp.type(text, { delay: 60 });
  await p.waitForTimeout(2500);
  const opts = p.locator('[role="listbox"] [role="option"]');
  console.log("OPTIONS for", text, JSON.stringify(await opts.allTextContents()));
  const target = want ? opts.filter({ hasText: want }).first() : opts.first();
  if (await target.count()) { await target.locator("button").first().click({ timeout: 5000 }).catch(async (e) => { console.log("CLICKERR", String(e).slice(0, 200)); await target.click({ force: true }); }); }
  await p.waitForTimeout(2500);
}
async function state(label) {
  const txt = await p.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
  const m = txt.match(/Add a house number[^.]*\.[^.]*\./);
  const price = txt.match(/£\s?\d+(\.\d\d)?/g);
  console.log("STATE", label, "| warning:", m ? m[0] : "none", "| values:", JSON.stringify(await inputs.evaluateAll((els) => els.map((e) => e.value))), "| prices:", JSON.stringify((price || []).slice(0, 4)));
}
async function setDate() {
  const d = p.locator('input[type="date"]').first(); const t = p.locator('input[type="time"]').first();
  console.log("DATEINPUTS", await d.count(), await t.count());
  if (await d.count()) await d.fill("2027-03-17").catch((e) => console.log("DATEERR", String(e).slice(0, 100)));
  if (await t.count()) await t.fill("12:00").catch((e) => console.log("TIMEERR", String(e).slice(0, 100)));
  await p.waitForTimeout(800);
}
async function getPrice(label) {
  await setDate();
  const btn = p.getByRole("button", { name: /Get My Fixed Price/i }).first();
  if (await btn.count()) { await btn.click({ timeout: 5000 }).catch((e) => console.log("BTNERR", String(e).slice(0, 120))); await p.waitForTimeout(4000); }
  await state(label);
  const vis = await p.evaluate(() => [...document.querySelectorAll("[role=alert],[role=status],[aria-live]")].map((e) => e.textContent.trim().replace(/\s+/g, " ")).filter(Boolean).slice(0, 5));
  console.log("ALERTS", label, JSON.stringify(vis));
  await p.screenshot({ path: `review/pv2/out/${label}.png` });
}
// Scenario A: exactly his journey, fresh taps
await pick(0, "City Hall Belfast", "City Hall");
await pick(2, "The Spire Dublin", "O'Connell Street Upper");
await state("A-before");
await getPrice("A-after-button");
// Scenario B: swap
await p.goto(`${LIVE}/events/`, { waitUntil: "networkidle" });
await p.waitForTimeout(800);
await pick(0, "The Spire Dublin", "O'Connell Street Upper");
await pick(2, "City Hall Belfast", "City Hall");
const swap = p.locator('button[aria-label*="wap" i]').first();
console.log("SWAP", await swap.count());
if (await swap.count()) { await swap.click(); await p.waitForTimeout(1500); }
await state("B-after-swap");
await getPrice("B-after-button");
// Scenario C: reload (restored state)
await p.reload({ waitUntil: "networkidle" }); await p.waitForTimeout(1500);
await state("C-after-reload");
await getPrice("C-after-button");
await b.close();
