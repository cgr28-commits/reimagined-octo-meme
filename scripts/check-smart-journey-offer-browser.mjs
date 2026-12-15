/**
 * Smart Journey Stage 2c: the optional Smart Journey fare on the customer checkout, in a real browser
 * against the static export. Every non-static request is answered here; nothing live is contacted
 * and no payment is sent anywhere.
 *
 *   PLAYWRIGHT_BROWSER=chromium|webkit  SJ_SHOTS=<dir>  npx tsx scripts/check-smart-journey-offer-browser.mjs
 */
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from "../shared/owner-pricing-config";
import { setQuoteCount } from "./playwright-quote-count.mjs";

const { chromium, webkit, devices } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(`${process.env.PLAYWRIGHT_MODULE}/index.mjs`).href : "playwright");
const engine = process.env.PLAYWRIGHT_BROWSER || "chromium";
const SHOTS = process.env.SJ_SHOTS || `test-results/smart-journey-offer/${engine}`;
await fs.mkdir(SHOTS, { recursive: true });

const servers = [];
async function serve(dir) {
  const root = path.resolve(dir);
  const server = http.createServer(async (req, res) => {
    try {
      let pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
      if (pathname.endsWith("/")) pathname += "index.html";
      const file = path.resolve(root, "." + pathname);
      if (!file.startsWith(root + path.sep)) throw Error("path");
      const data = await fs.readFile(file);
      res.setHeader("Content-Type", ({ ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".webp": "image/webp", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2" })[path.extname(file)] || "application/octet-stream");
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}
const base = await serve("out");
const browsers = [];

const DATE = new Date(Date.now() + 9 * 86_400_000).toISOString().slice(0, 10);
const PLACES = {
  city: { placeId: "test-lisburn", formattedAddress: "Market Square, Lisburn BT28 1AG, UK", placeName: "Market Square, Lisburn", lat: 54.5112, lng: -6.0432, countryCode: "GB", postalCode: "BT28 1AG" },
  newry: { placeId: "test-newry", formattedAddress: "Hill Street, Newry BT34 1AR, UK", placeName: "Hill Street, Newry", lat: 54.1751, lng: -6.3402, countryCode: "GB", postalCode: "BT34 1AR" },
};
const OFFER = (over = {}) => ({
  token: "sjo1.ISOLATED-TEST-OFFER.SIGNATURE",
  priceGbp: 56,
  normalFareGbp: 70,
  savingGbp: 14,
  pickupDate: DATE,
  pickupTime: "10:30",
  requestedTime: "11:00",
  timeChanged: true,
  airportCollection: false,
  expiresAt: new Date(Date.now() + 20 * 60_000).toISOString(),
  ...over,
});

async function open({ width = 390, offer = OFFER(), payment = "uncertain", offerMode = "normal" } = {}) {
  const browser = await { chromium, webkit }[engine].launch();
  browsers.push(browser);
  const profile = width < 768 ? { ...devices["iPhone 13"], viewport: { width, height: 844 } } : { viewport: { width, height: 900 } };
  const context = await browser.newContext({ ...profile, reducedMotion: "reduce", locale: "en-GB", timezoneId: "Europe/London" });
  const seen = { offerRequests: [], payments: [] };
  await context.route("**/*", async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (u.origin === base) return route.continue();
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (u.pathname.includes("/route/v1/driving")) return json({ code: "Ok", routes: [{ distance: 62000, duration: 2900, geometry: { coordinates: [[-5.93, 54.6], [-6.34, 54.18]], type: "LineString" } }] });
    if (u.pathname.endsWith("/addresses")) {
      const q = (u.searchParams.get("q") || "").toLowerCase();
      const id = u.searchParams.get("id");
      const place = id === PLACES.newry.placeId || q.includes("newry") ? PLACES.newry : PLACES.city;
      if (id) return json({ ...place, address: place.formattedAddress, provider: "google" });
      return json({ suggestions: [{ id: place.placeId, label: place.formattedAddress, mainText: place.placeName, secondaryText: "Northern Ireland" }] });
    }
    if (u.pathname === "/pricing/public") return json({ config: toPublicOwnerPricingConfig(defaultOwnerPricingSettings()) });
    if (u.pathname === "/quote/availability") return json({ blocked: false, available: true, alternativeTimes: [] });
    if (u.pathname.endsWith("/quote/calculate")) {
      const j = req.postDataJSON();
      return json({ ok: true, amount: 70, amountLabel: "£70", vehicleType: j.vehicleType, vehicleChoice: "Saloon", premiumApplied: false, returnJourney: Boolean(j.returnJourney), journeyFareGbp: 70, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0, distanceKm: 62, durationMinutes: 48, quoteReceipt: "v4-optional-terminal-access.ISOLATED.RECEIPT" });
    }
    if (u.pathname.endsWith("/quote/smart-journey")) {
      seen.offerRequests.push(req.postDataJSON());
      // Smart Journey matching unavailable: down (500) or hanging (no answer for 25 seconds).
      if (offerMode === "error") return json({ error: "unavailable" }, 500);
      if (offerMode === "hang") {
        await new Promise((r) => setTimeout(r, 25_000));
        return json({ offer: null }).catch(() => undefined);
      }
      return json({ offer });
    }
    if (req.method() === "POST" && /payments$/.test(u.pathname)) {
      seen.payments.push(req.postDataJSON());
      if (payment === "gone") return json({ error: "Sorry, that Smart Journey fare is no longer available. Your normal quote is still available.", code: "smart_journey_unavailable" }, 409);
      return json({ error: "Isolated test: payment not sent" }, 503);
    }
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  await page.goto(`${base}/`);
  await page.getByRole("button", { name: "Decline all", exact: true }).click();
  for (const [id, text] of [["pickup", "Market Square Lisburn"], ["dropoff", "Newry"]]) {
    const input = page.locator("#" + id);
    await input.fill(text);
    const listbox = await input.getAttribute("aria-controls");
    await page.locator(`[id="${listbox}"]`).getByRole("button").first().click();
  }
  await setQuoteCount(page, "passengers", 2);
  await setQuoteCount(page, "suitcases", 1);
  await page.locator("#date").fill(DATE);
  await page.locator("#time").fill("11:00");
  const quoteClickedAt = Date.now();
  await page.getByRole("button", { name: /Get My Fixed Price/ }).last().click();
  await page.getByRole("button", { name: /BOOK THIS TRANSFER|Continue (?:with|to booking)/i }).waitFor();
  seen.quoteShownMs = Date.now() - quoteClickedAt;
  const next = page.getByRole("button", { name: /Continue to booking/i }).first();
  await next.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await next.click();
  await page.locator("#name").waitFor();
  const full = page.locator("form").filter({ has: page.locator("#name") }).getByRole("button", { name: /Pay in Full Online/ });
  if (await full.count()) await full.first().click();
  if (process.env.SJ_DEBUG) {
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${SHOTS}/debug.png`, fullPage: true });
    console.log(JSON.stringify(await page.evaluate(() => [...document.querySelectorAll("[data-smart-journey-offer]")].map((el) => {
      const chain = [];
      for (let n = el; n && n !== document.body; n = n.parentElement) {
        const cs = getComputedStyle(n);
        if (cs.display === "none" || cs.visibility === "hidden" || n.hidden) chain.push(`${n.tagName}#${n.id}.${String(n.className).slice(0, 60)} display=${cs.display} hidden=${n.hidden}`);
      }
      return chain.slice(0, 4);
    })), null, 1));
  }
  return { context, page, seen };
}

const payButton = (page) => page.getByRole("button", { name: /Pay £.*Confirm Booking/ }).first();
const payAmount = async (page) => Number((await payButton(page).innerText()).match(/£([\d.]+)/)[1]);
async function fillDetails(page) {
  await page.locator("#name").fill("Smart Journey Test");
  await page.locator("#mobile").fill("07700900123");
  await page.locator("#email").fill("test@example.invalid");
  await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
  const box = page.getByRole("checkbox", { name: "I confirm the updated price." });
  if (await box.count()) await box.check();
}
async function shot(page, name, locator) {
  if (locator) await locator.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}
const noSideways = async (page) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "no sideways scrolling");

try {
  for (const width of process.env.TEST_WIDTH ? [Number(process.env.TEST_WIDTH)] : [320, 390, 1280]) {
    const { context, page, seen } = await open({ width });
    const card = page.locator("[data-smart-journey-offer]:visible").first();
    await card.waitFor();
    assert.equal(seen.offerRequests.length >= 1, true, "the page asked for an offer");
    assert.equal(seen.offerRequests[0].quoteReceipt, "v4-optional-terminal-access.ISOLATED.RECEIPT", "only the signed receipt is sent");
    assert.deepEqual(Object.keys(seen.offerRequests[0]), ["quoteReceipt"], "nothing else is sent");
    assert.equal(await card.getAttribute("data-smart-journey-chosen"), "false", "the normal quote stays selected by default");
    assert.equal(await payAmount(page), 70, "normal fare payable until the customer chooses");
    const text = await card.innerText();
    assert.match(text, /Optional · Smart Journey fare/i);
    assert.match(text, /£56/);
    assert.match(text, /instead of £70/);
    assert.match(text, /Save £14/);
    assert.match(text, /Pickup at 10:30 instead of 11:00/);
    await noSideways(page);
    await shot(page, `${width}-1-offer`, card);

    await page.locator("[data-smart-journey-choose]:visible").click();
    assert.equal(await card.getAttribute("data-smart-journey-chosen"), "true");
    assert.equal(await payAmount(page), 56, "the Smart Journey fare is payable once chosen");
    assert.equal(await page.getByRole("button", { name: /promo|discount code/i }).count(), 0, "no promo box on top of a Smart Journey fare");
    await noSideways(page);
    await shot(page, `${width}-2-chosen`, card);

    await page.locator("[data-smart-journey-use-normal]:visible").click();
    assert.equal(await payAmount(page), 70, "switching back restores the normal fare");
    await page.locator("[data-smart-journey-choose]:visible").click();
    await fillDetails(page);
    await payButton(page).click();
    await page.waitForTimeout(800);
    assert.equal(seen.payments.length, 1);
    const body = seen.payments[0];
    assert.equal(body.smartJourneyOffer, "sjo1.ISOLATED-TEST-OFFER.SIGNATURE", "the signed offer goes to payment");
    assert.equal(body.acceptedFinalAmountGbp, 56, "the agreed amount is the Smart Journey fare");
    assert.equal(body.quoteReceipt, "v4-optional-terminal-access.ISOLATED.RECEIPT", "with the normal quote's receipt");
    assert.equal(body.booking.tripTime, "11:00", "the requested time is sent; the server applies the agreed time");
    assert.equal(body.promoCode, undefined, "no promo code");
    await context.close();
    console.log(`PASS ${engine} ${width}px: optional card, normal fare by default, choose/switch back, offer and amount sent to payment`);
  }

  // The error message must be clearly readable (WCAG AA 4.5:1), on phones and on desktop.
  const contrastOf = (locator) =>
    locator.evaluate((el) => {
      const rgb = (v) => (v.match(/[\d.]+/g) || []).slice(0, 4).map(Number);
      const lum = ([r, g, b]) => [r, g, b].map((c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }).reduce((a, c, i) => a + c * [0.2126, 0.7152, 0.0722][i], 0);
      const cs = getComputedStyle(el);
      const fill = cs.webkitTextFillColor && !/rgba?\(0, 0, 0, 0\)/.test(cs.webkitTextFillColor) ? cs.webkitTextFillColor : cs.color;
      const text = rgb(fill);
      // Composite the background up the tree (translucent tints over the page behind).
      let bg = [255, 255, 255];
      const layers = [];
      for (let n = el; n; n = n.parentElement) {
        const c = rgb(getComputedStyle(n).backgroundColor);
        if (c.length >= 3 && (c[3] ?? 1) > 0) { layers.push(c); if ((c[3] ?? 1) >= 1) break; }
      }
      for (const c of layers.reverse()) { const a = c[3] ?? 1; bg = bg.map((v, i) => v * (1 - a) + c[i] * a); }
      const ta = text[3] ?? 1;
      const t = text.slice(0, 3).map((v, i) => v * ta + bg[i] * (1 - ta));
      const [hi, lo] = [lum(t), lum(bg)].sort((a, b) => b - a);
      return Math.round(((hi + 0.05) / (lo + 0.05)) * 10) / 10;
    });
  for (const width of [390, 1280]) {
    const { context, page, seen } = await open({ payment: "gone", width });
    await page.locator("[data-smart-journey-choose]:visible").click();
    await fillDetails(page);
    await payButton(page).click();
    const message = page.getByText("Sorry, that Smart Journey fare is no longer available. Your normal quote is still available.").first();
    await message.waitFor();
    assert.equal(await page.locator("[data-smart-journey-offer]:visible").count(), 0, "the gone offer disappears");
    assert.equal(await payAmount(page), 70, "back to the normal fare, nothing charged");
    assert.equal(seen.payments.length, 1);
    await page.waitForTimeout(400);
    const contrast = await contrastOf(message);
    await shot(page, `${width}-3-gone`, message);
    assert.ok(contrast >= 4.5, `${width}px: the error message must be readable (contrast ${contrast}:1, needs 4.5:1)`);
    await context.close();
    console.log(`PASS ${engine} ${width}px: a fare that has gone at payment returns the customer to the normal quote; the message is readable (${contrast}:1)`);
  }

  {
    const { context, page, seen } = await open({ offer: null });
    await page.waitForTimeout(600);
    assert.equal(await page.locator("[data-smart-journey-offer]").count(), 0, "no offer: no card at all");
    assert.equal(await payAmount(page), 70);
    await fillDetails(page);
    await payButton(page).click();
    await page.waitForTimeout(600);
    assert.equal(seen.payments[0].smartJourneyOffer, undefined, "the normal booking carries no offer");
    assert.equal(seen.payments[0].acceptedFinalAmountGbp, 70);
    await context.close();
    console.log(`PASS ${engine}: without an offer the checkout is exactly as before`);
  }

  // Smart Journey matching unavailable (down, or hanging): the normal quote shows as fast as usual and the
  // customer can book at the normal fare straight away, without waiting for Smart Journey.
  {
    const baseline = await open({ offer: null });
    const normalMs = baseline.seen.quoteShownMs;
    await baseline.context.close();
    for (const offerMode of ["error", "hang"]) {
      const { context, page, seen } = await open({ offerMode });
      assert.ok(seen.quoteShownMs <= normalMs + 1500, `${offerMode}: the normal quote is not delayed (${seen.quoteShownMs} ms vs ${normalMs} ms normally)`);
      assert.equal(await page.locator("[data-smart-journey-offer]").count(), 0, `${offerMode}: no card`);
      assert.equal(await payAmount(page), 70, `${offerMode}: normal fare`);
      await fillDetails(page);
      const t0 = Date.now();
      await payButton(page).click();
      await page.waitForTimeout(600);
      assert.equal(seen.payments.length, 1, `${offerMode}: payment sent without waiting for Smart Journey`);
      assert.equal(seen.payments[0].smartJourneyOffer, undefined);
      assert.equal(seen.payments[0].acceptedFinalAmountGbp, 70);
      await context.close();
      console.log(`PASS ${engine}: Smart Journey ${offerMode === "error" ? "down" : "hanging"} → normal quote shown in ${seen.quoteShownMs} ms (normally ${normalMs} ms), booked at the normal fare in ${Date.now() - t0} ms`);
    }
  }

  {
    const { context, page } = await open({ offer: OFFER({ airportCollection: true, timeChanged: true, pickupTime: "11:45", requestedTime: "11:00" }) });
    const card = page.locator("[data-smart-journey-offer]:visible").first();
    await card.waitFor();
    assert.match(await card.innerText(), /Your flight lands at 11:00\. Your driver meets you in arrivals at 11:45\. We still track your flight\./);
    await page.locator("[data-smart-journey-choose]:visible").click();
    await shot(page, "390-4-airport-collection", card);
    await context.close();
    console.log(`PASS ${engine}: airport collection wording keeps the landing time and flight tracking`);
  }
  {
    const { context, page } = await open({ offer: OFFER({ airportCollection: true, timeChanged: false, pickupTime: "11:00", requestedTime: "11:00" }) });
    const card = page.locator("[data-smart-journey-offer]:visible").first();
    await card.waitFor();
    const text = await card.innerText();
    assert.match(text, /Your flight lands at 11:00\. Your driver will be waiting in arrivals, with up to 60 minutes' waiting included\./);
    assert.ok(!/when you land|meets you at 11:00/.test(text), "no promise of collection at touchdown");
    await context.close();
    console.log(`PASS ${engine}: airport collection at the landing time promises arrivals waiting, not collection at touchdown`);
  }
} finally {
  await Promise.allSettled(browsers.map((b) => b.close()));
  for (const s of servers) s.close();
}
