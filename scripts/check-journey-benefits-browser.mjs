/**
 * The benefits beside the calculator follow the customer's journey (owner, 17 Dec 2026), and a quote
 * still works from start to finish. Phone, tablet and desktop. Stops at the customer-details step:
 * no booking, payment, saved quote, email or tracking request can leave the browser.
 *
 *   TEST_BASE_URL=http://localhost:3000 node --import tsx scripts/check-journey-benefits-browser.mjs
 *   PLAYWRIGHT_BROWSER=webkit   Safari's engine
 *   LIVE_QUOTES=1               real address search and real prices from the live service (read only)
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { chromium, webkit } from "playwright";
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from "../shared/owner-pricing-config";
import { JOURNEY_BENEFITS, JOURNEY_BENEFIT_TEXT } from "../src/lib/journey-benefits";
import { skipCookieConsent } from "./playwright-cookie-consent.mjs";
import { setQuoteCount } from "./playwright-quote-count.mjs";

const base = process.env.TEST_BASE_URL || "http://localhost:3000";
const engine = process.env.PLAYWRIGHT_BROWSER || "chromium";
const live = process.env.LIVE_QUOTES === "1";
const output = `test-results/journey-benefits/${live ? "live-" : ""}${engine}`;
await fs.mkdir(output, { recursive: true });

const pricing = toPublicOwnerPricingConfig(defaultOwnerPricingSettings());
pricing.evening = { ...pricing.evening, enabled: true, surchargeRate: 0.1 };
const PLACES = {
  hall: { id: "test-city-hall", q: "Belfast City Hall", label: "Belfast City Hall, Donegall Square, Belfast BT1 5GS, UK", lat: 54.5964, lng: -5.9302, postcode: "BT1 5GS", pick: /Belfast City Hall/ },
  station: { id: "test-station", q: "Belfast Grand Central Station", label: "Belfast Grand Central Station, Weavers Cross, Belfast BT12 5AX, UK", lat: 54.5949, lng: -5.9395, postcode: "BT12 5AX", pick: /Grand Central Station/ },
  home: { id: "test-home", q: "Titanic Belfast", label: "Titanic Belfast, 1 Olympic Way, Belfast BT3 9EP, UK", lat: 54.6081, lng: -5.9100, postcode: "BT3 9EP", pick: /Titanic Belfast/ },
};
const details = (p) => ({ placeId: p.id, address: p.label, formattedAddress: p.label, label: p.label, placeName: p.q, name: p.q, lat: p.lat, lng: p.lng, postalCode: p.postcode, postcode: p.postcode, countryCode: "GB", locality: "Belfast", streetNumber: "1" });
const READ_ONLY_POSTS = /^\/(api\/)?quote\/(calculate|availability)$/;

const titles = (type, size) => JOURNEY_BENEFITS[type][size].map((id) => JOURNEY_BENEFIT_TEXT[id].title);
const browser = await { chromium, webkit }[engine].launch();
const results = [];
const pass = (text) => { results.push(text); console.log("PASS", text); };

try {
  for (const [name, width, height] of [["phone", 390, 844], ["tablet", 820, 1180], ["desktop", 1440, 900]]) {
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
    await skipCookieConsent(context);
    const quotes = [], blockedWrites = [], errors = [];
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === new URL(base).origin) return route.continue();
      const json = (body) => route.fulfill({ contentType: "application/json", headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" }, body: JSON.stringify(body) });
      const calculate = /\/quote\/calculate$/.test(url.pathname) && request.method() === "POST";
      if (calculate) quotes.push(request.postDataJSON());
      const write = !["GET", "OPTIONS", "HEAD"].includes(request.method()) && !READ_ONLY_POSTS.test(url.pathname);
      if (write) { blockedWrites.push(url.pathname); return route.abort(); }
      if (live) return /workers\.dev$|router\.project-osrm\.org$/.test(url.hostname) ? route.continue() : route.abort();
      if (url.pathname.includes("/route/v1/driving")) return json({ code: "Ok", routes: [{ distance: 26000, duration: 1800, geometry: { coordinates: [[-5.93, 54.59], [-6.21, 54.65]], type: "LineString" } }] });
      if (url.pathname.endsWith("/addresses")) {
        const id = url.searchParams.get("id");
        if (id) return json(details(Object.values(PLACES).find((p) => p.id === id) ?? PLACES.hall));
        const text = [...url.searchParams.values()].join(" ").toLowerCase();
        const found = Object.values(PLACES).filter((p) => text.includes(p.q.toLowerCase()));
        return json({ suggestions: found.map((p) => ({ id: p.id, label: p.label, mainText: p.q, secondaryText: p.label.split(", ").slice(1).join(", ") })) });
      }
      if (url.pathname === "/pricing/public") return json({ ok: true, config: pricing });
      if (url.pathname === "/quote/availability") return json({ blocked: false, available: true, alternativeTimes: [] });
      if (calculate) {
        const j = request.postDataJSON();
        return json({ ok: true, amount: 60, journeyFareGbp: 60, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0, vehicleType: j.vehicleType, returnJourney: Boolean(j.returnJourney), distanceKm: 26, durationMinutes: 30 });
      }
      return route.abort();
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    // Diagnostics only (temporary branch): what the live service answered, and how quickly.
    // Nothing here changes what counts as a pass. Only this check's own test journey is logged.
    const liveReplies = [];
    const stamp = () => new Date().toISOString().slice(11, 23);
    page.on("response", async (response) => {
      try {
        const url = new URL(response.url());
        const quoteCall = /\/quote\/(calculate|availability)$/.test(url.pathname) && response.request().method() === "POST";
        const routeCall = /router\.project-osrm\.org$/.test(url.hostname);
        if (!quoteCall && !routeCall) return;
        const entry = { at: stamp(), call: quoteCall ? url.pathname : "osrm route", status: response.status(), firstByteMs: Math.round(response.request().timing().responseStart) };
        liveReplies.push(entry);
        if (quoteCall) {
          const body = await response.json().catch(() => null);
          if (body) Object.assign(entry, { ok: body.ok, reason: body.reason, message: body.message, amount: body.amount, blocked: body.blocked });
        }
      } catch { /* diagnostics must never fail the check */ }
    });
    page.on("requestfailed", (request) => {
      try {
        const url = new URL(request.url());
        const blockedByThisCheck = !["GET", "OPTIONS", "HEAD"].includes(request.method()) && !READ_ONLY_POSTS.test(url.pathname);
        if (/workers\.dev$|router\.project-osrm\.org$/.test(url.hostname) && !blockedByThisCheck) {
          liveReplies.push({ at: stamp(), call: `${url.hostname}${url.pathname.slice(0, 40)}`, failed: request.failure()?.errorText ?? "failed" });
        }
      } catch { /* diagnostics must never fail the check */ }
    });

    const size = name === "desktop" ? "desktop" : "compact";
    const selector = size === "desktop" ? "[data-desktop-benefits-list] strong" : "[data-d2-benefits] li > span";
    const expectBenefits = async (type, what) => {
      const want = titles(type, size);
      await page.waitForFunction(([s, w]) => {
        const seen = [...document.querySelectorAll(s)].filter((e) => e.getClientRects().length).map((e) => e.textContent.trim());
        return JSON.stringify(seen) === JSON.stringify(w);
      }, [selector, want], { timeout: 15000 }).catch(async () => {
        const got = await page.locator(selector).allInnerTexts();
        assert.deepEqual(got, want, `${name}: ${what}`);
      });
      pass(`${engine} ${name}: ${what} -> ${type}`);
    };
    const open = async (path) => {
      await page.goto(base + path);
      await page.locator("#quote-section-passengers").waitFor();
      await page.waitForTimeout(700);
    };
    const swap = () => page.getByRole("button", { name: "Swap pickup and drop-off" }).filter({ visible: true }).first().click();
    const choose = async (field, place) => {
      await page.locator(`#${field}`).fill("");
      await page.locator(`#${field}`).pressSequentially(place.q, { delay: 40 });
      await page.getByRole("button", { name: place.pick }).filter({ visible: true }).first().click({ timeout: 20000 });
      await page.waitForTimeout(400);
    };

    // 1. Pages that open with an airport already filled in, swapped there and back.
    for (const [path, first, swapped] of [
      ["/airports/belfast-international/", "airport-departure", "airport-collection"],
      ["/airports/belfast-city/", "airport-departure", "airport-collection"],
      ["/transfers/belfast-to-dublin-airport/", "airport-departure", "airport-collection"],
      ["/transfers/dublin-airport-to-belfast/", "airport-collection", "airport-departure"],
      ["/transfers/dungannon-to-dublin-airport/", "airport-departure", "airport-collection"],
    ]) {
      await open(path);
      await expectBenefits(first, `${path} as opened`);
      await swap();
      await expectBenefits(swapped, `${path} swapped`);
      if (path === "/airports/belfast-international/") await page.screenshot({ path: `${output}/${name}-swapped.png` });
      await swap();
      await expectBenefits(first, `${path} swapped back`);
    }
    await open("/transfers/dungannon-to-dublin-airport/?from=airport");
    await expectBenefits("airport-collection", "town page opened with ?from=airport");
    await open("/airports/belfast-international/");
    await page.getByRole("button", { name: /^Return/ }).filter({ visible: true }).first().click();
    await expectBenefits("general", "return that includes an airport pickup");

    // 2. Journeys the customer builds.
    await open("/");
    await expectBenefits("general", "homepage before any choice");
    await choose("pickup", PLACES.hall);
    await choose("dropoff", PLACES.home);
    await expectBenefits("city", "address to address");
    await open("/belfast-grand-central-station-taxi/");
    await expectBenefits("station", "Grand Central as opened");
    await choose("pickup", PLACES.station);
    await choose("dropoff", PLACES.home);
    await expectBenefits("station", "station to an address");

    // 3. A full quote in each direction, stopping at the customer-details step.
    for (const direction of ["to the airport", "from the airport"]) {
      await open("/airports/belfast-international/");
      if (direction === "from the airport") await swap();
      await choose(direction === "to the airport" ? "pickup" : "dropoff", PLACES.hall);
      await expectBenefits(direction === "to the airport" ? "airport-departure" : "airport-collection", `quote ${direction}`);
      const date = new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10);
      const before = quotes.length;
      await page.locator("#date").fill(date);
      await page.locator("#time").fill("12:00");
      await setQuoteCount(page, "passengers", 2);
      await setQuoteCount(page, "suitcases", 2);
      await page.getByRole("button", { name: /Get My Fixed Price/ }).last().click();
      const fare = page.locator('[data-quote-fare-status="ready"]');
      const repliesBefore = liveReplies.length;
      const clickedAt = Date.now();
      await fare.waitFor({ state: "attached", timeout: 45000 }).catch(async (error) => {
        const shown = await page.locator("[data-quote-fare-status]").evaluateAll((all) => all.map((e) => `${e.getAttribute("data-quote-fare-status")}: ${e.textContent.trim().slice(0, 140)}`)).catch(() => []);
        const alerts = await page.locator('[role="alert"], [aria-live="assertive"], [aria-invalid="true"]').evaluateAll((all) => all.filter((e) => e.getClientRects().length).map((e) => `${e.id || e.tagName}: ${e.textContent.trim().slice(0, 140)}`)).catch(() => []);
        console.log(`DIAGNOSTIC ${name} quote ${direction}: no price after 45s. Price area shows: ${JSON.stringify(shown)}`);
        console.log(`DIAGNOSTIC ${name} quote ${direction}: messages on the page: ${JSON.stringify(alerts)}`);
        console.log(`DIAGNOSTIC ${name} quote ${direction}: live replies since the click: ${JSON.stringify(liveReplies.slice(repliesBefore))}`);
        console.log(`DIAGNOSTIC ${name} quote ${direction}: price requests sent: ${quotes.length - before}`);
        await page.screenshot({ path: `${output}/${name}-quote-${direction.split(" ")[0]}-timeout.png`, fullPage: true }).catch(() => {});
        throw error;
      });
      if (live) console.log(`INFO ${name} quote ${direction}: price shown ${Date.now() - clickedAt} ms after the click; live replies: ${JSON.stringify(liveReplies.slice(repliesBefore))}`);
      const price = (await fare.textContent()).trim();
      assert.match(price, /^£\d+(\.\d{2})?$/);
      const sent = quotes.slice(before);
      assert.ok(sent.some((q) => q.outboundDate === date && q.outboundTime === "12:00"), `the price request carries the date and time: ${JSON.stringify(sent.map((q) => [q.outboundDate, q.outboundTime]))}`);
      await page.screenshot({ path: `${output}/${name}-quote-${direction.split(" ")[0]}.png` });
      await page.getByRole("button", { name: /^(BOOK THIS TRANSFER|Continue (with|to booking))/ }).filter({ visible: true }).first().click();
      await page.locator("#name").waitFor({ state: "visible", timeout: 20000 });
      pass(`${engine} ${name}: ${live ? "live" : "test"} quote ${direction}: ${price}, reaches customer details, nothing submitted`);
    }
    assert.deepEqual(blockedWrites.filter((p) => /checkout|booking|payment|short-notice|stripe/i.test(p)), [], "no booking or payment request is even attempted");
    assert.deepEqual(errors, [], "no page errors");
    await context.close();
  }
} finally {
  await fs.writeFile(`${output}/results.json`, JSON.stringify(results, null, 2));
  await browser.close();
}
console.log(`Journey benefits browser check passed (${results.length} checks, ${engine}${live ? ", live prices" : ""}).`);
