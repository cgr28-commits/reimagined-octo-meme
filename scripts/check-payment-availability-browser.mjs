/**
 * "We couldn't check availability" at payment (#1343, #1349), in a real browser against the static export: the customer
 * is told no payment was taken, nothing they entered is lost (both legs, contact and flight details, terms), and
 * pressing Pay again sends the very same booking. The website's return booking and a personal quote link.
 * Everything is answered here; made-up customer, no payment.
 *   PLAYWRIGHT_BROWSER=chromium|webkit  npx tsx scripts/check-payment-availability-browser.mjs   (needs GITHUB_PAGES=true npm run build)
 */
import { chooseVehicle } from './playwright-choose-vehicle.mjs';
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from "../shared/owner-pricing-config";
import { AVAILABILITY_UNKNOWN_BODY } from "../workers/addresses/src/availability-known";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { standardFareTestDate } from "./lib/standard-fare-date";
import { setQuoteCount } from "./playwright-quote-count.mjs";

const { chromium, webkit, devices } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(`${process.env.PLAYWRIGHT_MODULE}/index.mjs`).href : "playwright");
const engine = process.env.PLAYWRIGHT_BROWSER || "chromium";
const SHOTS = `test-results/payment-availability/${engine}`;
await fs.mkdir(SHOTS, { recursive: true });
const root = path.resolve("out");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".webp": "image/webp", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const server = http.createServer(async (req, res) => {
  try {
    let pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    if (pathname.endsWith("/")) pathname += "index.html";
    const file = path.resolve(root, "." + pathname);
    if (!file.startsWith(root + path.sep)) throw Error("path");
    const data = await fs.readFile(file);
    res.setHeader("Content-Type", TYPES[path.extname(file)] || "application/octet-stream");
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const customer = fictionalCustomer(0);
const DATE = standardFareTestDate(9, "11:00");
const BACK = standardFareTestDate(16, "11:00");
const PLACES = {
  lisburn: { placeId: "test-lisburn", formattedAddress: "Market Square, Lisburn BT28 1AG, UK", placeName: "Market Square, Lisburn", lat: 54.5112, lng: -6.0432, countryCode: "GB", postalCode: "BT28 1AG" },
  newry: { placeId: "test-newry", formattedAddress: "Hill Street, Newry BT34 1AR, UK", placeName: "Hill Street, Newry", lat: 54.1751, lng: -6.3402, countryCode: "GB", postalCode: "BT34 1AR" },
};
const personalQuote = {
  code: "ISOLATED", customerName: "", agreedAmount: 140, amountLabel: "£140", expiresOn: "2099-01-01", singleUse: true,
  pickupLabel: "Fictional House, Main Street, Newcastle BT33 0AD, UK", dropoffLabel: "Belfast International Airport, Airport Rd, Aldergrove BT29 4AB, UK",
  journey: { passengers: 2, suitcases: 1, vehicle: "Standard Saloon (1–4 passengers)" },
};

const browser = await { chromium, webkit }[engine].launch();
/** A page whose first payment request is refused as "not checked" and whose second is accepted. */
async function open(width, url) {
  const profile = width < 768 ? { ...devices["iPhone 13"], viewport: { width, height: 844 } } : { viewport: { width, height: 900 } };
  const context = await browser.newContext({ ...profile, reducedMotion: "reduce", locale: "en-GB", timezoneId: "Europe/London" });
  const seen = { payments: [], opened: 0 };
  await context.route("**/*", async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (u.origin === base) {
      if (u.pathname.startsWith("/pay/card")) {
        seen.opened += 1;
        return route.fulfill({ contentType: "text/html", body: "<p>Isolated payment page</p>" });
      }
      return route.continue();
    }
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (u.pathname.includes("/route/v1/driving")) return json({ code: "Ok", routes: [{ distance: 62000, duration: 2900, geometry: { coordinates: [[-5.93, 54.6], [-6.34, 54.18]], type: "LineString" } }] });
    if (u.pathname.endsWith("/addresses")) {
      const id = u.searchParams.get("id");
      const place = id === PLACES.newry.placeId || /newry/i.test(u.searchParams.get("q") || "") ? PLACES.newry : PLACES.lisburn;
      if (id) return json({ ...place, address: place.formattedAddress, provider: "google" });
      return json({ suggestions: [{ id: place.placeId, label: place.formattedAddress, mainText: place.placeName, secondaryText: "Northern Ireland" }] });
    }
    if (u.pathname.endsWith("/pricing/public")) return json({ config: toPublicOwnerPricingConfig(defaultOwnerPricingSettings()) });
    if (u.pathname.endsWith("/quote/availability")) return json({ ok: true, enforced: true, blocked: false, available: true, customerMessage: null, alternativeTimes: [] });
    if (u.pathname.endsWith("/by-token")) return json({ ok: true, quote: personalQuote });
    if (u.pathname.endsWith("/quote/smart-journey")) return json({ offer: null });
    if (u.pathname.endsWith("/quote/calculate")) {
      const j = req.postDataJSON();
      const fare = j.returnJourney ? 133 : 70;
      return json({ ok: true, amount: fare, amountLabel: `£${fare}`, vehicleType: j.vehicleType, vehicleChoice: "Saloon", premiumApplied: false, returnJourney: Boolean(j.returnJourney), journeyFareGbp: fare, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0, distanceKm: 62, durationMinutes: 48, quoteReceipt: "v4-optional-terminal-access.ISOLATED.RECEIPT" });
    }
    if (req.method() === "POST" && /\/payments$/.test(u.pathname)) {
      seen.payments.push(req.postDataJSON());
      if (seen.payments.length === 1) return json(AVAILABILITY_UNKNOWN_BODY, 409);
      return json({ ok: true, paymentUrl: `${base}/pay/card/?checkout=cs_test_ISOLATED`, checkoutId: "cs_test_ISOLATED", checkoutReference: "MATNI-ISOLATED-TEST", amount: 133 });
    }
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  await page.goto(base + url);
  await page.getByRole("button", { name: "Decline all", exact: true }).click();
  return { context, page, seen };
}

/** Everything the form holds: every box, list and tick, in order. */
const held = (page, form) => form.locator("input, select, textarea").evaluateAll((els) => els.map((el) => [el.id || el.name || el.getAttribute("aria-label") || el.type, el.type === "checkbox" || el.type === "radio" ? el.checked : el.value]));

async function refusedThenPaid({ page, seen }, name, form, pay, booked) {
  const before = await held(page, form);
  const address = page.url();
  await pay.click();
  const message = page.getByText(AVAILABILITY_UNKNOWN_BODY.error, { exact: true }).first();
  await message.waitFor();
  assert.deepEqual([seen.payments.length, seen.opened], [1, 0], `${name}: one request, no payment page`);
  assert.equal(page.url(), address, `${name}: still on the same page`);
  assert.deepEqual(await held(page, form), before, `${name}: everything entered is still there`);
  await message.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: `${SHOTS}/${name.replace(/\W+/g, "-")}.png` });
  assert.ok(await pay.isEnabled(), `${name}: they can press Pay again`);
  await pay.click();
  for (let i = 0; i < 100 && !(seen.payments.length === 2 && seen.opened); i += 1) await page.waitForTimeout(100);
  assert.deepEqual([seen.payments.length, seen.opened > 0], [2, true], `${name}: the second try goes on to payment`);
  const [first, second] = seen.payments.map((body) => ({ ...body, redirectUrl: "", booking: { ...body.booking, termsAcceptedAt: Boolean(body.booking.termsAcceptedAt) } }));
  assert.deepEqual(second, first, `${name}: the very same booking`);
  for (const [key, value] of Object.entries(booked)) assert.equal(second.booking[key], value, `${name}: ${key}`);
  console.log(`PASS ${engine} ${name}: ${before.length} fields kept, the same booking sent again and accepted`);
}

try {
  for (const width of [390, 1280]) {
    const site = await open(width, "/");
    const { page } = site;
    await page.getByRole("button", { name: /^Return\b/ }).first().click();
    for (const [id, text] of [["pickup", "Market Square Lisburn"], ["dropoff", "Newry"]]) {
      const input = page.locator("#" + id);
      await input.fill(text);
      await page.locator(`[id="${await input.getAttribute("aria-controls")}"]`).getByRole("button").first().click();
    }
    await setQuoteCount(page, "passengers", 2);
    await setQuoteCount(page, "suitcases", 1);
    for (const [id, value] of [["date", DATE], ["time", "11:00"], ["returnDate", BACK], ["returnTime", "15:30"]]) await page.locator("#" + id).fill(value);
    await page.getByRole("button", { name: /Get My Fixed Price/ }).last().click(); await chooseVehicle(page);
    await page.locator("button:visible").filter({ hasText: /Continue to (?:booking|travel) details|BOOK THIS TRANSFER/i }).first().click();
    await page.locator("#name").fill(customer.name);
    await page.locator("#mobile").fill(customer.mobile);
    await page.locator("#email").fill(customer.email);
    const form = page.locator("form").filter({ has: page.locator("#name") });
    const full = form.getByRole("button", { name: /Pay in Full Online/ });
    if (await full.count()) await full.first().click();
    await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
    const updated = page.getByRole("checkbox", { name: "I confirm the updated price." });
    if (await updated.count()) await updated.check();
    await refusedThenPaid(site, `website return ${width}px`, form, page.getByRole("button", { name: /Pay £.*Confirm Booking/ }).first(), {
      customerName: customer.name, customerEmail: customer.email, returnJourney: true, tripDate: DATE, tripTime: "11:00", returnDate: BACK, returnTime: "15:30", passengers: 2, suitcases: 1,
    });
    await site.context.close();

    const link = await open(width, "/personal-quote/?t=ISOLATED-TEST-TOKEN");
    const quote = link.page.locator("form").filter({ has: link.page.locator("#personal-quote-date") });
    await quote.getByLabel("Full name").fill(customer.name);
    await quote.getByLabel("Email", { exact: true }).fill(customer.email);
    await quote.getByLabel("Mobile", { exact: true }).fill(customer.mobile);
    await quote.locator("#personal-quote-date").fill(DATE);
    await quote.locator("#personal-quote-time").fill("08:00");
    await quote.getByRole("checkbox", { name: "Return journey" }).check();
    await quote.locator("#personal-quote-return-date").fill(BACK);
    await quote.locator("#personal-quote-return-time").fill("16:45");
    await quote.getByLabel(/Return flight number/).fill("EI456");
    await quote.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
    await refusedThenPaid(link, `personal quote return ${width}px`, quote, quote.getByRole("button", { name: /^Pay £/ }), {
      customerName: customer.name, customerEmail: customer.email, returnJourney: true, tripDate: DATE, tripTime: "08:00", returnDate: BACK, returnTime: "16:45", returnFlightNumber: "EI456",
    });
    assert.equal(link.seen.payments[1].personalQuoteCode, personalQuote.code);
    await link.context.close();
  }
} finally {
  await browser.close();
  server.close();
}
