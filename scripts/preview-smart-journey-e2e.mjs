#!/usr/bin/env node
/**
 * Smart Journey Stage 2c: the complete customer journey on the ISOLATED staging Worker, Stripe TEST mode.
 *
 *   owner: Smart Journey on, offers switch on, activation (dry run, then protect), planned empty drives
 *   customer (browser): normal quote → optional Smart Journey card → choose → details → pay with Stripe's
 *     test card → confirmation page
 *   then, at the API: simultaneous bookings of one offer, a payment in progress when the emergency switch
 *   is pressed, an owner drive deleted while its payment page is open, a normal booking with reservations
 *   enforced (and a clash refused), and an offer used after it expired.
 *
 * Safety (same rules as preview-sandbox-journey.mjs):
 *  - refuses any Worker except the isolated staging Worker; refuses unless it reports Stripe TEST keys;
 *  - only Stripe's published test card is ever typed; the customer is the staging tester inbox only;
 *  - the website is built against the staging Worker and served on this machine; requests for the live
 *    website's address are answered from that local build, and the live Worker is blocked outright;
 *  - no secret, address or token is printed.
 *
 * Needs: PREVIEW_WORKER_URL, PREVIEW_OWNER_KEY, PREVIEW_TESTER_EMAIL, the built site in ./out.
 */
import { chooseVehicle } from './playwright-choose-vehicle.mjs';
import http from "node:http";
import { appendFileSync, mkdirSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

const STAGING_WORKER = /^https:\/\/reimagined-octo-meme-bespoke-preview\.[a-z0-9-]+\.workers\.dev$/;
const LIVE_SITE = "https://www.myairporttaxini.co.uk";
const LIVE_WORKER = "https://reimagined-octo-meme.cgr28.workers.dev";
const TEST_CARD = { number: "4242424242424242", expiry: "1234", cvc: "123", postcode: "BT1 5GS" };
// Lisburn → Newry: no airport in either name, so the address can never be read as Belfast City Airport.
// Real places (looked up through the staging Worker's address search), because the payment step re-checks
// the route from the place IDs and never trusts coordinates sent by the browser.
let CITY = { label: "Market Square, Lisburn" };
let NEWRY = { label: "Hill Street, Newry" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isoDate = (daysAhead) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + daysAhead * 86_400_000));
class Stop extends Error {}

const WORKER = (process.env.PREVIEW_WORKER_URL || "").replace(/\/+$/, "");
const SITE_ORIGIN = (process.env.PREVIEW_SITE_ORIGIN || "https://matni-bespoke-preview.pages.dev").replace(/\/+$/, "");
const OWNER_KEY = (process.env.PREVIEW_OWNER_KEY || "").trim();
const TESTER = (process.env.PREVIEW_TESTER_EMAIL || "").split(",")[0].trim().toLowerCase();
const OUT_DIR = path.resolve(process.env.SITE_OUT_DIR || "out");
const SHOTS = path.resolve(process.env.SJ_SHOTS || "shots/staging");
// A fresh day each run (changes every run), so a previous run's still-open payment page or test booking
// (which the reservation system rightly protects) never blocks this one.
// Three consecutive test days with nothing on them yet (chosen at the start of the run, see pickTestDays):
// earlier runs' paid bookings and drives stay in staging and are rightly protected.
let BASE = 12;
let DAY = isoDate(BASE);
const startedAt = Date.now();

const results = [];
const secrets = [OWNER_KEY, TESTER].filter((s) => s.length >= 4);
const safe = (t) => secrets.reduce((a, s) => a.split(s).join("***"), String(t));
const record = (name, outcome, detail = "") => {
  results.push({ name, outcome, detail: safe(detail) });
  console.log(`${outcome.padEnd(10)} ${name}${detail ? ` — ${safe(detail)}` : ""}`);
};
const need = (c, m) => {
  if (!c) throw new Stop(m);
};

async function api(method, route, { body, owner, noOrigin } = {}) {
  const headers = noOrigin ? { Accept: "application/json" } : { Accept: "application/json", Origin: SITE_ORIGIN };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (owner) headers["X-Owner-Key"] = OWNER_KEY;
  const r = await fetch(`${WORKER}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: r.status, json };
}

function startStaticServer(root) {
  const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon", ".woff2": "font/woff2", ".txt": "text/plain" };
  const server = http.createServer(async (req, res) => {
    try {
      let rel = decodeURIComponent(new URL(req.url || "/", "http://127.0.0.1").pathname);
      if (rel.endsWith("/")) rel += "index.html";
      let file = path.join(root, rel);
      if (file !== root && !file.startsWith(root + path.sep)) return res.writeHead(403).end();
      let info = await stat(file).catch(() => null);
      if (info?.isDirectory()) {
        file = path.join(file, "index.html");
        info = await stat(file).catch(() => null);
      }
      if (!info) {
        res.writeHead(404, { "Content-Type": types[".html"] });
        return res.end(await readFile(path.join(root, "404.html")).catch(() => "Not found"));
      }
      res.writeHead(200, { "Content-Type": types[path.extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-store" });
      res.end(await readFile(file));
    } catch {
      res.writeHead(500).end();
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` })));
}

const NUMBER_FIELD = 'input[name="number"], #Field-numberInput, input[autocomplete="cc-number"]';
const isStripeFrame = (f) => /^https:\/\/([a-z0-9-]+\.)*stripe\.com\//.test(f.url());
async function findCardFrame(page) {
  const deadline = Date.now() + 60_000;
  let openedCard = false;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      if (!isStripeFrame(frame)) continue;
      const field = frame.locator(NUMBER_FIELD).first();
      if ((await field.count().catch(() => 0)) > 0 && (await field.isVisible().catch(() => false))) return frame;
    }
    if (!openedCard && Date.now() > deadline - 50_000) {
      for (const frame of page.frames()) {
        if (!isStripeFrame(frame) || !/elements-inner-payment/.test(frame.url())) continue;
        // The sandbox may recognise the tester inbox as a Link customer and offer its saved card.
        // The journey always pays with Stripe's test card instead: choose "another way" / "Card".
        const option = frame
          .locator('[data-testid="card"], [data-testid="card-accordion-item-button"], #card-tab, button[value="card"], [role="button"][aria-label^="Card" i], [role="tab"][aria-label^="Card" i]')
          .or(frame.getByRole("button", { name: /pay another way|use (a )?different|another (card|payment)|new card|other payment|log ?out|not you/i }))
          .or(frame.getByText(/^(pay another way|use a different (card|payment method)|card|not you\?)$/i))
          .first();
        if ((await option.count().catch(() => 0)) > 0 && (await option.isVisible().catch(() => false))) {
          await option.click({ timeout: 3000 }).catch(() => undefined);
          openedCard = true;
          await sleep(1500);
        }
      }
    }
    await sleep(500);
  }
  return null;
}
async function describeFrames(page) {
  const lines = [];
  for (const frame of page.frames()) {
    let where = "";
    try {
      const url = new URL(frame.url());
      where = `${url.origin}${url.pathname}`.slice(0, 90);
    } catch {
      where = frame.url().slice(0, 60);
    }
    if (!isStripeFrame(frame)) {
      lines.push(`- ${where}`);
      continue;
    }
    const controls = await frame
      .evaluate(() =>
        Array.from(document.querySelectorAll("input, select, button, a, [role=button], [role=tab], [role=link], [role=radio]"))
          .slice(0, 40)
          .map((el) => {
            const attr = (name) => el.getAttribute(name);
            const visible = el instanceof HTMLElement && el.offsetParent !== null;
            return [el.tagName.toLowerCase(), attr("name") && `name=${attr("name")}`, el.id && `id=${el.id}`, attr("type") && `type=${attr("type")}`, attr("data-testid") && `testid=${attr("data-testid")}`, attr("aria-label") && `label=${String(attr("aria-label")).slice(0, 40)}`, attr("value") && el.tagName === "BUTTON" && `value=${attr("value")}`, visible ? "visible" : "hidden"]
              .filter(Boolean)
              .join(" ");
          }),
      )
      .catch(() => []);
    const words = /elements-inner-payment|elements-inner-express/.test(where)
      ? await frame.evaluate(() => (document.body?.innerText || "").replace(/\s+/g, " ").replace(/\S+@\S+/g, "[email]").slice(0, 400)).catch(() => "")
      : "";
    lines.push(`- ${where}${controls.length ? `\n    ${controls.join("\n    ")}` : " (no controls)"}${words ? `\n    text: ${words}` : ""}`);
  }
  return lines.join("\n").slice(0, 6000);
}
async function typeInto(frame, selector, value) {
  const field = frame.locator(selector).first();
  await field.waitFor({ state: "visible", timeout: 20_000 });
  await field.click();
  await field.pressSequentially(value, { delay: 40 });
}

/** A browser whose every request stays on this machine or goes to the staging Worker / Stripe test mode. */
async function newContext(browser, server, device) {
  const context = await browser.newContext({ ...device, locale: "en-GB", timezoneId: "Europe/London" });
  await context.addInitScript(() => {
    try {
      window.localStorage.setItem("matni-cookie-consent-v1", "rejected");
    } catch {
      /* ignore */
    }
  });
  const seen = { payments: [] };
  await context.route(`${LIVE_WORKER}/**`, (route) => {
    console.log("LIVE-WORKER-BLOCKED", new URL(route.request().url()).pathname);
    return route.abort();
  });
  await context.route(`${WORKER}/**`, async (route) => {
    const request = route.request();
    const origin = request.headers().origin || server.origin;
    const cors = { "access-control-allow-origin": origin, "access-control-allow-headers": request.headers()["access-control-request-headers"] || "content-type", "access-control-allow-methods": "GET,POST,OPTIONS" };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const sent = request.headers();
    const headers = { Accept: sent.accept || "application/json", Origin: SITE_ORIGIN, Referer: `${SITE_ORIGIN}/` };
    if (sent["content-type"]) headers["Content-Type"] = sent["content-type"];
    const body = request.postDataBuffer();
    if (request.method() === "POST" && /\/payments$/.test(new URL(request.url()).pathname)) {
      try {
        seen.payments.push(JSON.parse(body.toString()));
      } catch {
        /* ignore */
      }
    }
    try {
      const upstream = await fetch(request.url(), { method: request.method(), headers, body: body && body.length ? body : undefined });
      const upstreamText = await upstream.text();
      if (/confirm/i.test(new URL(request.url()).pathname)) {
        console.log("CONFIRM-CALL", new URL(request.url()).pathname, upstream.status, upstreamText.replace(/\S+@\S+/g, "[email]").slice(0, 400));
      }
      return route.fulfill({ status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") || "application/json", "cache-control": "no-store", ...cors }, body: upstreamText });
    } catch {
      return route.abort();
    }
  });
  // No backup emails from the test browser (staging cannot send mail; the Worker already reported it).
  for (const mail of ["https://api.web3forms.com/**", "https://formsubmit.co/**"]) await context.route(mail, (route) => route.abort());
  // The live website's address (payment page, return page) is answered from the local staging build.
  for (const live of [`${LIVE_SITE}/**`, "https://myairporttaxini.co.uk/**"]) {
    await context.route(live, async (route) => {
      const u = new URL(route.request().url());
      const local = await fetch(`${server.origin}${u.pathname}${u.search}`);
      return route.fulfill({ status: local.status, headers: { "content-type": local.headers.get("content-type") || "text/html" }, body: Buffer.from(await local.arrayBuffer()) });
    });
  }
  return { context, seen };
}

async function payOnCardPage(page) {
  await page.locator("[data-stripe-pay]").first().waitFor({ state: "attached", timeout: 45_000 });
  const pay = page.getByRole("button", { name: /^Pay\b/ });
  try {
    await pay.waitFor({ state: "visible", timeout: 60_000 });
  } catch {
    await page.screenshot({ path: `${SHOTS}/card-page-not-ready.png`, fullPage: true }).catch(() => undefined);
    const state = await page.locator("[data-stripe-pay]").first().getAttribute("data-stripe-pay").catch(() => "unknown");
    const alert = await page.locator('[role="alert"]').first().innerText().catch(() => "");
    const text = (await page.locator("main").first().innerText().catch(() => "")).replace(/\s+/g, " ").replace(/\S+@\S+/g, "[email]").slice(0, 300);
    throw new Stop(`the card page did not become ready (state: ${state}${alert ? `, message: ${alert.slice(0, 160)}` : ""}; page: ${text}; url: ${page.url().replace(/checkout=[^&]+/, "checkout=…")})`);
  }
  const label = (await pay.innerText()).trim();
  const card = await findCardFrame(page);
  need(card, `Stripe's card fields were not found. Frames seen:\n${await describeFrames(page)}`);
  await typeInto(card, NUMBER_FIELD, TEST_CARD.number);
  await typeInto(card, 'input[name="expiry"], #Field-expiryInput, input[autocomplete="cc-exp"]', TEST_CARD.expiry);
  await typeInto(card, 'input[name="cvc"], #Field-cvcInput, input[autocomplete="cc-csc"]', TEST_CARD.cvc);
  const country = card.locator('select[name="country"], #Field-countryInput').first();
  if (await country.count()) await country.selectOption("GB").catch(() => undefined);
  const postcode = card.locator('input[name="postalCode"], #Field-postalCodeInput').first();
  if (await postcode.isVisible().catch(() => false)) await postcode.pressSequentially(TEST_CARD.postcode, { delay: 40 }).catch(() => undefined);
  await pay.click();
  return label;
}

async function main() {
  let server = null;
  const browsers = [];
  const cleanup = { journeys: [] };
  try {
    mkdirSync(SHOTS, { recursive: true });
    // ── Safety ──────────────────────────────────────────────────────────────────────────────
    need(STAGING_WORKER.test(WORKER), "PREVIEW_WORKER_URL is not the isolated staging Worker. Nothing was done.");
    need(OWNER_KEY.length >= 24, "The staging owner key is missing. Nothing was done.");
    need(/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(TESTER) && !/@myairporttaxini\.co\.uk$/.test(TESTER), "The staging tester inbox is missing or a business mailbox. Nothing was done.");
    const provider = await api("GET", "/payments/provider-status");
    need(provider.json?.paymentProvider === "stripe-test" && /\(test\)$/.test(String(provider.json?.secretKey)), "The staging Worker is not on Stripe TEST keys. Nothing was done.");
    record("Staging Worker only, Stripe test keys only", "PASS");
    {
      const journeys = (await api("GET", "/owner/smart-journey/journeys", { owner: true })).json?.journeys ?? [];
      const seed = Math.floor(Date.now() / 60_000);
      for (let k = 0; k < 110; k++) {
        const base = 12 + 3 * ((seed + k) % 110);
        const days = [0, 1, 2].map((d) => isoDate(base + d));
        const held = (await api("GET", `/owner/reservations?from=${days[0]}&to=${days[2]}`, { owner: true })).json?.reservations ?? [];
        const busy = held.some((r) => r.stage !== "released" && r.stage !== "invalidated") || journeys.some((j) => days.includes(j.date));
        if (!busy) { BASE = base; DAY = days[0]; break; }
      }
    }
    const findPlace = async (q, re) => {
      const list = await api("GET", `/addresses?q=${encodeURIComponent(q)}`);
      const hit = (list.json?.suggestions ?? []).find((x) => re.test(`${x.label} ${x.mainText ?? ""}`));
      need(hit?.id, `address search on staging found nothing for "${q}" (HTTP ${list.status}); the staging address key may be missing`);
      const d = (await api("GET", `/addresses?id=${encodeURIComponent(hit.id)}`)).json ?? {};
      need(Number.isFinite(Number(d.lat)) && Number.isFinite(Number(d.lng)), `no coordinates for "${q}"`);
      return { label: d.formattedAddress || d.address || hit.label, lat: Number(d.lat), lng: Number(d.lng), placeId: hit.id };
    };
    // Like the live Worker, staging must price on the server (profitability protection on), which is
    // what makes quotes carry the signed receipt that Smart Journey offers are tied to.
    const pricing = await api("GET", "/owner/pricing", { owner: true });
    need(pricing.status === 200 && pricing.json?.settings, `staging pricing: HTTP ${pricing.status}`);
    if (!(Number(pricing.json.settings.profitability?.vehicleMpg) > 0)) {
      const s = pricing.json.settings;
      // Sent without the preview website origin: this writes the staging Worker's own store, not live pricing.
      const saved = await api("POST", "/owner/pricing", { owner: true, noOrigin: true, body: { settings: { ...s, profitability: { ...(s.profitability ?? {}), vehicleMpg: 45 } }, expectedVersion: s.version, postcodeRulesEditorVersion: 2 } });
      need(saved.status === 200, `staging pricing could not switch on server pricing: HTTP ${saved.status} ${JSON.stringify(saved.json).slice(0, 200)}`);
    }
    CITY = await findPlace("Market Square Lisburn", /Lisburn/i);
    NEWRY = await findPlace("Hill Street Newry", /Newry/i);

    // ── Owner setup ─────────────────────────────────────────────────────────────────────────
    need((await api("POST", "/owner/smart-journey/settings", { owner: true, body: { activated: true } })).status === 200, "Smart Journey could not be switched on");
    const sw = await api("POST", "/owner/smart-journey/offers", { owner: true, body: { enabled: true } });
    need(sw.status === 200 && sw.json?.enabled === true && sw.json?.allowedOnThisServer === true, `offers switch: HTTP ${sw.status} ${JSON.stringify(sw.json)}`);
    const status = await api("GET", "/owner/reservations/activation", { owner: true });
    need(status.json?.mode === "enforce", `reservations mode on staging: ${status.json?.mode}`);
    const dry = await api("POST", "/owner/reservations/activation", { owner: true, body: { dryRun: true } });
    const applied = await api("POST", "/owner/reservations/activation", { owner: true, body: { dryRun: false } });
    need(dry.status === 200 && applied.status === 200, "activation failed");
    record(
      "Activation: existing bookings and open payment pages accounted for first",
      "PASS",
      `dry run counted ${dry.json.paidBookings.checked} bookings and ${dry.json.openPaymentPages.checked} open pages; applied: ${applied.json.paidBookings.claimed} claimed, ${applied.json.openPaymentPages.held} held`,
    );
    const addDrive = async (time) => {
      const r = await api("POST", "/owner/smart-journey/journeys", { owner: true, body: { kind: "planned_empty", label: `Stage 2c test drive ${time}`, date: DAY, time, from: CITY, to: NEWRY } });
      need(r.status === 201, `planned drive ${time}: HTTP ${r.status} ${JSON.stringify(r.json)}`);
      cleanup.journeys.push(r.json.journey.id);
      return r.json.journey.id;
    };
    await addDrive("08:00"); // Safari's screens (Chrome's payment takes the 11:00 drive)
    await addDrive("11:00");
    await addDrive("15:00");
    const drive3 = await addDrive("18:00");
    record("Owner planned four empty drives (Lisburn → Newry)", "PASS", DAY);

    // A quote and an offer straight from the API (used for the expiry test at the end).
    const quoteBody = (time) => ({ pickupAddress: CITY.label, dropoffAddress: NEWRY.label, pickupLat: CITY.lat, pickupLng: CITY.lng, dropoffLat: NEWRY.lat, dropoffLng: NEWRY.lng, pickupPlaceId: CITY.placeId, dropoffPlaceId: NEWRY.placeId, returnJourney: false, journeyMode: "one-way", outboundDate: DAY, outboundTime: time, passengers: 2, suitcases: 1, quoteProtocol: "optional-terminal-access-v4" });
    const q11 = await api("POST", "/quote/calculate", { body: quoteBody("11:00") });
    need(q11.status === 200 && q11.json?.ok, `normal quote: HTTP ${q11.status} ${q11.json?.reason ?? ""} ${q11.json?.message ?? ""}`);
    need(typeof q11.json.quoteReceipt === "string", "the staging quote carries no signed receipt, so no offer can be made");
    const early = await api("POST", "/quote/smart-journey", { body: { quoteReceipt: q11.json.quoteReceipt } });
    if (!early.json?.offer?.token) {
      const why = await api("POST", "/quote/smart-journey", { owner: true, body: { quoteReceipt: q11.json.quoteReceipt } });
      const pv = await api("POST", "/owner/smart-journey/pricing/preview", { owner: true, body: { enquiry: { from: CITY, to: NEWRY, date: DAY, time: "11:00", type: "standard" }, normalFareGbp: q11.json.amount } });
      console.log("SJ-PREVIEW", JSON.stringify(pv.json).slice(0, 3000));
      need(false, `no offer for the 11:00 journey (reason: ${why.json?.reason}); quote £${q11.json.amount}`);
    }
    const earlyOffer = early.json.offer;
    record("Offer made automatically for a fitting journey", "PASS", `normal £${q11.json.amount}, Smart Journey £${earlyOffer.priceGbp} (save £${earlyOffer.savingGbp}) at ${earlyOffer.pickupTime}`);
    const nofit = await api("POST", "/quote/smart-journey", { body: { quoteReceipt: (await api("POST", "/quote/calculate", { body: { ...quoteBody("11:00"), outboundDate: isoDate(BASE + 2) } })).json?.quoteReceipt } });
    need(nofit.status === 200 && nofit.json?.offer === null && Object.keys(nofit.json).length === 1, "a journey with no fitting drive gets no offer (and no reason)");
    record("No fitting drive: no offer, normal quote only", "PASS");

    // ── Customer journey in the browser ─────────────────────────────────────────────────────
    server = await startStaticServer(OUT_DIR);
    const { chromium, webkit, devices } = await import("playwright");
    const run = async (engine, payToo, time = "11:00") => {
      const browser = await { chromium, webkit }[engine].launch();
      browsers.push(browser);
      const { context, seen } = await newContext(browser, server, devices["iPhone 13"]);
      const page = await context.newPage();
      page.setDefaultTimeout(30_000);
      await page.goto(`${LIVE_SITE}/`, { waitUntil: "load" });
      for (const [id, text, pick] of [["pickup", "Market Square Lisburn", /Lisburn/i], ["dropoff", "Hill Street Newry", /Newry/i]]) {
        const input = page.locator("#" + id);
        await input.fill(text);
        const listbox = await input.getAttribute("aria-controls");
        await page.locator(`[id="${listbox}"]`).getByRole("button").filter({ hasText: pick }).first().click();
      }
      const { setQuoteCount } = await import("./playwright-quote-count.mjs");
      await setQuoteCount(page, "passengers", 2);
      await setQuoteCount(page, "suitcases", 1);
      await page.locator("#date").fill(DAY);
      await page.locator("#time").fill(time);
      await page.getByRole("button", { name: /Get My Fixed Price/ }).last().click(); await chooseVehicle(page);
      await page.getByRole("button", { name: /Continue (?:with|to booking)|BOOK THIS TRANSFER/i }).first().waitFor({ timeout: 60_000 });
      await page.screenshot({ path: `${SHOTS}/${engine}-1-normal-quote.png` });
      const next = page.getByRole("button", { name: /Continue to booking/i }).first();
      await next.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await next.click();
      await page.locator("#name").waitFor();
      const full = page.locator("form").filter({ has: page.locator("#name") }).getByRole("button", { name: /Pay in Full Online/ });
      if (await full.count()) await full.first().click();
      const card = page.locator("[data-smart-journey-offer]").first();
      await card.waitFor({ timeout: 30_000 });
      await card.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.screenshot({ path: `${SHOTS}/${engine}-2-offer.png` });
      const payBtn = page.getByRole("button", { name: /Pay £.*Confirm Booking/ }).first();
      const before = Number((await payBtn.innerText()).match(/£([\d.]+)/)[1]);
      await page.locator("[data-smart-journey-choose]").click();
      const after = Number((await payBtn.innerText()).match(/£([\d.]+)/)[1]);
      await card.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.screenshot({ path: `${SHOTS}/${engine}-3-chosen.png` });
      record(`${engine}: optional card beside the normal quote; normal fare by default; total is exactly the Smart Journey fare`, before > after && Number.isInteger(after) ? "PASS" : "FAIL", `£${before} → £${after} when chosen`);
      if (!payToo) {
        await context.close();
        return null;
      }
      await page.locator("#name").fill("Stage 2c Test");
      await page.locator("#mobile").fill("07700900123");
      await page.locator("#email").fill(TESTER);
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      const ack = page.getByRole("checkbox", { name: "I confirm the updated price." });
      if (await ack.count()) await ack.check();
      await payBtn.click();
      await page.waitForURL(/\/pay\/card\//, { timeout: 60_000 });
      const sent = seen.payments.at(-1);
      need(sent?.smartJourneyOffer && sent.acceptedFinalAmountGbp === after, "the browser sent the offer and the Smart Journey amount");
      const checkoutId = new URL(page.url()).searchParams.get("checkout") || "";
      need(/^cs_test_/.test(checkoutId), "the payment page is not a Stripe TEST session");
      const label = await payOnCardPage(page);
      await page.waitForURL(/booking-confirmed/, { timeout: 90_000 });
      try {
        await page.getByRole("heading", { name: /Thank You for Your Booking/i }).waitFor({ timeout: 60_000 });
      } catch {
        await page.screenshot({ path: `${SHOTS}/${engine}-4-return-page.png`, fullPage: true }).catch(() => undefined);
        const seenText = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").replace(/\S+@\S+/g, "[email]").slice(0, 500);
        throw new Stop(`paid, but the return page did not show the confirmation: ${seenText}`);
      }
      await page.screenshot({ path: `${SHOTS}/${engine}-4-confirmed.png`, fullPage: true });
      const text = await page.locator("main").innerText();
      record(`${engine}: paid with Stripe's test card; booking confirmed showing the Smart Journey fare`, /Thank You/i.test(text) && /Smart Journey fare: £/.test(text) ? "PASS" : "FAIL", `card page button "${label}"`);
      await context.close();
      return { template: sent, checkoutId, amount: after };
    };
    const paid = await run("chromium", true);
    await run("webkit", false, "08:00");

    // The confirmed booking holds its agreed time and price in the ledger.
    const ledgerDay = await api("GET", `/owner/reservations?from=${DAY}&to=${DAY}`, { owner: true });
    const sjClaims = (ledgerDay.json?.reservations ?? []).filter((r) => r.kind === "smart_journey" && r.stage === "confirmed");
    record("The Smart Journey booking is confirmed in the shared ledger", sjClaims.length === 1 ? "PASS" : "FAIL", `${sjClaims.length} confirmed Smart Journey claim(s)`);
    const again = await api("POST", "/quote/smart-journey", { body: { quoteReceipt: q11.json.quoteReceipt } });
    record("That drive is no longer offered once taken", again.json?.offer === null ? "PASS" : "FAIL");

    // ── API scenarios (the browser's own request body as the template) ─────────────────────
    // A new customer's request, not a retry of the paid one: no earlier checkout reference.
    const { checkoutReference: _paidRef, supersedesCheckoutId: _paidPage, ...T } = paid.template;
    void _paidRef;
    void _paidPage;
    console.log("TEMPLATE-FIELDS", Object.keys(T).join(","), "booking:", Object.keys(T.booking || {}).filter((k) => /ref|checkout|token|id$/i.test(k)).join(","));
    // Same route and day as the paid browser booking, so its fields (the fare the browser sent as
    // "amount" included) stay as the browser sent them; only the time, offer and total change.
    // Each call is a different customer, as in real life (the same customer is already de-duplicated).
    // The API quotes use the looked-up place labels and IDs; the payment must name the same journey.
    const API_JOURNEY = {
      top: { pickupPlaceId: CITY.placeId, dropoffPlaceId: NEWRY.placeId },
      booking: { pickupLabel: CITY.label, dropoffLabel: NEWRY.label, passengers: 2, suitcases: 1 },
    };
    let customerNo = 0;
    const payWith = async (time, offer, receipt, amount, extra = {}) => {
      customerNo += 1;
      const [user, domain] = String(T.booking.customerEmail || TESTER).split("@");
      const who = { customerName: `Stage 2c Customer ${customerNo}`, customerEmail: `${user}+sj${customerNo}@${domain}` };
      const body = { ...T, ...API_JOURNEY.top, quoteReceipt: receipt, acceptedFinalAmountGbp: amount, booking: { ...T.booking, ...API_JOURNEY.booking, tripTime: time, ...who, ...extra }, ...(offer ? { smartJourneyOffer: offer.token } : { smartJourneyOffer: undefined }) };
      return api("POST", "/payments", { body });
    };
    const fresh = async (time) => {
      const q = await api("POST", "/quote/calculate", { body: quoteBody(time) });
      const o = await api("POST", "/quote/smart-journey", { body: { quoteReceipt: q.json?.quoteReceipt } });
      if (!o.json?.offer) {
        // Why (owner key, testing only), and the owner's preview of the fit.
        const why = await api("POST", "/quote/smart-journey", { owner: true, body: { quoteReceipt: q.json?.quoteReceipt } });
        const pv = await api("POST", "/owner/smart-journey/pricing/preview", { owner: true, body: { enquiry: { from: CITY, to: NEWRY, date: DAY, time, type: "standard" }, normalFareGbp: q.json?.amount } });
        console.log(`NO-OFFER ${time}: ${why.json?.reason} · ${JSON.stringify(pv.json?.candidates?.map((c) => ({ drive: c.driveLabel, rating: c.rating, at: c.pickupMs && new Date(c.pickupMs).toISOString().slice(11, 16), reasons: c.reasons, offer: c.offer?.reason ?? (c.offer?.offer ? "ok" : null) })) ?? pv.json).slice(0, 1500)}`);
      }
      return { quote: q.json, offer: o.json?.offer };
    };
    // Optional extras the customer chose stay at their normal price on top of either fare (none on this route).
    const EXTRAS = Math.round((paid.amount - earlyOffer.priceGbp) * 100) / 100;

    // Simultaneous bookings of one offer.
    const f15 = await fresh("15:00");
    need(f15.offer, "no offer for the 15:00 journey");
    const amount15 = Math.round((f15.offer.priceGbp + EXTRAS) * 100) / 100;
    const racers = await Promise.all([1, 2, 3].map(() => payWith("15:00", f15.offer, f15.quote.quoteReceipt, amount15)));
    const winners = racers.filter((r) => r.status === 200 && /^cs_test_/.test(String(r.json?.checkoutId)));
    const refused = racers.filter((r) => r.status === 409 && (r.json?.code === "smart_journey_unavailable" || r.json?.code === "reservation_unavailable"));
    record("Three simultaneous payments of the same Smart Journey fare: exactly one payment page", winners.length === 1 && refused.length === 2 ? "PASS" : "FAIL", racers.map((r) => `${r.status}${r.json?.code ? ` ${r.json.code}` : ""}`).join(", "));

    // Payment in progress when the emergency switch is pressed.
    const off = await api("POST", "/owner/smart-journey/offers", { owner: true, body: { enabled: false } });
    const noNew = await api("POST", "/quote/smart-journey", { body: { quoteReceipt: f15.quote.quoteReceipt } });
    const f18Blocked = await fresh("18:00");
    record("Emergency switch: no new offers", off.json?.enabled === false && noNew.json?.offer === null && !f18Blocked.offer ? "PASS" : "FAIL");
    if (winners[0]) {
      const browser = browsers[0];
      const { context } = await newContext(browser, server, devices["iPhone 13"]);
      const page = await context.newPage();
      await page.goto(`${LIVE_SITE}/pay/card/?checkout=${encodeURIComponent(winners[0].json.checkoutId)}`);
      await payOnCardPage(page);
      await page.waitForURL(/booking-confirmed/, { timeout: 90_000 });
      await page.getByRole("heading", { name: /Thank You for Your Booking/i }).waitFor({ timeout: 60_000 });
      await context.close();
      record("A payment already in progress still completes after the switch is off", "PASS");
    }
    await api("POST", "/owner/smart-journey/offers", { owner: true, body: { enabled: true } });

    // An owner drive deleted while its Smart Journey payment page is open.
    const f18 = await fresh("18:00");
    need(f18.offer, "no offer for the 18:00 journey");
    const page18 = await payWith("18:00", f18.offer, f18.quote.quoteReceipt, Math.round((f18.offer.priceGbp + EXTRAS) * 100) / 100);
    need(page18.status === 200, `18:00 payment page: HTTP ${page18.status} ${JSON.stringify(page18.json)}`);
    await api("DELETE", `/owner/smart-journey/journeys?id=${encodeURIComponent(drive3)}`, { owner: true });
    cleanup.journeys = cleanup.journeys.filter((id) => id !== drive3);
    await sleep(2000);
    const session = await api("GET", `/payments/stripe-session?checkout=${encodeURIComponent(page18.json.checkoutId)}`);
    const ledger18 = await api("GET", `/owner/reservations?from=${DAY}&to=${DAY}`, { owner: true });
    const withdrawn = (ledger18.json?.reservations ?? []).some((r) => r.checkoutId === page18.json.checkoutId && r.stage === "invalidated");
    const closed = session.status === 410 || session.json?.status === "expired";
    record("Owner drive deleted: the open Smart Journey payment page is withdrawn and closed", withdrawn && closed ? "PASS" : "FAIL", `claim ${withdrawn ? "withdrawn" : "still held"}; payment page ${closed ? "closed" : "still open"} (HTTP ${session.status} ${String(session.json?.status ?? "")})`);

    // A normal booking still works with reservations enforced; a clash is refused.
    const qn = (await api("POST", "/quote/calculate", { body: { ...quoteBody("11:00"), outboundDate: isoDate(BASE + 1) } })).json;
    const normalBody = (ref) => ({ ...T, ...API_JOURNEY.top, smartJourneyOffer: undefined, quoteReceipt: qn.quoteReceipt, acceptedFinalAmountGbp: Math.round((Math.round(qn.amount) + EXTRAS) * 100) / 100, amount: qn.amount, booking: { ...T.booking, ...API_JOURNEY.booking, tripDate: isoDate(BASE + 1), tripTime: "11:00", customerName: ref, customerEmail: `${String(T.booking.customerEmail || TESTER).split("@")[0]}+sj${++customerNo}@${String(T.booking.customerEmail || TESTER).split("@")[1]}` } });
    const normals = await Promise.all(["Normal A", "Normal B"].map((n) => api("POST", "/payments", { body: normalBody(n) })));
    const normalOk = normals.filter((r) => r.status === 200).length;
    const normalClash = normals.filter((r) => r.status === 409 && r.json?.code === "reservation_unavailable").length;
    record("Normal bookings: same journey and price as before; two at the same time → one payment page", normalOk === 1 && normalClash === 1 ? "PASS" : "FAIL", normals.map((r) => `${r.status}${r.json?.code ? ` ${r.json.code}` : ""}${r.json?.serverAmountGbp != null ? ` (server £${r.json.serverAmountGbp}, sent £${Math.round((Math.round(qn.amount) + EXTRAS) * 100) / 100})` : ""}`).join(", "));

    // An offer used after it expired (20 minutes).
    const wait = earlyOffer && Date.parse(earlyOffer.expiresAt) - Date.now() + 30_000;
    if (wait > 0) {
      console.log(`waiting ${Math.round(wait / 1000)} s for the first offer to expire`);
      await sleep(wait);
    }
    const expired = await payWith("11:00", earlyOffer, q11.json.quoteReceipt, Math.round((earlyOffer.priceGbp + EXTRAS) * 100) / 100);
    record("An expired offer is refused (the normal quote still stands)", expired.status === 409 && expired.json?.code === "smart_journey_unavailable" ? "PASS" : "FAIL", `HTTP ${expired.status} ${expired.json?.code ?? ""}`);
  } catch (error) {
    record("Stopped", "FAIL", error instanceof Error ? error.message : String(error));
  } finally {
    for (const id of cleanup.journeys) await api("DELETE", `/owner/smart-journey/journeys?id=${encodeURIComponent(id)}`, { owner: true }).catch(() => undefined);
    await api("POST", "/owner/smart-journey/offers", { owner: true, body: { enabled: false } }).catch(() => undefined);
    await Promise.allSettled(browsers.map((b) => b.close()));
    server?.server.close();
  }
  const failed = results.filter((r) => r.outcome !== "PASS");
  const summary = `\n## Smart Journey Stage 2c on staging (Stripe test mode)\n\n| Check | Result |\n| --- | --- |\n${results.map((r) => `| ${r.name}${r.detail ? ` — ${r.detail}` : ""} | ${r.outcome} |`).join("\n")}\n\nRan ${Math.round((Date.now() - startedAt) / 60000)} min.\n`;
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(summary);
  process.exit(failed.length ? 1 : 0);
}

await main();
