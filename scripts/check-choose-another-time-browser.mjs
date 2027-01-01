/**
 * A taken time at payment (owner, 23 Dec 2026), in a real browser against the static export: the customer is told the next
 * free collection time and never sent to another date; "Choose another collection time" opens the journey form at the time
 * box (the old button did nothing). With a free time the booking goes on. Everything is answered here; made-up customer.
 *   PLAYWRIGHT_BROWSER=chromium|webkit  npx tsx scripts/check-choose-another-time-browser.mjs   (needs GITHUB_PAGES=true npm run build)
 */
import { chooseVehicle } from './playwright-choose-vehicle.mjs';
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from "../shared/owner-pricing-config";
import { setQuoteCount } from "./playwright-quote-count.mjs";
import { standardFareTestDate } from "./lib/standard-fare-date";

const { chromium, webkit, devices } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(`${process.env.PLAYWRIGHT_MODULE}/index.mjs`).href : "playwright");
const engine = process.env.PLAYWRIGHT_BROWSER || "chromium";
const SHOTS = process.env.SJ_SHOTS || `test-results/choose-another-time/${engine}`;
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

// A standard-fare weekday (no festive, bank-holiday or weekend pricing): AGENTS.md, owner instruction 20 Dec 2026.
const DATE = standardFareTestDate(9, "11:00");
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
const GONE = "Sorry, that Smart Journey fare is no longer available. Your normal quote is still available.";
const RECEIPT = "v4-optional-terminal-access.ISOLATED.RECEIPT";
const ESTATE_RECEIPT = "v4-optional-terminal-access.ISOLATED.ESTATE-RECEIPT";

/** Opens the homepage, asks for a quote and stops on the quote screen (no personal details entered). */
async function start({ width = 390, offer = OFFER(), offerAfterPayment, payment = "uncertain", payPage = "serve", offerMode = "normal", offerDelayMs = 0, reducedMotion = "reduce" } = {}) {
  const browser = await { chromium, webkit }[engine].launch();
  browsers.push(browser);
  const profile = width < 768 ? { ...devices["iPhone 13"], viewport: { width, height: 844 } } : { viewport: { width, height: 900 } };
  const context = await browser.newContext({ ...profile, reducedMotion, locale: "en-GB", timezoneId: "Europe/London" });
  const seen = { offerRequests: [], payments: [], payPageLoads: 0 };
  await context.route("**/*", async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (u.origin === base) {
      if (u.pathname.startsWith("/pay/card")) {
        seen.payPageLoads += 1;
        // "204": the browser stays on the booking page, as it was when it left for payment (back-forward cache).
        if (payPage === "204") return route.fulfill({ status: 204, body: "" });
      }
      return route.continue();
    }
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
    if (u.pathname === "/quote/availability") {
      // 16:00 is taken; every other time is free.
      const taken = req.postDataJSON().tripTime === "16:00";
      return json({ ok: true, enforced: true, blocked: taken, available: !taken, customerMessage: taken ? "Unfortunately, we’re not available at that time." : null, alternativeTimes: [], ...(taken ? { nextAvailableTime: { tripDate: DATE, tripTime: "16:55" } } : {}), ownerAvailability: { state: "available", blocked: false, code: null, customerMessage: null } });
    }
    if (u.pathname.endsWith("/quote/calculate")) {
      const j = req.postDataJSON();
      const estate = /estate/i.test(String(j.vehicleType ?? ""));
      const fare = estate ? 75 : 70;
      return json({ ok: true, amount: fare, amountLabel: `£${fare}`, vehicleType: j.vehicleType, vehicleChoice: estate ? "Estate" : "Saloon", premiumApplied: false, returnJourney: Boolean(j.returnJourney), journeyFareGbp: fare, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0, distanceKm: 62, durationMinutes: 48, quoteReceipt: estate ? ESTATE_RECEIPT : RECEIPT });
    }
    if (u.pathname.endsWith("/quote/smart-journey")) {
      seen.offerRequests.push(req.postDataJSON());
      // Smart Journey matching unavailable: down (500) or hanging (no answer for 25 seconds).
      if (offerMode === "error") return json({ error: "unavailable" }, 500);
      if (offerMode === "hang") {
        await new Promise((r) => setTimeout(r, 25_000));
        return json({ offer: null }).catch(() => undefined);
      }
      if (offerDelayMs) await new Promise((r) => setTimeout(r, offerDelayMs));
      // Once a payment page exists the server may offer another drive (the page holds the first one).
      const current = seen.payments.length && offerAfterPayment !== undefined ? offerAfterPayment : offer;
      // The Estate quote has its own receipt and gets its own offer.
      const estateOffer = current ? { ...current, token: "sjo1.ISOLATED-ESTATE-OFFER.SIGNATURE", priceGbp: 60, normalFareGbp: 75, savingGbp: 15 } : null;
      return json({ offer: req.postDataJSON().quoteReceipt === ESTATE_RECEIPT ? estateOffer : current }).catch(() => undefined);
    }
    if (/\/smart-journey\/shown$/.test(u.pathname)) return json({ ok: true });
    if (req.method() === "POST" && /payments$/.test(u.pathname)) {
      seen.payments.push(req.postDataJSON());
      if (payment === "gone") return json({ error: GONE, code: "smart_journey_unavailable" }, 409);
      if (payment === "page") return json({ paymentUrl: "/pay/card/?checkout=cs_test_ISOLATED", checkoutId: "cs_test_ISOLATED", checkoutReference: "MATNI-ISOLATED-TEST", amount: 56 });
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
  await page.locator("#time").fill("16:00");
  const quoteClickedAt = Date.now();
  await page.getByRole("button", { name: /Get My Fixed Price/ }).last().click(); await chooseVehicle(page);
  await mainContinue(page).waitFor();
  seen.quoteShownMs = Date.now() - quoteClickedAt;
  return { context, page, seen };
}

const quoteOffer = (page) => page.locator("[data-smart-journey-quote-offer]:visible").first();
const checkoutCard = (page) => page.locator("[data-smart-journey-offer]:visible").first();
const mainContinue = (page) => page.locator("button:visible").filter({ hasText: /Continue to (?:booking|travel) details|BOOK THIS TRANSFER/i }).first();
const payButton = (page) => page.getByRole("button", { name: /Pay £.*Confirm Booking/ }).first();
const payAmount = async (page) => Number((await payButton(page).innerText()).match(/£([\d.]+)/)[1]);

/** From the quote screen to the booking details, by the given button. */
async function goOn(page, button) {
  await button.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await button.click();
  await page.locator("#name").waitFor();
  const full = page.locator("form").filter({ has: page.locator("#name") }).getByRole("button", { name: /Pay in Full Online/ });
  if (await full.count()) await full.first().click();
}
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
const bookingSummaryText = (page) => page.locator("#step2-journey-summary").innerText();

/** Waits (up to 15 s) for something the test's own request handler records. */
async function until(check, what) {
  for (const t0 = Date.now(); !check(); ) {
    if (Date.now() - t0 > 15_000) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Every total the customer sees at payment is the same amount: summary or desktop total, breakdown, Pay button. */
async function assertTotals(page, width, amount, saving) {
  if (width < 1200) {
    assert.match(await bookingSummaryText(page), new RegExp(`Total £${amount}(?!\\d)`), "the summary total");
  } else {
    assert.equal((await page.locator("[data-checkout-sticky-total] [data-checkout-total-amount]").innerText()).trim(), `£${amount}`, "desktop: Total to pay");
    const toggle = page.locator("[data-checkout-breakdown-toggle]:visible").first();
    assert.equal(await toggle.count(), 1, "desktop: price breakdown available");
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    await page.locator("[data-checkout-breakdown] [data-breakdown-extra-line], [data-checkout-breakdown] dt").first().waitFor();
    const breakdown = await page.locator("[data-checkout-breakdown]").innerText();
    if (saving) assert.match(breakdown, new RegExp(`Smart Journey saving\\s*−£${saving}(?!\\d)`), "desktop: the breakdown shows the saving");
    else assert.doesNotMatch(breakdown, /Smart Journey saving/, "desktop: no saving line at the normal fare");
    // Desktop hides the breakdown's own total under "Total to pay"; it must still be the same amount.
    const payable = await page.locator("[data-checkout-breakdown] [data-breakdown-amount-payable]").textContent();
    assert.match(payable, new RegExp(`£${amount}(?!\\d)`), "desktop: the breakdown adds up to the same amount");
  }
  assert.equal(await payAmount(page), amount, "the Pay button");
}

// The text must be clearly readable (WCAG AA 4.5:1), on phones and on desktop.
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

try {
  for (const width of [390, 1280]) {
    for (const [name, box] of [["Choose another collection time", "time"]]) {
      const { context, page, seen } = await start({ width, offer: null });
      await goOn(page, mainContinue(page));
      await fillDetails(page);
      await payButton(page).click({ timeout: 4000 }).catch(() => undefined); // the message can replace the button first
      const panel = page.locator("[data-customer-smart-availability-blocked]:visible").first();
      await panel.waitFor();
      assert.equal(seen.payments.length, 0, "no payment page for a taken time");
      assert.match(await panel.innerText(), /Next available collection time: 16:55[\s\S]*Choose another collection time/);
      assert.doesNotMatch(await panel.innerText(), /another date/i);
      if (box === "time") await shot(page, `${width}-1-message`, panel);
      await panel.getByRole("button", { name }).click();
      await page.locator(`#${box}`).waitFor({ state: "visible" });
      await page.waitForFunction((id) => document.activeElement?.id === id, box);
      await page.waitForTimeout(900);
      const seenBox = await page.locator(`#${box}`).evaluate((el) => { const r = el.getBoundingClientRect(); return r.top > 60 && r.bottom < innerHeight; });
      assert.ok(seenBox, `${width}px: the ${box} box is on screen`);
      if (box === "time") {
        await shot(page, `${width}-2-time-box`);
        await page.locator("#time").fill("16:55");
        const again = page.getByRole("button", { name: /Get My Fixed Price/ }).last();
        if (await again.isVisible().catch(() => false)) await again.click();
        await mainContinue(page).waitFor();
        await goOn(page, mainContinue(page));
        assert.equal(await page.locator("#name").inputValue(), "Smart Journey Test", "their details are kept");
        await payButton(page).click();
        for (let i = 0; i < 40 && !seen.payments.length; i++) await page.waitForTimeout(100);
        assert.equal(seen.payments.length, 1, "with the free time the booking goes on to payment");
        assert.equal(seen.payments[0].booking.tripTime, "16:55");
      }
      await context.close();
      console.log(`PASS ${engine} ${width}px: "${name}" opens the journey form at the ${box} box${box === "time" ? "; the free time is then booked with their details kept" : ""}`);
    }
  }

  // Saved quote links: the outward and the return time. Taken at 16:00, free at any other time (made-up quotes).
  const AIRPORT = "Belfast International Airport, Airport Rd, Aldergrove BT29 4AB, UK";
  const TOWN = "Fictional House, Main Street, Newcastle BT33 0AD, UK";
  const quickQuote = (over) => ({ id: "ab".repeat(24), status: "sent", expiresAt: null, expired: false, quotedAmount: 70, quotedAmountLabel: "£70", journey: { passengers: 2, suitcases: 1, vehicleType: "Standard Saloon (1–4 passengers)", airportCode: "BFS", expressDropOffSelected: true, ...over } });
  const PAGES = {
    "/book-quote/": {
      field: "book-quote",
      url: `/book-quote/?id=${"ab".repeat(24)}`,
      quote: (leg) => (leg === "return"
        ? quickQuote({ pickupAddress: TOWN, dropoffAddress: AIRPORT, fromAirport: false, returnJourney: true, outboundDate: DATE, outboundTime: "08:00", returnDate: DATE, returnTime: "16:00" })
        : quickQuote({ pickupAddress: AIRPORT, dropoffAddress: TOWN, fromAirport: true, returnJourney: false, outboundDate: DATE, outboundTime: "16:00" })),
    },
    "/personal-quote/": {
      field: "personal-quote",
      url: "/personal-quote/?t=ISOLATED-TEST-TOKEN",
      quote: (leg) => ({
        code: "ISOLATED", customerName: "Fictional Customer", agreedAmount: 70, amountLabel: "£70", expiresOn: "2099-01-01", singleUse: true, pricingMode: "live-discount", discountType: "percent", discountValue: 0,
        ...(leg === "return" ? { pickupLabel: TOWN, dropoffLabel: AIRPORT } : { pickupLabel: AIRPORT, dropoffLabel: TOWN }),
        journey: { passengers: 2, suitcases: 1, vehicle: "Standard Saloon (1–4 passengers)", returnJourney: leg === "return", tripDate: DATE, tripTime: leg === "return" ? "08:00" : "16:00", ...(leg === "return" ? { returnDate: DATE, returnTime: "16:00" } : {}) },
      }),
    },
  };
  for (const [name, p] of Object.entries(PAGES)) {
    for (const leg of ["outbound", "return"]) {
      const browser = await { chromium, webkit }[engine].launch();
      browsers.push(browser);
      const context = await browser.newContext({ ...devices["iPhone 13"], locale: "en-GB", timezoneId: "Europe/London" });
      const quote = p.quote(leg);
      await context.route("**/*", async (route) => {
        const req = route.request();
        const u = new URL(req.url());
        if (u.origin === base) return route.continue();
        const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
        if (/\/(?:by-id|by-token)$/.test(u.pathname)) return json({ ok: true, quote });
        if (/\/reschedule$/.test(u.pathname)) {
          const j = req.postDataJSON();
          Object.assign(quote.journey, { outboundDate: j.outboundDate, outboundTime: j.outboundTime, ...(j.returnDate ? { returnDate: j.returnDate, returnTime: j.returnTime } : {}) });
          return json({ ok: true, quote });
        }
        if (u.pathname === "/quote/availability") {
          const b = req.postDataJSON();
          const taken = (leg === "return" ? b.returnTime : b.tripTime) === "16:00";
          return json({ ok: true, enforced: true, blocked: taken, available: !taken, customerMessage: taken ? "Unfortunately, we’re not available at that time." : null, alternativeTimes: [], ...(taken ? { blockedLeg: leg, nextAvailableTime: { tripDate: DATE, tripTime: "16:55" } } : {}), ownerAvailability: { state: "available", blocked: false, code: null, customerMessage: null } });
        }
        if (u.pathname === "/pricing/public") return json({ config: toPublicOwnerPricingConfig(defaultOwnerPricingSettings()) });
        return json({ error: "Isolated test" }, 503);
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      await page.goto(`${base}${p.url}`);
      await page.getByRole("button", { name: "Decline all", exact: true }).click();
      const panel = page.locator("[data-customer-smart-availability-blocked]:visible").first();
      await panel.waitFor();
      const text = await panel.innerText();
      assert.match(text, /Next available collection time: 16:55/);
      assert.match(text, /For a flight landing at 16:55 or later/);
      assert.equal(/This is your return journey/.test(text), leg === "return");
      assert.doesNotMatch(text, /another date/i);
      await shot(page, `quote-link-${p.field}-${leg}`, panel);
      await panel.getByRole("button", { name: "Choose another collection time" }).click();
      const id = leg === "return" ? `${p.field}-return-time` : `${p.field}-time`;
      await page.waitForFunction((x) => document.activeElement?.id === x, id);
      await page.locator(`#${id}`).fill("16:55");
      await panel.waitFor({ state: "hidden" });
      await page.locator(`#${id}`).fill("16:00");
      await panel.waitFor();
      await context.close();
      console.log(`PASS ${engine} ${name} ${leg}: next time shown, the button opens the ${leg} time, a free time clears the message and a taken one brings it back`);
    }
  }
} finally {
  for (const b of browsers) await b.close();
  for (const s of servers) s.close();
}
