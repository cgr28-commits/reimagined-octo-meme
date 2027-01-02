/**
 * Smart Journey fare on the QUOTE SCREEN (owner decision, 22 Dec 2026), in a real browser against the static export.
 * Every non-static request is answered here; nothing live is contacted and no payment is sent anywhere. Made-up
 * places and a made-up customer only.
 *
 * The customer sees the Smart Journey fare before Book and before any personal details: original fare, Smart Journey
 * fare, saving in pounds and per cent, any changed pickup or collection time, a glowing Smart Journey button and the
 * original fare as the other choice. Chosen there, it is carried through booking and payment without being chosen
 * again; turned down there, it is not offered again at payment.
 *
 *   PLAYWRIGHT_BROWSER=chromium|webkit  SJ_SHOTS=<dir>  npx tsx scripts/check-smart-journey-offer-browser.mjs
 */
import { chooseVehicle } from './playwright-choose-vehicle.mjs';
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from "../shared/owner-pricing-config";
import { smartJourneyServicesPence } from "../src/components/SmartJourneyQuoteOffer";
import { setQuoteCount } from "./playwright-quote-count.mjs";
import { standardFareTestDate } from "./lib/standard-fare-date";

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
/** The 10% saved-quote offer on the £70 fare. Fictional. */
const TEN_PERCENT = { percent: 10, originalPence: 7000, vehicleFarePence: 7000, savingPence: 700, totalPence: 6300 };
const GONE = "Sorry, that Smart Journey fare is no longer available. Your normal quote is still available.";
const RECEIPT = "v4-optional-terminal-access.ISOLATED.RECEIPT";
/** Another date at the same £70 fare: its own receipt, and its own offer. */
const OTHER_DATE = standardFareTestDate(16, "11:00");
const OTHER_DATE_RECEIPT = "v4-optional-terminal-access.ISOLATED.OTHER-DATE-RECEIPT";
const OTHER_DATE_OFFER = () => OFFER({ token: "sjo1.ISOLATED-OTHER-DATE-OFFER.SIGNATURE", priceGbp: 58, savingGbp: 12, pickupDate: OTHER_DATE });
const ESTATE_RECEIPT = "v4-optional-terminal-access.ISOLATED.ESTATE-RECEIPT";

/** Opens the homepage, asks for a quote and stops on the quote screen (no personal details entered). */
async function start({ width = 390, offer = OFFER(), offerAfterPayment, payment = "uncertain", payPage = "serve", offerMode = "normal", offerDelayMs = 0, reducedMotion = "reduce", servicesGbp = 0, tenPercent = false, sameFare = false, replyFor } = {}) {
  const browser = await { chromium, webkit }[engine].launch();
  browsers.push(browser);
  const profile = width < 768 ? { ...devices["iPhone 13"], viewport: { width, height: 844 } } : { viewport: { width, height: 900 } };
  const context = await browser.newContext({ ...profile, reducedMotion, locale: "en-GB", timezoneId: "Europe/London" });
  const seen = { answered: [], offerRequests: [], payments: [], payPageLoads: 0 };
  await context.route("**/*", async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (u.origin === base) {
      if (u.pathname.startsWith("/book-isolated-ten-percent")) return route.fulfill({ status: 200, contentType: "text/html", body: "ok" });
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
    if (u.pathname === "/quote/availability") return json({ blocked: false, available: true, alternativeTimes: [] });
    if (u.pathname.endsWith("/quote/calculate")) {
      const j = req.postDataJSON();
      const estate = /estate/i.test(String(j.vehicleType ?? ""));
      const fare = estate && !sameFare ? 75 : 70;
      return json({ ok: true, amount: fare + servicesGbp, amountLabel: `£${fare + servicesGbp}`, vehicleType: j.vehicleType, vehicleChoice: estate ? "Estate" : "Saloon", premiumApplied: false, returnJourney: Boolean(j.returnJourney), journeyFareGbp: fare, airportFixedCostsGbp: servicesGbp, nightWeekendSurchargeGbp: 0, distanceKm: 62, durationMinutes: 48, quoteReceipt: estate ? ESTATE_RECEIPT : j.outboundDate === OTHER_DATE ? OTHER_DATE_RECEIPT : RECEIPT, ...(tenPercent ? { savedQuoteOffer: { ...TEN_PERCENT, minutes: 60, whatsapp: false } } : {}) });
    }
    if (u.pathname.endsWith("/saved-quotes/settings")) return json(tenPercent ? { settings: { enabled: true, emailEnabled: true, whatsappEnabled: false } } : { settings: { enabled: false } });
    if (req.method() === "POST" && u.pathname.endsWith("/saved-quotes")) return json({ token: "ISOLATED-SAVED-QUOTE", reference: "ISOLATED", offerMessage: "sent", offer: { ...TEN_PERCENT, channel: "email", expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(), untilLabel: "Monday 1 February, 12:00pm (UK time)", bookingUrl: `${base}/book-isolated-ten-percent/` } });
    if (u.pathname.endsWith("/quote/smart-journey")) {
      seen.offerRequests.push(req.postDataJSON());
      // Smart Journey matching unavailable: down (500) or hanging (no answer for 25 seconds).
      if (offerMode === "error") return json({ error: "unavailable" }, 500);
      if (offerMode === "hang") {
        await new Promise((r) => setTimeout(r, 25_000));
        return json({ offer: null }).catch(() => undefined);
      }
      // One answer per receipt, each after its own wait: { offer, delayMs }.
      if (replyFor) {
        const { offer: own, delayMs = 0 } = replyFor(req.postDataJSON().quoteReceipt);
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        seen.answered.push(req.postDataJSON().quoteReceipt);
        return json({ offer: own }).catch(() => undefined);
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
  await page.locator("#time").fill("11:00");
  const quoteClickedAt = Date.now();
  await page.getByRole("button", { name: /Get My Fixed Price/ }).last().click(); await chooseVehicle(page);
  await mainContinue(page).waitFor();
  seen.quoteShownMs = Date.now() - quoteClickedAt;
  return { context, page, seen };
}

const quoteOffer = (page) => page.locator("[data-smart-journey-quote-offer]:visible").first();
const checkoutCard = (page) => page.locator("[data-smart-journey-offer]:visible").first();
const mainContinue = (page) => page.locator("button:visible").filter({ hasText: /Continue to booking details|BOOK THIS TRANSFER/i }).first();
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

// 0. The amount on the buttons: whole pence, real numbers that fit together, or nothing.
{
  const fare = { priceGbp: 56, normalFareGbp: 70 };
  for (const [total, pence] of [[70, 0], [75, 500], [73.5, 350], [70.1 + 0.2, 30]]) assert.equal(smartJourneyServicesPence(fare, total), pence, String(total));
  for (const total of [null, undefined, NaN, Infinity, -Infinity, 69.99, 0, -70, "75"]) assert.equal(smartJourneyServicesPence(fare, total), null, String(total));
  for (const over of [{ normalFareGbp: NaN }, { normalFareGbp: Infinity }, { priceGbp: NaN }, { priceGbp: 0 }, { priceGbp: 70 }, { priceGbp: 71 }, { priceGbp: -Infinity }]) assert.equal(smartJourneyServicesPence({ ...fare, ...over }, 75), null, JSON.stringify(over));
  console.log("PASS the amount on the buttons: whole pence from amounts that fit, or no box");
}

try {
  // 1. On the quote screen, before Book and before any details; chosen there, carried to payment unchanged.
  for (const width of process.env.TEST_WIDTH ? [Number(process.env.TEST_WIDTH)] : [320, 390, 820, 1280]) {
    const { context, page, seen } = await start({ width });
    const panel = quoteOffer(page);
    await panel.waitFor();
    assert.equal(await page.locator("#name").isVisible(), false, "shown before any personal details");
    assert.equal(seen.offerRequests.length >= 1, true, "the page asked for an offer");
    assert.deepEqual(Object.keys(seen.offerRequests[0]), ["quoteReceipt"], "only the signed receipt is sent");
    assert.equal(seen.offerRequests[0].quoteReceipt, "v4-optional-terminal-access.ISOLATED.RECEIPT");
    const text = await panel.innerText();
    assert.match(text, /Smart Journey fare/i);
    assert.match(text, /£56/);
    assert.match(text, /instead of £70/, "the original fare");
    assert.match(text, /You save £14 \(20%\)/, "saving in pounds and per cent");
    assert.match(text, /Pickup at 10:30 instead of 11:00\./, "the changed pickup time");
    assert.match(text, /Your driver will already be heading this way\./, "an empty drive's reason, in the future tense");
    // Enter in a field must never choose a fare: neither offer button is a submit button, so the form's default button
    // (the first submit button) is the normal Book button.
    for (const el of [panel.locator("[data-smart-journey-book]"), panel.locator("[data-smart-journey-continue-original]")]) {
      assert.equal(await el.getAttribute("type"), "button", "not a submit button");
    }
    assert.equal(await page.evaluate(() => Boolean(document.querySelector("#quoteForm [type=submit]")?.closest("[data-smart-journey-quote-offer]"))), false, "the form's default button is not a Smart Journey button");
    const book = panel.locator("[data-smart-journey-book]");
    assert.match(await book.innerText(), /Book Smart Journey fare · £56/);
    assert.match((await book.getAttribute("class")) || "", /\bempty-run-glow\b/, "the glowing button reused from the Dublin special price");
    assert.match(await panel.locator("[data-smart-journey-continue-original]").innerText(), /Continue at the original fare \(£70\)/);
    for (const el of [book, panel.locator("[data-smart-journey-continue-original]"), panel.locator("[data-smart-journey-quote-saving]")]) {
      const c = await contrastOf(el);
      assert.ok(c >= 4.5, `${width}px: readable (${c}:1)`);
    }
    // Until chosen, the quote's own price (desktop price panel, phone vehicle list) is the normal fare.
    for (const el of await page.locator("[data-quote-result-price]:visible").all()) assert.match(await el.innerText(), /£70(?!\d)/, "until chosen, the quote's own price is the normal fare");
    assert.doesNotMatch((await page.locator("[data-vehicle-category]:visible").allInnerTexts()).join(" "), /£/, "no price on any vehicle card (#1454)");
    assert.equal(await panel.locator("[data-smart-journey-quote-total]").count(), 0, "nothing added: no extra line");
    await noSideways(page);
    await shot(page, `${width}-1-quote-offer`, panel);

    await goOn(page, book);
    assert.equal(await payAmount(page), 56, "the Smart Journey fare is payable without choosing it again");
    const card = checkoutCard(page);
    await card.waitFor();
    assert.equal(await card.getAttribute("data-smart-journey-chosen"), "true", "shown as already chosen at payment");
    assert.equal(await page.locator("[data-smart-journey-choose]:visible").count(), 0, "no second selection needed");
    assert.match(await card.innerText(), /Save £14\. Your driver will already be heading this way\. Pickup at 10:30 instead of 11:00\./, "the same reason at payment");
    assert.match(await bookingSummaryText(page), /10:30 \(Smart Journey\)/, "the agreed pickup time is carried");
    await assertTotals(page, width, 56, 14);
    assert.equal(await page.getByRole("button", { name: /promo|discount code/i }).count(), 0, "no promo box on top of a Smart Journey fare");
    assert.equal(await page.locator("[data-homepage-fare-change]").count(), 0, "choosing the discount is not a 'fare changed'");
    await noSideways(page);
    await shot(page, `${width}-2-checkout-chosen`, card);
    await fillDetails(page);
    await shot(page, `${width}-3-pay`, payButton(page));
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
    console.log(`PASS ${engine} ${width}px: offer on the quote screen before details; chosen there, payable at £56 with the agreed time, no second selection`);
  }

  // 1a. With airport services: both buttons show the full amount to pay (owner decision, 23 Dec 2026), the same amount as
  // the Pay button, and one line says what is added. The fares above the buttons stay fare against fare.
  for (const [width, pick, total] of [[390, "book", 61], [820, "book", 61], [1280, "book", 61], [390, "continue-original", 75], [1280, "continue-original", 75]]) {
    const { context, page } = await start({ width, servicesGbp: 5 });
    const panel = quoteOffer(page);
    await panel.waitFor();
    assert.match((await panel.locator("[data-smart-journey-book]").innerText()).trim(), /Book Smart Journey fare · £61$/);
    assert.match(await panel.locator("[data-smart-journey-continue-original]").innerText(), /Continue at the original fare \(£75\)/);
    assert.equal((await panel.locator("[data-smart-journey-quote-total]").innerText()).trim(), "Total to pay £61, including £5 airport services.");
    assert.match(await panel.locator("[data-smart-journey-quote-prices]").innerText(), /£56\s*instead of £70/);
    assert.ok((await contrastOf(panel.locator("[data-smart-journey-quote-total]"))) >= 4.5, "readable");
    await noSideways(page);
    await shot(page, `${width}-1a-services-${pick}`, panel);
    await goOn(page, panel.locator(`[data-smart-journey-${pick}]`));
    assert.equal(await payAmount(page), total, "the button's amount is the amount to pay");
    await context.close();
    console.log(`PASS ${engine} ${width}px: with £5 airport services, "${pick}" shows and charges £${total}`);
  }

  // 1a2. The 10% saved-quote offer. Before it is claimed the Smart Journey fare stands beside it; once claimed, the 10%
  // price is the price on screen and Continue goes to that quotation, so the Smart Journey buttons are not shown.
  for (const width of [390, 1280]) {
    const { context, page } = await start({ width, tenPercent: true });
    await quoteOffer(page).waitFor();
    await page.locator("[data-sqo-open]:visible").first().click();
    await page.locator("[data-saved-quote-offer-dialog] input").fill("test@example.invalid");
    await page.locator("[data-offer-send]").click();
    await page.locator('[data-saved-quote-offer="claimed"]:visible').first().waitFor();
    assert.equal(await page.locator("[data-smart-journey-quote-offer]:visible").count(), 0, "one discount at a time");
    await shot(page, `${width}-1a2-ten-percent-claimed`);
    await mainContinue(page).evaluate((el) => el.click());
    await page.waitForURL(/book-isolated-ten-percent/);
    await context.close();
    console.log(`PASS ${engine} ${width}px: a claimed 10% price replaces the Smart Journey fare, and Continue goes to that price`);
  }

  // 1a3. The page's total is less than the fare the offer was worked out from (the quote has moved on): no Smart Journey
  // button at all, rather than one that may not match checkout. The normal fare is unaffected.
  for (const width of [390, 1280]) {
    const { context, page, seen } = await start({ width, offer: OFFER({ normalFareGbp: 80, savingGbp: 24 }) });
    await until(() => seen.offerRequests.length > 0, "the page asked for an offer");
    await page.waitForTimeout(1000);
    assert.equal(await page.locator("[data-smart-journey-quote-offer]:visible").count(), 0, "an offer that doesn't fit the total is not shown");
    await goOn(page, mainContinue(page));
    assert.equal(await payAmount(page), 70, "the normal fare");
    await context.close();
    console.log(`PASS ${engine} ${width}px: an offer that doesn't fit the quote's total is not shown; the normal £70 is booked`);
  }

  // 1b. Back on the quote screen after choosing the Smart Journey fare: its total shows that fare, and the normal Book
  // button keeps it (independent review, 22 Dec 2026). Only "Continue at the original fare" gives it up.
  for (const width of [390, 1280]) {
    const { context, page } = await start({ width });
    await goOn(page, quoteOffer(page).locator("[data-smart-journey-book]"));
    await page.locator("[data-back-to-quote]:visible").first().click();
    await quoteOffer(page).waitFor();
    const sticky = page.locator("[data-d2-sticky-price]:visible");
    if (await sticky.count()) assert.match(await sticky.first().innerText(), /£56(?!\d)/, "the sticky total is the chosen fare");
    assert.doesNotMatch((await page.locator("[data-vehicle-category]:visible").allInnerTexts()).join(" "), /£/, "no price on any vehicle card (#1454)");
    const shownPrices = await page.locator("[data-quote-result-price]:visible").all();
    for (const el of shownPrices) assert.match(await el.innerText(), /£56(?!\d)/, "the quote screen's price is the chosen fare");
    if (width >= 1200) assert.equal(shownPrices.length, 1, "desktop: the price panel's total is checked");
    for (const el of await page.locator("[data-quote-price-breakdown]:visible").all()) {
      assert.match(await el.innerText(), /See how your £56 quote is calculated/, "the breakdown ends on the chosen fare");
      assert.match(await el.locator("[data-breakdown-amount-payable]").textContent(), /£56(?!\d)/);
    }
    assert.equal(await page.locator("[data-quote-deposit-note]:visible").count(), 0, "no deposit offered on a Smart Journey fare");
    await goOn(page, mainContinue(page));
    await checkoutCard(page).waitFor();
    assert.equal(await checkoutCard(page).getAttribute("data-smart-journey-chosen"), "true", "still chosen");
    assert.match(await bookingSummaryText(page), /10:30 \(Smart Journey\)/);
    await assertTotals(page, width, 56, 14);
    await page.locator("[data-back-to-quote]:visible").first().click();
    await goOn(page, quoteOffer(page).locator("[data-smart-journey-continue-original]"));
    await assertTotals(page, width, 70, 0);
    await context.close();
    console.log(`PASS ${engine} ${width}px: back on the quote screen after choosing: total shows £56 and Book keeps it; "original fare" gives it up`);
  }

  // 2. The original fare: by the offer's own button, or by the normal Continue button while the offer shows.
  for (const [width, how] of [[390, "panel"], [1280, "panel"], [390, "main"], [1280, "main"]]) {
    const { context, page, seen } = await start({ width });
    await quoteOffer(page).waitFor();
    await goOn(page, how === "panel" ? quoteOffer(page).locator("[data-smart-journey-continue-original]") : mainContinue(page));
    assert.equal(await payAmount(page), 70, "original fare");
    await assertTotals(page, width, 70, 0);
    await page.waitForTimeout(500);
    assert.equal(await page.locator("[data-smart-journey-offer]:visible").count(), 0, "turned down on the quote screen: not offered again at payment");
    assert.doesNotMatch(await bookingSummaryText(page), /Smart Journey/, "the requested time stands");
    if (how === "panel" && width === 390) await shot(page, `${width}-4-original-checkout`, payButton(page));
    await fillDetails(page);
    await payButton(page).click();
    await page.waitForTimeout(600);
    assert.equal(seen.payments[0].smartJourneyOffer, undefined, "the normal booking carries no offer");
    assert.equal(seen.payments[0].acceptedFinalAmountGbp, 70);
    await context.close();
    console.log(`PASS ${engine} ${width}px: original fare by the ${how === "panel" ? "offer's own" : "normal Continue"} button; not offered again at payment`);
  }

  // 3. Changing their mind at payment: back to the normal fare, and to the Smart Journey fare again.
  {
    const { context, page } = await start({ width: 390 });
    await goOn(page, quoteOffer(page).locator("[data-smart-journey-book]"));
    await page.locator("[data-smart-journey-use-normal]:visible").click();
    assert.equal(await payAmount(page), 70, "switching back restores the normal fare");
    await page.locator("[data-smart-journey-choose]:visible").click();
    assert.equal(await payAmount(page), 56);
    await context.close();
    console.log(`PASS ${engine}: at payment the customer can still switch to the normal fare and back`);
  }

  // 4. An offer that arrives only after the customer moved on is still offered at payment (they never saw it).
  {
    const { context, page } = await start({ width: 390, offerDelayMs: 2500 });
    assert.equal(await page.locator("[data-smart-journey-quote-offer]").count(), 0, "not there yet");
    await goOn(page, mainContinue(page));
    const card = checkoutCard(page);
    await card.waitFor({ timeout: 8000 });
    assert.equal(await card.getAttribute("data-smart-journey-chosen"), "false", "offered, normal fare still selected");
    assert.equal(await payAmount(page), 70);
    await page.locator("[data-smart-journey-choose]:visible").click();
    assert.equal(await payAmount(page), 56);
    await context.close();
    console.log(`PASS ${engine}: an offer that arrived after the quote screen is offered at payment`);
  }

  // 4b. A different vehicle (or journey) is a new quote: eligibility and the fare are worked out again.
  {
    const { context, page, seen } = await start({ width: 390 });
    await quoteOffer(page).waitFor();
    assert.match(await quoteOffer(page).innerText(), /£56[\s\S]*instead of £70/);
    // Every state the box passes through, drawn or not: the observer runs after each change, before the next drawing.
    await page.evaluate(() => {
      window.__sjStates = [];
      new MutationObserver(() => {
        const text = [...document.querySelectorAll("[data-smart-journey-book], [data-smart-journey-continue-original], [data-smart-journey-quote-total]")].map((el) => el.textContent.trim()).join(" | ");
        if (window.__sjStates.at(-1) !== text) window.__sjStates.push(text);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await page.locator('button[data-vehicle-category="estate"]:visible').first().click();
    await page.waitForFunction(() => /£60/.test(document.querySelector("[data-smart-journey-quote-offer]")?.textContent || ""), null, { timeout: 15_000 });
    const text = await quoteOffer(page).innerText();
    assert.match(text, /instead of £75/, "the Estate's own normal fare");
    assert.match(text, /You save £15 \(20%\)/);
    const states = await page.evaluate(() => window.__sjStates);
    assert.ok(states.some((state) => state.includes("£60")), "the observer saw the new offer");
    for (const state of states) {
      assert.ok(state === "" || /^Book Smart Journey fare · £56 \| Continue at the original fare \(£70\)$/.test(state) || /^Book Smart Journey fare · £60 \| Continue at the original fare \(£75\)$/.test(state), `never one vehicle's offer with another's total: "${state}"`);
    }
    assert.ok(seen.offerRequests.some((r) => r.quoteReceipt === ESTATE_RECEIPT), "a new offer was asked for with the Estate quote");
    await goOn(page, quoteOffer(page).locator("[data-smart-journey-book]"));
    assert.equal(await payAmount(page), 60, "the Estate's Smart Journey fare at payment");
    await context.close();
    console.log(`PASS ${engine}: changing the vehicle asks for a new offer; the new fare is the one carried to payment`);
  }

  // 4b2. The same fare for another vehicle or date: the price can't tell the two quotes apart, so the offer must belong to
  // the exact quote (review of #1319, 2 Jan 2027). Records every state, drawn or not, with the vehicle chosen in it.
  {
    const { context, page } = await start({ width: 390, sameFare: true, replyFor: (receipt) => (receipt === ESTATE_RECEIPT ? { offer: OFFER({ token: "sjo1.ISOLATED-ESTATE-OFFER.SIGNATURE", priceGbp: 60, savingGbp: 10 }), delayMs: 1500 } : { offer: OFFER() }) });
    await quoteOffer(page).waitFor();
    await page.evaluate(() => {
      window.__sjPairs = [];
      new MutationObserver(() => {
        const vehicle = document.querySelector('button[data-vehicle-category="estate"]')?.getAttribute("aria-pressed") === "true" ? "estate" : "saloon";
        const price = document.querySelector("[data-smart-journey-book]")?.textContent.match(/£[\d.]+/)?.[0] ?? "none";
        const pair = `${vehicle} ${price}`;
        if (window.__sjPairs.at(-1) !== pair) window.__sjPairs.push(pair);
      }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    await page.locator('button[data-vehicle-category="estate"]:visible').first().click();
    await page.waitForFunction(() => /£60/.test(document.querySelector("[data-smart-journey-quote-offer]")?.textContent || ""), null, { timeout: 15_000 });
    // And back again, when the first vehicle's price may already be held.
    await page.locator('button[data-vehicle-category="saloon"]:visible').first().click();
    await page.waitForFunction(() => /£56/.test(document.querySelector("[data-smart-journey-quote-offer]")?.textContent || ""), null, { timeout: 15_000 });
    const pairs = await page.evaluate(() => window.__sjPairs);
    assert.ok(!pairs.includes("saloon £60"), `nor the Estate's with the Saloon chosen: ${JSON.stringify(pairs)}`);
    assert.deepEqual(pairs.filter((pair) => pair === "estate £56"), [], `the Saloon's offer is never on screen with the Estate chosen: ${JSON.stringify(pairs)}`);
    assert.ok(pairs.includes("estate £60"), "the observer saw the Estate's own offer");
    await context.close();
    console.log(`PASS ${engine}: another vehicle at the same fare never shows the first vehicle's offer, even while its own is on the way`);
  }
  for (const late of ["the new date's offer", "the first date's offer"]) {
    const firstIsLate = late === "the first date's offer";
    const { context, page, seen } = await start({
      width: 1280,
      replyFor: (receipt) => (receipt === OTHER_DATE_RECEIPT ? { offer: OTHER_DATE_OFFER(), delayMs: firstIsLate ? 0 : 4000 } : { offer: OFFER(), delayMs: firstIsLate ? 9000 : 0 }),
    });
    if (firstIsLate) assert.equal(await page.locator("[data-smart-journey-quote-offer]").count(), 0, "the first date's offer is still on the way");
    else await quoteOffer(page).waitFor();
    await page.locator("[data-results-journey-edit]:visible, [data-d2-edit]:visible").first().click();
    await page.evaluate(() => {
      window.__sjPairs = [];
      new MutationObserver(() => {
        const price = document.querySelector("[data-smart-journey-book]")?.textContent.match(/£[\d.]+/)?.[0] ?? "none";
        const pair = `${document.querySelector("#date")?.value} ${price}`;
        if (window.__sjPairs.at(-1) !== pair) window.__sjPairs.push(pair);
      }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    await page.locator("#date").fill(OTHER_DATE);
    await page.getByRole("button", { name: /Get My Fixed Price/ }).last().click();
    await chooseVehicle(page);
    await page.waitForFunction(() => /£58/.test(document.querySelector("[data-smart-journey-quote-offer]")?.textContent || ""), null, { timeout: 15_000 });
    if (firstIsLate) {
      assert.ok(!seen.answered.includes(RECEIPT), "the new date was answered first");
      await until(() => seen.answered.includes(RECEIPT), "the first date's late reply");
      await page.waitForTimeout(500);
    }
    assert.match(await quoteOffer(page).innerText(), /£58[\s\S]*instead of £70/, "the new date's own offer stays");
    const pairs = await page.evaluate(() => window.__sjPairs);
    assert.ok(!pairs.includes(`${OTHER_DATE} £56`), `the first date's offer is never on screen with the new date: ${JSON.stringify(pairs)}`);
    await goOn(page, quoteOffer(page).locator("[data-smart-journey-book]"));
    assert.equal(await payAmount(page), 58);
    await fillDetails(page);
    await payButton(page).click();
    await until(() => seen.payments.length === 1, "the payment request");
    const sent = seen.payments[0];
    assert.equal(sent.smartJourneyOffer, OTHER_DATE_OFFER().token, "the new date's offer is sent");
    assert.equal(sent.quoteReceipt, OTHER_DATE_RECEIPT, "with the new date's own quote");
    assert.equal(sent.booking.tripDate, OTHER_DATE);
    await context.close();
    console.log(`PASS ${engine}: another date at the same fare, with ${late} arriving late: only the new date's offer is shown and sent to payment`);
  }

  // 4c. A payment page made at the Smart Journey fare keeps that fare for its whole payment window (owner, 22 Dec 2026).
  // Back from it after the 20-minute offer has run out: that same £56 page is offered, with the agreed time; never a
  // new page at the normal fare, and never "no longer available".
  /** Pays at the Smart Journey fare (a payment page is made), then comes back to the quote screen with Back. */
  async function payThenComeBack(width, offer, { beforeBack, ...extra } = {}) {
    const run = await start({ width, payment: "page", offer, ...extra });
    await goOn(run.page, quoteOffer(run.page).locator("[data-smart-journey-book]"));
    await fillDetails(run.page);
    await payButton(run.page).click();
    await run.page.waitForURL(/\/pay\/card\//);
    assert.equal(run.seen.payments.length, 1);
    assert.equal(run.seen.payments[0].acceptedFinalAmountGbp, 56);
    // This browser's copy of what is being paid for (the payment page's journey line, the backup confirmation email)
    // has the pickup as booked: the agreed time. The payment request itself sent the time asked for.
    const pending = await run.page.evaluate(() => JSON.parse(localStorage.getItem("matni-pending-payment") || "null"));
    assert.equal(pending?.booking?.tripTime, "10:30", "the payment page shows the agreed pickup time");
    assert.equal(pending?.booking?.tripDate, DATE);
    assert.equal(run.seen.payments[0].booking.tripTime, "11:00");
    if (beforeBack) await beforeBack(run.page);
    await run.page.goBack();
    await mainContinue(run.page).waitFor();
    return run;
  }
  const resumeText = (page) => page.getByText(/Your booking details are saved for £56\./).first();
  async function continueToSamePage(page, seen) {
    await page.getByRole("button", { name: "Continue to secure payment" }).click();
    await page.waitForURL(/\/pay\/card\/\?checkout=cs_test_ISOLATED/);
    assert.equal(seen.payments.length, 1, "the same £56 payment page, not a new one");
  }
  for (const width of [390, 1280]) {
    const expiresAt = new Date(Date.now() + 40_000).toISOString();
    const { context, page, seen } = await payThenComeBack(width, OFFER({ expiresAt }));
    await page.waitForTimeout(Math.max(0, Date.parse(expiresAt) - Date.now()) + 1500);
    assert.equal(await page.locator("[data-smart-journey-quote-offer]:visible").count(), 0, "the run-out offer is not shown again");
    await goOn(page, mainContinue(page));
    await resumeText(page).waitFor();
    assert.equal(await page.getByText(GONE).count(), 0, "no 'no longer available' while the page can still be paid");
    assert.match(await bookingSummaryText(page), /10:30 \(Smart Journey\)/, "the agreed time is still shown");
    if (width < 1200) assert.match(await bookingSummaryText(page), /Total £56(?!\d)/, "the total still shows the agreed fare");
    else {
      assert.equal((await page.locator("[data-checkout-sticky-total] [data-checkout-total-amount]").innerText()).trim(), "£56", "desktop: Total to pay");
      const toggle = page.locator("[data-checkout-breakdown-toggle]:visible").first();
      if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
      await page.locator("[data-checkout-breakdown] [data-breakdown-extra-line]").first().waitFor();
      assert.match(await page.locator("[data-checkout-breakdown]").innerText(), /Smart Journey saving\s*−£14/, "desktop: the breakdown shows the saving");
      assert.match(await page.locator("[data-checkout-breakdown] [data-breakdown-amount-payable]").textContent(), /£56(?!\d)/, "desktop: the breakdown adds up to £56");
    }
    await noSideways(page);
    await shot(page, `${width}-7-resume-payment`, resumeText(page));
    await continueToSamePage(page, seen);
    if (width < 1200) {
      // A second trip to the same page and Back again: the journey and the page are still there.
      await page.goBack();
      await mainContinue(page).waitFor();
      await goOn(page, mainContinue(page));
      await resumeText(page).waitFor();
      await continueToSamePage(page, seen);
    }
    await context.close();
    console.log(`PASS ${engine} ${width}px: back from an open Smart Journey payment page after the offer ran out: the same £56 page is offered, with the agreed time`);
  }
  // Back while the offer still runs: choosing it again goes to the same page; choosing the original fare is honoured.
  {
    const { context, page, seen } = await payThenComeBack(390, OFFER());
    await goOn(page, quoteOffer(page).locator("[data-smart-journey-book]"));
    await resumeText(page).waitFor();
    await continueToSamePage(page, seen);
    await context.close();
  }
  {
    const { context, page } = await payThenComeBack(390, OFFER());
    await goOn(page, quoteOffer(page).locator("[data-smart-journey-continue-original]"));
    await assertTotals(page, 390, 70, 0);
    assert.equal(await resumeText(page).count(), 0, "the £56 page is not pushed on a customer who chose the original fare");
    assert.doesNotMatch(await bookingSummaryText(page), /Smart Journey/, "nor its pickup time");
    assert.match(await bookingSummaryText(page), /11:00/);
    await context.close();
    console.log(`PASS ${engine}: back while the offer still runs: chosen again → the same £56 page; original fare chosen → £70 at the asked time`);
  }
  // The normal fare chosen at payment, with the £56 page open and the offer still running: the page is not offered.
  {
    const { context, page } = await payThenComeBack(390, OFFER());
    await goOn(page, quoteOffer(page).locator("[data-smart-journey-book]"));
    await resumeText(page).waitFor();
    await page.locator("[data-smart-journey-use-normal]:visible").click();
    assert.equal(await resumeText(page).count(), 0, "normal fare chosen: the £56 page is not offered");
    await assertTotals(page, 390, 70, 0);
    assert.doesNotMatch(await bookingSummaryText(page), /\(Smart Journey\)|Smart Journey saving/, "nor its time or saving");
    await context.close();
  }
  // A different Smart Journey fare offered on the way back (the open page holds the first drive): choosing it is a new
  // page at that fare and time, never the old page at the old fare and time.
  {
    const later = OFFER({ token: "sjo1.ISOLATED-LATER-OFFER.SIGNATURE", priceGbp: 60, savingGbp: 10, pickupTime: "13:00" });
    const { context, page, seen } = await payThenComeBack(390, OFFER(), { offerAfterPayment: later });
    await quoteOffer(page).waitFor();
    assert.match(await quoteOffer(page).innerText(), /£60[\s\S]*Pickup at 13:00 instead of 11:00/);
    await goOn(page, quoteOffer(page).locator("[data-smart-journey-book]"));
    assert.equal(await resumeText(page).count(), 0, "the £56 page is not offered for another fare");
    assert.match(await bookingSummaryText(page), /13:00 \(Smart Journey\)/);
    await assertTotals(page, 390, 60, 10);
    await fillDetails(page);
    await payButton(page).click();
    await page.waitForURL(/\/pay\/card\//);
    assert.equal(seen.payments.length, 2, "a new payment page for the new fare");
    assert.equal(seen.payments[1].acceptedFinalAmountGbp, 60);
    assert.equal(seen.payments[1].smartJourneyOffer, "sjo1.ISOLATED-LATER-OFFER.SIGNATURE");
    assert.equal(seen.payments[1].supersedesCheckoutId, "cs_test_ISOLATED", "the old page is closed by the new one");
    await context.close();
  }
  // The page's own 30-minute payment window has closed: it is not offered; the normal fare, and the customer is told.
  {
    const expiresAt = new Date(Date.now() + 20_000).toISOString();
    const age = async (page) =>
      page.evaluate(() => {
        const key = "matni-open-checkout-v1";
        const open = JSON.parse(sessionStorage.getItem(key));
        open.openedAt = new Date(Date.now() - 31 * 60_000).toISOString();
        sessionStorage.setItem(key, JSON.stringify(open));
      });
    const { context, page } = await payThenComeBack(390, OFFER({ expiresAt }), { beforeBack: age });
    await page.waitForTimeout(Math.max(0, Date.parse(expiresAt) - Date.now()) + 1500);
    await goOn(page, mainContinue(page));
    await page.getByText(GONE).first().waitFor();
    assert.equal(await resumeText(page).count(), 0, "a page past its payment window is not offered");
    await assertTotals(page, 390, 70, 0);
    await context.close();
    console.log(`PASS ${engine}: open page with the normal fare chosen, another fare offered, or its window closed: never the old £56 page`);
  }
  // Back to a page the browser kept as it was (Safari's back-forward cache): the buttons work again and the same page
  // is offered, at the Smart Journey fare and at a normal fare.
  for (const offer of [OFFER(), null]) {
    const { context, page, seen } = await start({ width: 390, payment: "page", payPage: "204", offer });
    await goOn(page, offer ? quoteOffer(page).locator("[data-smart-journey-book]") : mainContinue(page));
    await fillDetails(page);
    await payButton(page).click();
    await until(() => seen.payPageLoads === 1, "the payment page was opened");
    await page.waitForFunction(() => /Preparing your secure payment/.test(document.body.innerText));
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    const saved = page.getByText(offer ? /Your booking details are saved for £56\./ : /Your booking details are saved for £70\./).first();
    await saved.waitFor();
    const again = page.getByRole("button", { name: "Continue to secure payment" });
    assert.equal(await again.isEnabled(), true, "not stuck on 'Opening secure payment…'");
    await again.click();
    await until(() => seen.payPageLoads === 2, "the same payment page again");
    assert.equal(seen.payments.length, 1, "no new payment page");
    await context.close();
  }
  console.log(`PASS ${engine}: back to a page the browser kept: buttons work again and the same page is offered`);

  // 5. The fare has gone when the payment page is made: normal quote, readable message, nothing charged.
  for (const width of [390, 1280]) {
    const { context, page, seen } = await start({ payment: "gone", width });
    await goOn(page, quoteOffer(page).locator("[data-smart-journey-book]"));
    await fillDetails(page);
    await payButton(page).click();
    const message = page.getByText(GONE).first();
    await message.waitFor();
    assert.equal(await page.locator("[data-smart-journey-offer]:visible").count(), 0, "the gone offer disappears");
    assert.equal(await payAmount(page), 70, "back to the normal fare, nothing charged");
    assert.equal(seen.payments.length, 1);
    await page.waitForTimeout(400);
    const contrast = await contrastOf(message);
    await shot(page, `${width}-5-gone`, message);
    assert.ok(contrast >= 4.5, `${width}px: the message must be readable (contrast ${contrast}:1, needs 4.5:1)`);
    await context.close();
    console.log(`PASS ${engine} ${width}px: a fare that has gone at payment returns the customer to the normal quote; readable (${contrast}:1)`);
  }

  // 6. Chosen, then the offer runs out before payment: normal fare, and the customer is told.
  {
    const { context, page, seen } = await start({ width: 390, offer: OFFER({ expiresAt: new Date(Date.now() + 25_000).toISOString() }) });
    await goOn(page, quoteOffer(page).locator("[data-smart-journey-book]"));
    assert.equal(await payAmount(page), 56);
    await page.getByText(GONE).first().waitFor({ timeout: 30_000 });
    assert.equal(await payAmount(page), 70, "the lapsed fare is never charged");
    assert.equal(await page.locator("[data-smart-journey-offer]:visible").count(), 0);
    await fillDetails(page);
    await payButton(page).click();
    await page.waitForTimeout(600);
    assert.equal(seen.payments[0].smartJourneyOffer, undefined, "no lapsed offer sent");
    assert.equal(seen.payments[0].acceptedFinalAmountGbp, 70);
    await context.close();
    console.log(`PASS ${engine}: a chosen fare that runs out before payment goes back to the normal fare, with the message`);
  }

  // 7. No offer: the quote screen and checkout are exactly as before.
  {
    const { context, page, seen } = await start({ offer: null });
    await page.waitForTimeout(600);
    assert.equal(await page.locator("[data-smart-journey-quote-offer]").count(), 0, "no offer: no panel");
    await goOn(page, mainContinue(page));
    await page.waitForTimeout(600);
    assert.equal(await page.locator("[data-smart-journey-offer]").count(), 0, "no offer: no card at all");
    assert.equal(await payAmount(page), 70);
    await fillDetails(page);
    await payButton(page).click();
    await page.waitForTimeout(600);
    assert.equal(seen.payments[0].smartJourneyOffer, undefined);
    assert.equal(seen.payments[0].acceptedFinalAmountGbp, 70);
    await context.close();
    console.log(`PASS ${engine}: without an offer the quote screen and checkout are exactly as before`);
  }

  // 8. Smart Journey matching unavailable (down, or hanging): the normal quote shows as fast as usual and the
  // customer can book at the normal fare straight away, without waiting for Smart Journey.
  {
    const baseline = await start({ offer: null });
    const normalMs = baseline.seen.quoteShownMs;
    await baseline.context.close();
    for (const offerMode of ["error", "hang"]) {
      const { context, page, seen } = await start({ offerMode });
      assert.ok(seen.quoteShownMs <= normalMs + 1500, `${offerMode}: the normal quote is not delayed (${seen.quoteShownMs} ms vs ${normalMs} ms normally)`);
      assert.equal(await page.locator("[data-smart-journey-quote-offer]").count(), 0, `${offerMode}: no panel`);
      await goOn(page, mainContinue(page));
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

  // 9. Airport collections: the landing time is never changed; a later meeting time is shown separately.
  {
    const { context, page } = await start({ offer: OFFER({ airportCollection: true, timeChanged: true, pickupTime: "11:45", requestedTime: "11:00" }) });
    const panel = quoteOffer(page);
    await panel.waitFor();
    assert.match(await panel.innerText(), /Your flight lands at 11:00\. Airport collection time: 11:45\. We still track your flight\./);
    assert.doesNotMatch(await panel.innerText(), /arrivals|meet & greet/i, "never implies Meet & Greet on a standard collection");
    await shot(page, "390-6-airport-collection", panel);
    await goOn(page, panel.locator("[data-smart-journey-book]"));
    assert.doesNotMatch(await bookingSummaryText(page), /\(Smart Journey\)/, "the booked landing time is not replaced");
    assert.equal(await payAmount(page), 56);
    await context.close();
    console.log(`PASS ${engine}: airport collection: landing time kept, collection time shown, no Meet & Greet implied, on the quote screen and at payment`);
  }
  {
    const { context, page } = await start({ offer: OFFER({ airportCollection: true, timeChanged: false, pickupTime: "11:00", requestedTime: "11:00" }) });
    const panel = quoteOffer(page);
    await panel.waitFor();
    const text = await panel.innerText();
    assert.match(text, /Your flight lands at 11:00\. Up to 60 minutes' complimentary waiting from landing is included\. We still track your flight\./);
    assert.ok(!/when you land|meets you at 11:00/.test(text), "no promise of collection at touchdown");
    assert.doesNotMatch(text, /arrivals|meet & greet/i, "never implies Meet & Greet on a standard collection");
    await context.close();
    console.log(`PASS ${engine}: airport collection at the landing time: up to 60 minutes' waiting, no collection at touchdown promised, no Meet & Greet implied`);
  }

  // 10. Other offer types use the same panel: an onward fare explains itself; per cent rounds to whole numbers. The
  // server's `onward` flag arrives with onward fares (#1304); every other offer is an empty drive or a return.
  {
    const { context, page } = await start({ offer: OFFER({ onward: true, priceGbp: 37, normalFareGbp: 47, savingGbp: 10, timeChanged: false, pickupTime: "11:00" }) });
    const text = await quoteOffer(page).innerText();
    assert.match(text, /Your driver has another job ending near your pickup\./);
    assert.match(text, /You save £10 \(21%\)/);
    assert.match(text, /Pickup at your chosen time, 11:00\./);
    await context.close();
    console.log(`PASS ${engine}: onward fares explained; saving per cent rounded (10 of 47 = 21%)`);
  }

  // 11. The glow: on normally, off when the device asks for reduced motion.
  for (const reducedMotion of ["no-preference", "reduce"]) {
    const { context, page } = await start({ reducedMotion });
    const name = await quoteOffer(page).locator("[data-smart-journey-book]").evaluate((el) => getComputedStyle(el).animationName);
    assert.equal(name, reducedMotion === "reduce" ? "none" : "empty-run-glow");
    await context.close();
  }
  console.log(`PASS ${engine}: the button glows gently, and stays still for reduced motion`);
} finally {
  await Promise.allSettled(browsers.map((b) => b.close()));
  for (const s of servers) s.close();
}
