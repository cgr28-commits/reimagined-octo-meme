// Read-only production verification. Analytics/ads beacons blocked; no form submissions, no bookings.
import { chromium } from "playwright";
const LIVE = "https://www.myairporttaxini.co.uk";
const WORKER = "https://reimagined-octo-meme.cgr28.workers.dev";
const BLOCK = /googletagmanager|google-analytics|googleadservices|doubleclick|clarity\.ms|facebook|\/quote-leads|\/track|beacon/i;
const log = (k, v) => console.log("RESULT", k, JSON.stringify(v));
const H = { "Content-Type": "application/json", Origin: LIVE, "User-Agent": "Mozilla/5.0 MyAirportTaxiNI-dev" };
const q = await fetch(`${WORKER}/quote/calculate`, { method: "POST", headers: H, body: JSON.stringify({ pickupAddress: "Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK", dropoffAddress: "Belfast International Airport (BFS), Airport Rd, Belfast BT29 4AB, UK", fromAirport: false, airportCode: "BFS", returnJourney: false, journeyMode: "one-way", outboundDate: "2027-01-11", outboundTime: "10:00", passengers: 2, suitcases: 1, vehicleChoice: "Saloon", quoteProtocol: "optional-terminal-access-v4" }) }).then((r) => r.json());
log("quote-city-bfs", { ok: q.ok, amount: q.amount });
for (const [label, extra] of [["quote-estate", { vehicleChoice: "Estate" }], ["quote-dub-saloon", { vehicleChoice: "Saloon", dropoffAddress: "Dublin Airport (DUB), Collinstown, Co. Dublin, Ireland", airportCode: "DUB" }], ["quote-a2a", { pickupAddress: "Belfast International Airport (BFS), Airport Rd, Belfast BT29 4AB, UK", dropoffAddress: "George Best Belfast City Airport (BHD), Sydenham Bypass, Belfast BT3 9JH, UK", fromAirport: true, airportCode: "BFS" }]]) {
  const body = { pickupAddress: "Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK", dropoffAddress: "Belfast International Airport (BFS), Airport Rd, Belfast BT29 4AB, UK", fromAirport: false, airportCode: "BFS", returnJourney: false, journeyMode: "one-way", outboundDate: "2027-01-11", outboundTime: "10:00", passengers: 2, suitcases: 1, vehicleChoice: "Saloon", quoteProtocol: "optional-terminal-access-v4", ...extra };
  const r = await fetch(`${WORKER}/quote/calculate`, { method: "POST", headers: H, body: JSON.stringify(body) }).then((x) => x.json());
  log(label, { ok: r.ok, amount: r.amount, fixed: r.airportFixedCostsGbp });
}
const ev = await fetch(`${WORKER}/events/public`, { headers: { Accept: "application/json", Origin: LIVE } }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const list = ev.body?.events ?? ev.body ?? [];
log("events-public", { status: ev.status, count: Array.isArray(list) ? list.length : null, earliest: Array.isArray(list) ? list.map((e) => e.date).sort()[0] : null, automated: Array.isArray(list) ? list.filter((e) => e.managedBy === "automation" || e.automated).length : null });
const pc = await fetch(`${WORKER}/pricing/public`, { headers: H }).then((r) => r.json());
log("pricing-public", { ok: pc.ok, estate: pc.config?.estate, venuePickups: (pc.config?.eventVenuePickups ?? []).length });
const terms = await fetch(`${LIVE}/terms/`).then((r) => r.text());
log("terms-check", { welcome10: /10% welcome code/i.test(terms), oneCode: /One code per customer/.test(terms), returnDiscount5: /5%/.test(terms) });
const browser = await chromium.launch();
async function open(w, h, url) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  await ctx.route("**/*", (r) => (BLOCK.test(r.request().url()) ? r.abort() : r.continue()));
  const p = await ctx.newPage(); const errs = []; p.on("response", (res) => { if (res.url().includes("challenges.cloudflare.com/turnstile/v0/api.js")) console.log("TURNSTILE-SCRIPT", url, res.status()); }); p.on("pageerror", (e) => errs.push(String(e).slice(0, 140)));
  const css = []; p.on("response", (res) => { if (res.url().endsWith(".css")) css.push(res.status()); });
  const r = await p.goto(url, { waitUntil: "networkidle" });
  const wall = p.locator("[data-cookie-consent-overlay]");
  if (await wall.count()) { const b = wall.locator("button").filter({ hasText: /decline/i }).first(); if (await b.count()) await b.click(); await p.waitForTimeout(500); }
  const xm = p.locator("[data-christmas-welcome]");
  if (await xm.count()) { const c = xm.locator('button[aria-label*="lose" i], button:has-text("Close")').first(); if (await c.count()) await c.click().catch(() => {}); else await p.keyboard.press("Escape"); await p.waitForTimeout(500); }
  return { ctx, p, status: r?.status(), errs, css };
}
for (const [w, h] of [[1440, 900], [390, 844]]) {
  const { ctx, p, status, errs } = await open(w, h, `${LIVE}/business-class/`);
  await p.waitForTimeout(2500);
  const ts = await p.evaluate(() => ({ turnstileIframes: document.querySelectorAll("iframe[src*='challenges.cloudflare']").length, securityBoxes: [...document.querySelectorAll("[aria-label='Security check']")].length, visibleSecurityBoxes: [...document.querySelectorAll("[aria-label='Security check']")].filter((b) => b.getBoundingClientRect().height > 0).length, boxesInVisibleForm: [...document.querySelectorAll("[data-bc-executive-quote-form]")].filter((f) => f.getBoundingClientRect().height > 0).map((f) => f.querySelectorAll("[aria-label='Security check']").length), renderedWidgets: [...document.querySelectorAll("[aria-label='Security check']")].filter((b) => b.childElementCount > 0).length, visibleForms: [...document.querySelectorAll("[data-bc-executive-quote-form]")].filter((f) => f.getBoundingClientRect().height > 0).length }));
  const link = p.locator('a[href$="#executive-quote"]').filter({ hasText: /quote/i }).first();
  let landing = null;
  if (await link.count()) { await link.click(); await p.waitForTimeout(1500); landing = await p.evaluate(() => { const f = [...document.querySelectorAll("[data-bc-executive-quote-form]")].find((x) => x.getBoundingClientRect().height > 0); const r = f?.getBoundingClientRect(); return { formTop: r && Math.round(r.top), inView: !!r && r.top >= 0 && r.top < innerHeight, focused: !!f?.contains(document.activeElement), inHero: !!f?.closest("[data-desktop-split-slot]") }; }); }
  log(`bc-${w}`, { status, errs, ...ts, landing });
  await ctx.close();
}
for (const [path, w] of [["/no-such-page/", 390], ["/airports/x/", 1440], ["/a/b/c/d/e/f/", 390], ["/", 1440], ["/", 390], ["/airports/belfast-international/", 1440], ["/airports/dublin/", 390], ["/events/", 1440], ["/book-quote/", 390], ["/contact/", 390], ["/events/emerge-belfast-taxi/", 1440], ["/airports/no/such/page/", 390]]) {
  const { ctx, p, status, errs, css } = await open(w, w > 1000 ? 900 : 844, LIVE + path);
  const info = await p.evaluate(() => ({ title: document.title.slice(0, 70), h1: document.querySelector("h1")?.textContent?.trim().slice(0, 60), font: getComputedStyle(document.body).fontFamily.slice(0, 20), quoteForm: !!document.querySelector("[data-quote-form], form[aria-label*='quote' i], [data-desktop-split]"), gtag: typeof window.gtag }));
  log(`page${path}@${w}`, { status, errs, cssOk: css.length > 0 && css.every((s) => s === 200), ...info });
  await ctx.close();
}
await browser.close();
