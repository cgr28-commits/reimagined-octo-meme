#!/usr/bin/env node
// PR #1177 screens in WebKit (Safari's engine) on Linux, at iPhone sizes. Staging-test branch only.
// The built site is served from this machine; every other request is answered with sample data or
// refused, so nothing reaches a live or staging system. Screenshots are printed into the log as
// base64 JPEG lines ("SHOT <name> <part>/<parts> <data>") because artifacts cannot be fetched by the
// reviewer's tools. This is NOT a real iPhone: it is the WebKit engine Playwright ships.
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { webkit, devices } from "playwright";

const root = path.resolve("out");
const emptyLegs = JSON.parse(await fs.readFile("scripts/fixtures/phase0-empty-legs-sample.json", "utf8"));
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".woff2": "font/woff2", ".txt": "text/plain", ".ico": "image/x-icon", ".avif": "image/avif" };
const server = http.createServer(async (req, res) => {
  try {
    let name = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    if (name.endsWith("/")) name += "index.html";
    const file = path.resolve(root, "." + name);
    if (!file.startsWith(root)) throw new Error("outside root");
    const data = await fs.readFile(file);
    res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream" });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
});
await new Promise((resolve) => server.listen(3197, "127.0.0.1", resolve));
const SITE = "http://127.0.0.1:3197";
const API = "http://127.0.0.1:8787";

const quote = (priceChange) => ({
  ok: true,
  quote: {
    id: "a".repeat(48), status: "open", expiresAt: new Date(Date.now() + 2 * 3600e3).toISOString(), expired: false,
    quotedAmount: priceChange ? 219 : 185, quotedAmountLabel: priceChange ? "£219" : "£185",
    journey: { pickupAddress: "Belfast City Hall, Belfast", dropoffAddress: "Dublin Airport, Co. Dublin, Ireland", airportCode: "DUB", fromAirport: false, returnJourney: false, outboundDate: "2031-03-12", outboundTime: "14:00", passengers: 1, suitcases: 1, childSeatRequired: false, vehicleChoice: "Saloon", vehicleType: "Standard Saloon (1–4 passengers)", expressDropOffSelected: false, expressDropOffFee: 0, expressDropOffAirport: null },
    pricingSource: "website-pricing-engine",
    ...(priceChange ? { priceChange: { reason: "special_price_ended", previousAmountLabel: "£185" } } : {}),
  },
});

async function open(context, url, mode) {
  await context.route("**/*", async (route) => {
    const request = route.request();
    const u = new URL(request.url());
    if (u.origin === SITE) return route.continue();
    if (u.origin === API) {
      const json = (body) => route.fulfill({ status: 200, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify(body) });
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*" } });
      if (u.pathname.endsWith("/owner/smart-ops/empty-run")) return json({ ok: true, settings: { enabled: false, maxDiscountPercent: 25, minFareGbp: 185, updatedAt: "2026-12-13T09:00:00.000Z" } });
      if (u.pathname.endsWith("/owner/smart-ops/empty-legs")) return json(emptyLegs);
      if (u.pathname.endsWith("/quick-quotes/by-id")) return json(quote(mode === "price-change"));
      return json({ ok: true });
    }
    return route.abort();
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url, { waitUntil: "networkidle" });
  if (url.includes("zz-phase0-visual")) {
    // The real dashboard's wrapper (src/app/driver/DriverPageClient.tsx), so the panels get its colours.
    await page.evaluate(() => {
      const main = document.querySelector("main");
      main.setAttribute("data-staff-page", "");
      main.className = "min-h-screen overflow-x-clip bg-navy pb-16 pt-6";
      main.firstElementChild.className = "mx-auto w-full min-w-0 px-4 sm:px-6 min-[64rem]:px-8 max-w-5xl";
    });
  }
  const decline = page.getByRole("button", { name: "Decline all", exact: true });
  if (await decline.isVisible().catch(() => false)) await decline.click();
  await page.waitForTimeout(600);
  return { page, errors };
}

async function shot(page, name) {
  const data = (await page.screenshot({ type: "jpeg", quality: 72 })).toString("base64");
  const size = 6000;
  const parts = Math.ceil(data.length / size);
  for (let i = 0; i < parts; i++) console.log(`SHOT ${name} ${i + 1}/${parts} ${data.slice(i * size, (i + 1) * size)}`);
}
const overflowOf = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

const browser = await webkit.launch();
const summary = [`WebKit ${browser.version()}`];
let failed = false;
try {
  for (const [label, device] of [["iphone-se", devices["iPhone SE"]], ["iphone-15", devices["iPhone 15"]], ["iphone-15-pro-max", devices["iPhone 15 Pro Max"]]]) {
    const make = () => browser.newContext({ ...device, reducedMotion: "reduce" });
    let context = await make();
    let { page, errors } = await open(context, `${SITE}/zz-phase0-visual/`, "full");
    await page.locator("[data-empty-legs-table] table").waitFor();
    const o1 = await overflowOf(page);
    await shot(page, `owner-top-${label}`);
    await page.locator("[data-empty-run-bookings]").scrollIntoViewIfNeeded();
    await page.evaluate(() => window.scrollBy(0, -90));
    await shot(page, `owner-bookings-${label}`);
    await page.locator("[data-empty-legs-table]").scrollIntoViewIfNeeded();
    await page.evaluate(() => window.scrollBy(0, -20));
    await shot(page, `owner-table-${label}`);
    const caption = page.locator("[data-locked-features-caption]");
    let captionText = "not found";
    if (await caption.count()) {
      await caption.evaluate((el) => { const d = el.closest("details"); if (d) d.open = true; });
      await caption.scrollIntoViewIfNeeded();
      await page.evaluate(() => window.scrollBy(0, -160));
      await page.waitForTimeout(300);
      await shot(page, `availability-caption-${label}`);
      captionText = "shown";
    }
    summary.push(`owner panels ${label}: page overflow ${o1}px, caption ${captionText}, errors ${errors.length ? errors.join(" | ") : "none"}`);
    if (o1 > 0 || errors.length) failed = true;
    await context.close();

    for (const mode of ["price-change", "normal"]) {
      context = await make();
      ({ page, errors } = await open(context, `${SITE}/book-quote/?id=${"a".repeat(48)}`, mode));
      await page.getByText("Fixed fare", { exact: true }).waitFor();
      const o2 = await overflowOf(page);
      const notice = await page.locator("[data-special-price-ended]").count();
      await shot(page, `quote-link-${mode}-${label}`);
      summary.push(`quote link ${mode} ${label}: notice shown ${notice}, page overflow ${o2}px, errors ${errors.length ? errors.join(" | ") : "none"}`);
      if (o2 > 0 || errors.length || notice !== (mode === "price-change" ? 1 : 0)) failed = true;
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}
console.log(summary.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, `## PR #1177 screens in WebKit\n\n${summary.map((s) => `- ${s}`).join("\n")}\n`);
process.exitCode = failed ? 1 : 0;
