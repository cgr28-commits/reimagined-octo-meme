#!/usr/bin/env node
/**
 * Concerts & Events: ONE real booking through the Stripe SANDBOX on the isolated preview.
 *
 *   request (to the event + collection afterwards, after midnight, different return address)
 *   → the owner's manual quotation → the customer's checkout → Stripe's published TEST card
 *   → booking confirmed → one payment, one booking, one driver job per journey
 *   → repeats change nothing → (when the preview has a webhook) Stripe's own delivery record.
 *
 * Run by the "sandbox-journey" job of deploy-bespoke-preview.yml, never against the live site:
 *  - it refuses any Worker except the isolated preview Worker (staging Cloudflare account);
 *  - it refuses to start unless that Worker reports Stripe TEST keys, and it stops if the card
 *    page is handed anything but a Stripe test publishable key or a cs_test_ session;
 *  - the only card it ever types is Stripe's published test card, which cannot move money;
 *  - the customer is the preview tester inbox, the only address the preview may email or charge;
 *  - the built website is served on this machine (127.0.0.1); nothing is uploaded or published;
 *  - no secret, address, link or token is printed.
 *
 * Needs: PREVIEW_WORKER_URL, PREVIEW_OWNER_KEY, PREVIEW_TESTER_EMAIL, the built site in ./out.
 * Optional: STRIPE_TEST_SECRET_KEY (sk_test_…) to read Stripe's webhook delivery record (GET only).
 *
 * Run: node scripts/preview-sandbox-journey.mjs
 */
import http from "node:http";
import { appendFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PREVIEW_WORKER = /^https:\/\/reimagined-octo-meme-bespoke-preview\.[a-z0-9-]+\.workers\.dev$/;
const TITLE_PREFIX = "Sandbox journey test";
const AMOUNT_GBP = 185;
const PICKUP = "Belfast City Hall, Donegall Square, Belfast BT1 5GS";
const VENUE = "The SSE Arena, 2 Queens Quay, Belfast BT3 9QQ";
const HOTEL = "The Europa Hotel, Great Victoria Street, Belfast BT2 7AP";
/** Stripe's published test card (docs.stripe.com/testing). It only works with test keys. */
const TEST_CARD = { number: "4242424242424242", expiry: "1234", cvc: "123", postcode: "BT1 5GS" };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isoDate = (daysAhead) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + daysAhead * 86_400_000));

class Stop extends Error {}

/**
 * @param {{ fetchImpl?: typeof fetch, configureContext?: (context: import("playwright").BrowserContext) => Promise<void> }} [options]
 *   Both options exist for the local self-test of this script only; the workflow passes neither.
 * @returns {Promise<number>} process exit code
 */
export async function runSandboxJourney(options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const WORKER = (process.env.PREVIEW_WORKER_URL || "").replace(/\/+$/, "");
  const SITE_ORIGIN = (process.env.PREVIEW_SITE_ORIGIN || "https://matni-bespoke-preview.pages.dev").replace(/\/+$/, "");
  const OWNER_KEY = (process.env.PREVIEW_OWNER_KEY || "").trim();
  // BESPOKE_PREVIEW_TESTER_EMAIL may list several inbox addresses (comma-separated, e.g. an alias that
  // reaches the same inbox). The preview's daily limit per address is never changed: when one address has
  // used its allowance the run moves to the next listed address.
  const TESTERS = (process.env.PREVIEW_TESTER_EMAIL || "").split(",").map((a) => a.trim().toLowerCase()).filter(Boolean);
  let TESTER = TESTERS[0] || "";
  const STRIPE_KEY = (process.env.STRIPE_TEST_SECRET_KEY || "").trim();
  const OUT_DIR = path.resolve(process.env.SITE_OUT_DIR || "out");
  const RUN_TAG = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT || "1"}` : `local-${Date.now()}`;

  /** @type {{ name: string, outcome: "PASS" | "FAIL" | "NOT TESTED", detail: string }[]} */
  const results = [];
  const secrets = [OWNER_KEY, ...TESTERS, STRIPE_KEY].filter((s) => s.length >= 4);
  const safe = (text) => secrets.reduce((acc, s) => acc.split(s).join("***"), String(text));
  const record = (name, outcome, detail = "") => {
    results.push({ name, outcome, detail: safe(detail) });
    console.log(`${outcome.padEnd(10)} ${name}${detail ? ` — ${safe(detail)}` : ""}`);
  };
  const need = (condition, message) => {
    if (!condition) throw new Stop(message);
  };

  const api = async (method, route, { body, owner } = {}) => {
    const headers = { Accept: "application/json", Origin: SITE_ORIGIN };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (owner) headers["X-Owner-Key"] = OWNER_KEY;
    const response = await fetchImpl(`${WORKER}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, json };
  };
  const ownerDetail = async (reference) => {
    const r = await api("GET", `/owner/bespoke-quotes/detail?reference=${encodeURIComponent(reference)}`, { owner: true });
    need(r.status === 200 && r.json?.request, `the owner view of the request could not be read (HTTP ${r.status})`);
    return r.json;
  };
  let actionCounter = 0;
  const ownerAction = async (reference, action) => {
    const current = await ownerDetail(reference);
    return api("POST", "/owner/bespoke-quotes/action", {
      owner: true,
      body: { reference, expectedVersion: current.request.version, idempotencyKey: `sandbox-journey-${RUN_TAG}-${++actionCounter}`, action },
    });
  };
  const tokenOf = (customerLink) => {
    const raw = String(customerLink || "").split("#t=")[1];
    return raw ? decodeURIComponent(raw) : "";
  };

  let stage = "Safety checks";
  let browser = null;
  let server = null;
  try {
    // ── 1. Safety: the isolated preview only, Stripe TEST mode only ───────────────────────────
    need(PREVIEW_WORKER.test(WORKER), "PREVIEW_WORKER_URL is not the isolated preview Worker. Nothing was done.");
    need(OWNER_KEY.length >= 24, "The preview owner key is missing (GitHub secret BESPOKE_PREVIEW_OWNER_KEY). Nothing was done.");
    need(/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(TESTER), "The preview tester inbox is missing (GitHub secret BESPOKE_PREVIEW_TESTER_EMAIL). Nothing was done.");
    need(!/@myairporttaxini\.co\.uk$/.test(TESTER), "The tester inbox must not be a business mailbox. Nothing was done.");
    need(!STRIPE_KEY || /^(sk|rk)_test_/.test(STRIPE_KEY), "STRIPE_TEST_SECRET_KEY is not a Stripe TEST key. Nothing was done.");
    const provider = await api("GET", "/payments/provider-status");
    need(provider.status === 200 && provider.json, `the preview Worker did not answer its payment status (HTTP ${provider.status})`);
    const p = provider.json;
    need(p.paymentProvider === "stripe-test", `the preview Worker is not in Stripe test mode (${p.paymentProvider}). Nothing was done.`);
    need(/\(test\)$/.test(String(p.secretKey)) && /\(test\)$/.test(String(p.publishableKey)), "the preview Worker does not hold Stripe TEST keys. Nothing was done.");
    const webhookConfigured = p.webhookSecret === "set";
    record("Preview Worker only, Stripe test keys only", "PASS", `test secret key, test publishable key, webhook secret ${webhookConfigured ? "set" : "not set"}`);

    // ── 2. Owner key ──────────────────────────────────────────────────────────────────────────
    stage = "Preview owner key";
    let list = null;
    for (let attempt = 0; attempt < 30; attempt++) {
      list = await api("GET", "/owner/bespoke-quotes?category=event&limit=100", { owner: true });
      if (list.status === 200) break;
      await sleep(2000);
    }
    need(list?.status === 200, `the preview Worker did not accept the preview owner key (HTTP ${list?.status})`);
    record("Preview owner key accepted", "PASS");

    // ── 3. Request: to the event, and a collection after midnight to a different address ──────
    stage = "Request";
    const eventDate = isoDate(45);
    const nextDay = isoDate(46);
    let reference = "";
    let token = "";
    const open = (list.json?.items ?? [])
      .filter((item) => String(item.eventTitle || "").startsWith(TITLE_PREFIX) && (item.status === "QUOTED" || item.status === "PAYMENT_STARTED"))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
    if (open) {
      // An earlier run stopped before paying: finish that request instead of adding another.
      const resent = await ownerAction(open.reference, { type: "resend_quote_email" });
      token = tokenOf(resent.json?.customerLink);
      if (resent.status === 200 && token) {
        // Only continue it if it can still be paid here (its customer address may no longer be on the
        // preview's allowed tester list); otherwise start a fresh request below.
        const earlier = await api("POST", "/bespoke-quotes/view", { body: { token } });
        if (earlier.status === 200 && earlier.json?.paymentAvailable === true) {
          reference = open.reference;
          record("Request", "PASS", `continuing the unpaid test request ${reference} from an earlier run`);
        } else {
          token = "";
        }
      }
    }
    if (!reference) {
      const createRequest = () => api("POST", "/bespoke-quotes/request", {
        body: {
          category: "event",
          customerName: "Sandbox Journey Test",
          customerEmail: TESTER,
          customerPhone: "07700 900456",
          pickupAddress: PICKUP,
          destinationAddress: VENUE,
          date: eventDate,
          time: "18:30",
          passengers: 3,
          eventTitle: `${TITLE_PREFIX} ${RUN_TAG}`,
          eventDate,
          eventVenue: "The SSE Arena, Belfast",
          serviceLegs: ["to_event", "from_event"],
          returnJourney: true,
          returnDate: nextDay,
          returnTime: "00:45",
          returnPickupAddress: VENUE,
          returnDestinationAddress: HOTEL,
          termsAccepted: true,
          privacyAcknowledged: true,
          termsVersion: "2026-10",
          turnstileToken: "XXXX.DUMMY.TOKEN.XXXX",
        },
      });
      let created = await createRequest();
      for (const next of TESTERS.slice(TESTERS.indexOf(TESTER) + 1)) {
        if (created.status !== 429) break;
        TESTER = next;
        need(!/@myairporttaxini\.co\.uk$/.test(TESTER), "The tester inbox must not be a business mailbox. Nothing was done.");
        created = await createRequest();
      }
      need(created.status !== 429, "the preview's daily limit of test requests for the tester inbox is used up on every listed address; run again tomorrow or add another alias to BESPOKE_PREVIEW_TESTER_EMAIL");
      need([200, 201].includes(created.status) && created.json?.reference, `the request was refused (HTTP ${created.status}${created.json?.errors ? `: ${Object.keys(created.json.errors).join(", ")}` : ""})`);
      reference = created.json.reference;
      record("Request", "PASS", `${reference}: to the event at 18:30, collection at 00:45 the next day to a different address`);

      // ── 4. The owner's manual quotation ─────────────────────────────────────────────────────
      stage = "Quotation";
      const quoted = await ownerAction(reference, { type: "owner_issue_quote", amountGbp: AMOUNT_GBP, validityHours: 48, customerMessage: "Automated sandbox test. No real journey." });
      token = tokenOf(quoted.json?.customerLink);
      need(quoted.status === 200 && token, `the quotation could not be issued (HTTP ${quoted.status}${quoted.json?.error ? `: ${quoted.json.error}` : ""})`);
      record("Manual quotation issued by the owner", "PASS", `£${AMOUNT_GBP} for both journeys`);
    }

    // ── 5. The customer's view and checkout ───────────────────────────────────────────────────
    stage = "Checkout";
    const view = await api("POST", "/bespoke-quotes/view", { body: { token } });
    need(view.status === 200 && view.json?.quote, `the customer's quotation page could not be read (HTTP ${view.status})`);
    need(view.json.paymentAvailable === true, "online payment is not available for the tester inbox on the preview (the tester address must be the one in BESPOKE_PREVIEW_TESTER_EMAIL)");
    const checkout = await api("POST", "/bespoke-quotes/checkout", { body: { token } });
    const checkoutId = String(checkout.json?.checkoutId || "");
    need(checkout.status === 200 && checkoutId, `the checkout could not be started (HTTP ${checkout.status}${checkout.json?.error ? `: ${checkout.json.error}` : ""})`);
    need(/^cs_test_[A-Za-z0-9]+$/.test(checkoutId), "the checkout is not a Stripe TEST session. Stopped before any card page was opened.");
    const started = await ownerDetail(reference);
    need(started.request.status === "PAYMENT_STARTED", `expected PAYMENT_STARTED, found ${started.request.status}`);
    record("Checkout started from the quotation", "PASS", "one Stripe test session, amount taken from the quotation");

    // ── 6. The card page, served from this machine ────────────────────────────────────────────
    stage = "Card page";
    server = await startStaticServer(OUT_DIR);
    const { chromium } = await import("playwright");
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "en-GB" });
    await context.addInitScript(() => {
      try {
        window.localStorage.setItem("matni-cookie-consent-v1", "rejected");
      } catch {
        /* ignore */
      }
    });
    let publishableKeyIsTest = null;
    // The preview Worker only answers its own website. The page here is served from this machine,
    // so its calls are passed on with the preview website's origin and the answer handed back.
    await context.route(`${WORKER}/**`, async (route) => {
      const request = route.request();
      const cors = {
        "access-control-allow-origin": server.origin,
        "access-control-allow-headers": request.headers()["access-control-request-headers"] || "content-type",
        "access-control-allow-methods": "GET,POST,OPTIONS",
      };
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
      try {
        const sent = request.headers();
        const headers = { Accept: sent.accept || "application/json", Origin: SITE_ORIGIN, Referer: `${SITE_ORIGIN}/` };
        if (sent["content-type"]) headers["Content-Type"] = sent["content-type"];
        const body = request.postDataBuffer();
        const upstream = await fetchImpl(request.url(), { method: request.method(), headers, body: body && body.length ? body : undefined });
        const text = await upstream.text();
        if (new URL(request.url()).pathname === "/payments/stripe-session") {
          let data = null;
          try {
            data = JSON.parse(text);
          } catch {
            data = null;
          }
          if (data?.publishableKey) publishableKeyIsTest = /^pk_test_/.test(String(data.publishableKey));
        }
        return route.fulfill({ status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") || "application/json", "cache-control": "no-store", ...cors }, body: text });
      } catch {
        return route.abort();
      }
    });
    // After paying, Stripe sends the browser back to the preview website's quotation page. The
    // journey ends there: a blank page stands in for it, so the private preview site is not opened.
    await context.route(`${SITE_ORIGIN}/**`, (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Returned from payment</title><p>Returned from payment.</p>" }));
    // Nothing live is ever contacted. A build that calls the live Worker is refused outright; a
    // stray request to the live website (an image, say) is simply not sent.
    let liveContact = "";
    await context.route("https://reimagined-octo-meme.cgr28.workers.dev/**", (route) => {
      liveContact = "Worker";
      return route.abort();
    });
    for (const live of ["https://www.myairporttaxini.co.uk/**", "https://myairporttaxini.co.uk/**"]) await context.route(live, (route) => route.abort());
    if (options.configureContext) await options.configureContext(context);

    const page = await context.newPage();
    await page.goto(`${server.origin}/pay/card/?checkout=${encodeURIComponent(checkoutId)}`, { waitUntil: "load", timeout: 60_000 });
    await page.locator("[data-stripe-pay]").first().waitFor({ state: "attached", timeout: 30_000 });
    const payButton = page.getByRole("button", { name: /^Pay\b/ });
    try {
      await payButton.waitFor({ state: "visible", timeout: 60_000 });
    } catch {
      const state = await page.locator("[data-stripe-pay]").first().getAttribute("data-stripe-pay").catch(() => "unknown");
      const alert = await page.locator('[role="alert"]').first().innerText().catch(() => "");
      throw new Stop(`the card page did not become ready (state: ${state}${alert ? `, message: ${alert.slice(0, 160)}` : ""})`);
    }
    need(!liveContact, `the local build tried to contact the live ${liveContact}. It must be built against the preview Worker. Stopped before any card detail was typed.`);
    need(publishableKeyIsTest === true, "the card page was not given a Stripe TEST publishable key. Stopped before any card detail was typed.");
    const label = (await payButton.innerText()).trim();
    need(label.includes(String(AMOUNT_GBP)), `the Pay button does not show the quoted amount (${label})`);
    record("Card page opened from the local build", "PASS", `Stripe test publishable key; button "${label}"`);

    // ── 7. Pay with Stripe's published test card ──────────────────────────────────────────────
    stage = "Sandbox payment";
    const card = await findCardFrame(page);
    if (!card) throw new Stop(`Stripe's card fields were not found. Frames seen:\n${await describeFrames(page)}`);
    await typeInto(card, 'input[name="number"], #Field-numberInput, input[autocomplete="cc-number"]', TEST_CARD.number);
    await typeInto(card, 'input[name="expiry"], #Field-expiryInput, input[autocomplete="cc-exp"]', TEST_CARD.expiry);
    await typeInto(card, 'input[name="cvc"], #Field-cvcInput, input[autocomplete="cc-csc"]', TEST_CARD.cvc);
    const country = card.locator('select[name="country"], #Field-countryInput').first();
    if (await country.count()) await country.selectOption("GB").catch(() => undefined);
    const postcode = card.locator('input[name="postalCode"], #Field-postalCodeInput, input[autocomplete="postal-code"]').first();
    // Stripe only shows a postcode box for some countries/cards, and may keep a hidden copy in the page.
    // Type into it only when it is really visible; never wait on a hidden field.
    if (await postcode.isVisible().catch(() => false)) {
      await postcode.click({ timeout: 5_000 }).catch(() => undefined);
      await postcode.pressSequentially(TEST_CARD.postcode, { delay: 40 }).catch(() => undefined);
    }
    await payButton.click();
    try {
      await page.waitForURL((url) => url.origin === SITE_ORIGIN && url.pathname.startsWith("/quotation"), { timeout: 90_000 });
    } catch {
      const alert = await page.locator('[role="alert"]').first().innerText().catch(() => "");
      throw new Stop(`the payment did not complete${alert ? `: ${alert.slice(0, 200)}` : ""}. Frames seen:\n${await describeFrames(page)}`);
    }
    const paidAt = Date.now();
    // The customer closes the browser at once: the quotation page never loads, so the website never
    // asks the Worker about the payment. From here only Stripe's webhook (or the scheduled backstop,
    // which runs minutes later) can confirm the booking.
    await context.close();
    await browser.close();
    browser = null;
    record("Paid in the Stripe sandbox with Stripe's test card", "PASS", "Stripe accepted the payment; the customer then closed the browser before the quotation page loaded");

    // ── 8. Webhook: confirmed with no page check at all ───────────────────────────────────────
    stage = "Webhook";
    let confirmedByWebhook = false;
    if (webhookConfigured) {
      for (let i = 0; i < 45 && !confirmedByWebhook; i++) {
        await sleep(2000);
        confirmedByWebhook = (await ownerDetail(reference)).request.status === "CONFIRMED";
      }
      const seconds = Math.round((Date.now() - paidAt) / 1000);
      if (confirmedByWebhook) record("Webhook: booking confirmed after the customer closed the browser", "PASS", `confirmed ${seconds}s after payment with no page check at all`);
      else record("Webhook: booking confirmed after the customer closed the browser", "FAIL", `not confirmed ${seconds}s after payment, although the preview Worker has a webhook secret`);
    } else {
      record("Webhook: booking confirmed after the customer closed the browser", "NOT TESTED", "the preview Worker has no Stripe webhook secret yet (see docs/bespoke-preview-owner-setup.md)");
    }
    /** @type {{ ok: boolean, detail: string, eventId?: string, endpointId?: string }} */
    let delivery = { ok: false, detail: "" };
    if (STRIPE_KEY && webhookConfigured) {
      delivery = await stripeWebhookDelivery(fetchImpl, STRIPE_KEY, WORKER, checkoutId);
      record("Webhook: Stripe's own delivery record", delivery.ok ? "PASS" : "FAIL", delivery.detail);
    } else {
      record("Webhook: Stripe's own delivery record", "NOT TESTED", STRIPE_KEY ? "no webhook secret on the preview Worker" : "needs BESPOKE_PREVIEW_STRIPE_SECRET_KEY (read-only check of Stripe's delivery log)");
    }

    // ── 9. The customer's page check (what the quotation page does on return) ─────────────────
    stage = "Confirmation";
    let status = "";
    for (let i = 0; i < 10; i++) {
      await api("POST", "/bespoke-quotes/payment-status", { body: { token, checkoutId } });
      status = (await ownerDetail(reference)).request.status;
      if (status === "CONFIRMED") break;
      await sleep(3000);
    }
    need(status === "CONFIRMED", `the booking was not confirmed after payment (status ${status})`);
    record("Booking confirmed", "PASS", confirmedByWebhook ? "by the webhook; the page check then agreed" : "by the customer's page check");

    // ── 10. One payment, one booking, one driver job per journey ──────────────────────────────
    stage = "Booking records";
    // The webhook marks the booking confirmed first; the driver jobs are written a moment later.
    // Wait (up to a minute) for both to exist and say how long it took.
    let done = await ownerDetail(reference);
    const jobsWaitStart = Date.now();
    while ((Date.now() - jobsWaitStart < 60_000) && !((done.eventJobs ?? []).length === 2 && (done.eventJobs ?? []).every((job) => job.jobCreated))) {
      await sleep(3000);
      done = await ownerDetail(reference);
    }
    const jobsWaitSeconds = Math.round((Date.now() - jobsWaitStart) / 1000);
    const payments = done.request.payments ?? [];
    need(payments.length === 1, `expected exactly one payment, found ${payments.length}`);
    need(Math.round(Number(payments[0].amountGbp) * 100) === AMOUNT_GBP * 100, `the payment is £${payments[0].amountGbp}, not the quoted £${AMOUNT_GBP}`);
    need(Boolean(done.request.bookingReference), "the booking has no customer reference");
    record("One payment and one booking", "PASS", `£${AMOUNT_GBP} once; booking ${done.request.bookingReference}`);
    const jobs = done.eventJobs ?? [];
    need(jobs.length === 2, `expected two journey jobs, found ${jobs.length}`);
    const [j1, j2] = jobs;
    need(j1.number === 1 && j2.number === 2 && j1.of === 2 && j2.of === 2, "the journeys are not numbered 1 of 2 and 2 of 2");
    need(j1.jobCreated && j2.jobCreated, "a journey still has no driver job a minute after the booking was confirmed");
    need(j2.reference === `${j1.reference}-J02`, "journey 2 is not a job under the main booking");
    need(j1.date === eventDate && j1.time === "18:30", `journey 1 is on ${j1.date} at ${j1.time}`);
    need(j2.date === nextDay && j2.time === "00:45", `the after-midnight collection is on ${j2.date} at ${j2.time}, not the following day`);
    need(j1.pickup === PICKUP && j1.destination === VENUE, "journey 1 does not have its own route");
    need(j2.pickup === VENUE && j2.destination === HOTEL, "journey 2 does not have its own (different) route");
    record("One driver job per journey", "PASS", `journey 1 on ${j1.date} at ${j1.time}; journey 2 on ${j2.date} at ${j2.time} (the following day), each with its own route; both jobs existed ${jobsWaitSeconds}s after the confirmation was seen`);

    // ── 11. Repeats change nothing ────────────────────────────────────────────────────────────
    stage = "Repeats";
    await Promise.all([1, 2, 3].map(() => api("POST", "/bespoke-quotes/payment-status", { body: { token, checkoutId } })));
    const again = await api("POST", "/bespoke-quotes/checkout", { body: { token } });
    need(again.status !== 200 || !again.json?.checkoutId || again.json.checkoutId === checkoutId, "a second checkout was created for a paid quotation");
    const after = await ownerDetail(reference);
    need((after.request.payments ?? []).length === 1, "repeating the page check created a second payment");
    need((after.eventJobs ?? []).length === 2 && after.request.bookingReference === done.request.bookingReference, "repeating the page check changed the booking or its jobs");
    record("Repeats change nothing", "PASS", "three more page checks and a second checkout attempt: still one payment, one booking, two jobs");

    // ── 12. Stripe delivers the same event again (twice) ──────────────────────────────────────
    stage = "Duplicate webhook";
    if (delivery.ok && delivery.eventId && delivery.endpointId) {
      const resent = [];
      for (let i = 0; i < 2; i++) {
        const r = await fetchImpl(`https://api.stripe.com/v1/events/${delivery.eventId}/retry`, {
          method: "POST",
          headers: { Authorization: `Bearer ${STRIPE_KEY}`, "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ webhook_endpoint: delivery.endpointId }).toString(),
        });
        resent.push(r.status);
        await sleep(4000);
      }
      if (resent.every((code) => code >= 200 && code < 300)) {
        await sleep(8000);
        const dup = await ownerDetail(reference);
        need((dup.request.payments ?? []).length === 1, "a duplicate webhook created a second payment");
        need((dup.eventJobs ?? []).length === 2 && dup.request.bookingReference === done.request.bookingReference, "a duplicate webhook changed the booking or its jobs");
        record("Duplicate webhook deliveries change nothing", "PASS", "Stripe re-sent checkout.session.completed twice: still one payment, one booking, two jobs");
      } else {
        record("Duplicate webhook deliveries change nothing", "NOT TESTED", `Stripe would not re-send the event (HTTP ${resent.join(", ")})`);
      }
    } else {
      record("Duplicate webhook deliveries change nothing", "NOT TESTED", "needs the webhook and BESPOKE_PREVIEW_STRIPE_SECRET_KEY");
    }

    // ── 13. Forged webhooks are refused ───────────────────────────────────────────────────────
    stage = "Webhook signatures";
    if (webhookConfigured) {
      const forged = JSON.stringify({ id: "evt_forged_test", object: "event", type: "checkout.session.completed", livemode: false, data: { object: { id: checkoutId, object: "checkout.session", payment_status: "paid" } } });
      const send = (signature) =>
        fetchImpl(`${WORKER}/payments/stripe-webhook`, { method: "POST", headers: { "Content-Type": "application/json", ...(signature ? { "Stripe-Signature": signature } : {}) }, body: forged }).then((r) => r.status);
      const wrong = await send(`t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}`);
      const missing = await send("");
      const stale = await send(`t=${Math.floor(Date.now() / 1000) - 86_400},v1=${"f".repeat(64)}`);
      need(wrong === 400 && missing === 400 && stale === 400, `forged webhooks were not all refused (wrong signature ${wrong}, no signature ${missing}, day-old signature ${stale})`);
      const forgedAfter = await ownerDetail(reference);
      need((forgedAfter.request.payments ?? []).length === 1 && (forgedAfter.eventJobs ?? []).length === 2, "a forged webhook changed the booking");
      record("Forged webhooks refused", "PASS", "wrong signature, no signature and a day-old signature all answered 400; nothing changed");
    } else {
      record("Forged webhooks refused", "NOT TESTED", "the preview Worker has no Stripe webhook secret yet");
    }

    // ── 14. Exact totals, and one confirmation email ──────────────────────────────────────────
    stage = "Totals";
    const final = await ownerDetail(reference);
    const notes = final.notifications ?? [];
    const confirmations = notes.filter((n) => n.kind === "booking_confirmation");
    need((final.request.payments ?? []).length === 1, "not exactly one payment");
    need((final.eventJobs ?? []).filter((j) => j.jobCreated).length === 2, "not exactly two driver jobs");
    need(confirmations.length === 1, `expected exactly one booking confirmation email, found ${confirmations.length}`);
    record("Totals: one payment, one master booking, two driver jobs, one confirmation email", "PASS", `confirmation email ${confirmations[0].status}`);
    const kinds = notes.map((n) => `${n.kind}: ${n.status}`);
    record("Emails recorded on the request", "PASS", kinds.length ? kinds.join("; ") : "none recorded");
  } catch (error) {
    const message = error instanceof Stop ? error.message : `unexpected error: ${error instanceof Error ? error.message : String(error)}`;
    record(stage, "FAIL", message);
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    if (server) await new Promise((resolve) => server.server.close(() => resolve()));
  }

  const failed = results.filter((r) => r.outcome === "FAIL").length;
  const untested = results.filter((r) => r.outcome === "NOT TESTED").length;
  const headline = failed
    ? `Sandbox journey FAILED (${failed} step${failed === 1 ? "" : "s"}).`
    : untested
      ? `Sandbox journey passed; ${untested} webhook check${untested === 1 ? " was" : "s were"} not tested.`
      : "Sandbox journey passed, including the webhook.";
  console.log(`\n${headline}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = results.map((r) => `| ${r.outcome} | ${r.name} | ${r.detail.replace(/\|/g, "/").replace(/\n/g, "<br>")} |`).join("\n");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Concerts & Events sandbox journey\n\n${headline}\n\nStripe test mode only. No real payment, no real customer.\n\n| Result | Step | Detail |\n|---|---|---|\n${rows}\n`);
  }
  if (process.env.GITHUB_ACTIONS) console.log(failed ? `::error::${headline}` : untested ? `::warning::${headline}` : `::notice::${headline}`);
  return failed ? 1 : 0;
}

/** Serves the built website from this machine only (127.0.0.1, a free port). */
function startStaticServer(root) {
  const types = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".txt": "text/plain",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
  };
  const server = http.createServer(async (req, res) => {
    try {
      let rel = decodeURIComponent(new URL(req.url || "/", "http://127.0.0.1").pathname);
      if (rel.endsWith("/")) rel += "index.html";
      let file = path.join(root, rel);
      if (file !== root && !file.startsWith(root + path.sep)) {
        res.writeHead(403).end();
        return;
      }
      let info = await stat(file).catch(() => null);
      if (info?.isDirectory()) {
        file = path.join(file, "index.html");
        info = await stat(file).catch(() => null);
      }
      if (!info) {
        res.writeHead(404, { "Content-Type": types[".html"] });
        res.end(await readFile(path.join(root, "404.html")).catch(() => "Not found"));
        return;
      }
      res.writeHead(200, { "Content-Type": types[path.extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-store" });
      res.end(await readFile(file));
    } catch {
      res.writeHead(500).end();
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, origin: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}` });
    });
  });
}

const NUMBER_FIELD = 'input[name="number"], #Field-numberInput, input[autocomplete="cc-number"]';
const isStripeFrame = (frame) => /^https:\/\/([a-z0-9-]+\.)*stripe\.com\//.test(frame.url());

/** The Stripe frame holding the card number field. Opens the Card option first if it is closed. */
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

async function typeInto(frame, selector, value) {
  const field = frame.locator(selector).first();
  await field.waitFor({ state: "visible", timeout: 20_000 });
  await field.click();
  await field.pressSequentially(value, { delay: 40 });
}

/** Names of the fields and buttons Stripe drew (never their values), to diagnose a changed form. */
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

/** Read-only: did Stripe deliver checkout.session.completed for this session to the preview Worker? */
async function stripeWebhookDelivery(fetchImpl, key, worker, checkoutId) {
  const get = async (query) => {
    const response = await fetchImpl(`https://api.stripe.com${query}`, { headers: { Authorization: `Bearer ${key}` } });
    return response.ok ? response.json() : null;
  };
  const endpoints = await get("/v1/webhook_endpoints?limit=100");
  if (!endpoints) return { ok: false, detail: "Stripe's list of webhook endpoints could not be read with this key" };
  const endpoint = (endpoints.data ?? []).find((e) => e.url === `${worker}/payments/stripe-webhook` && e.status === "enabled");
  if (!endpoint) return { ok: false, detail: "this Stripe sandbox has no enabled webhook endpoint for the preview Worker (the keys and the webhook must come from the same sandbox)" };
  if (!(endpoint.enabled_events ?? []).some((name) => name === "checkout.session.completed" || name === "*")) return { ok: false, detail: "the preview webhook endpoint does not listen for checkout.session.completed" };
  let seen = 0;
  let pending = -1;
  for (let i = 0; i < 30; i++) {
    const events = await get("/v1/events?type=checkout.session.completed&limit=40");
    const event = (events?.data ?? []).find((e) => e?.data?.object?.id === checkoutId);
    if (event && event.livemode === false) {
      seen = 1;
      pending = event.pending_webhooks;
      // pending_webhooks counts every endpoint in the sandbox, not only the preview one, so it is shown but
      // not required to be 0. The booking was already confirmed by the webhook with the browser closed.
      if (pending === 0) break;
      if (i >= 10) break;
    }
    await sleep(2000);
  }
  if (!seen) return { ok: false, detail: `Stripe has no checkout.session.completed event for this session (${(await get("/v1/events?type=checkout.session.completed&limit=40"))?.data?.length ?? "unreadable"} recent events listed)` };
  return {
    ok: true,
    eventId: (await get("/v1/events?type=checkout.session.completed&limit=40")).data.find((e) => e?.data?.object?.id === checkoutId).id,
    endpointId: endpoint.id,
    detail: `Stripe recorded checkout.session.completed for this session and the preview webhook endpoint is enabled (deliveries still pending across all sandbox endpoints: ${pending})`,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSandboxJourney().then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
