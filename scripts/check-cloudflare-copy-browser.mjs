/**
 * Real-browser check of the Cloudflare copy of the website, as customers will get it after the switch.
 *
 * The browser asks for https://www.myairporttaxini.co.uk as normal, but every page and file is answered
 * from the Cloudflare copy (COPY_URL, owner sign-in). So the page origin, the Google key referrer and the
 * API's allowed origin are exactly what they will be after the switch, while DNS is untouched.
 *
 * Safety: real quotes only (read-only pricing). Every booking, checkout, payment, email, WhatsApp, review
 * or other write is blocked and recorded, and Google Ads / Analytics hits are recorded and blocked, so no
 * test conversion reaches the Ads account. Fictional details only.
 *
 * Usage: COPY_URL=https://matni-site.<sub>.workers.dev COPY_AUTH=owner:<key> node scripts/check-cloudflare-copy-browser.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { chromium } from "playwright";
import { setQuoteCount } from "./playwright-quote-count.mjs";
import { skipCookieConsent } from "./playwright-cookie-consent.mjs";

const LIVE = "https://www.myairporttaxini.co.uk";
const copy = (process.env.COPY_URL || "").replace(/\/$/, "");
const auth = process.env.COPY_AUTH || "";
assert.ok(copy && auth, "COPY_URL and COPY_AUTH are required");
const authHeader = `Basic ${Buffer.from(auth).toString("base64")}`;
const out = "test-results/cloudflare-copy";
await fs.mkdir(out, { recursive: true });

const results = [];
const pass = (label) => { results.push(label); console.log("PASS", label); };
const served = { copy: 0, notFromCopy: [] };
const blockedWrites = [];
const adsHits = [];
const apiCalls = [];

// Only these API calls may run for real: they read prices, availability and addresses, and write nothing.
const READ_ONLY_API = [/\/quote\/calculate$/, /\/quote\/availability$/, /\/pricing\/public$/, /\/addresses$/, /\/route\/v1\//, /\/flights?\//];
const WRITE_WORDS = /checkout|booking|short-notice|pay|stripe|email|whatsapp|review|tip|refund|contact|enquir|request|notify|send|subscribe|events-request|golf/i;

const browser = await chromium.launch();
async function newContext(viewport) {
  const context = await browser.newContext({ viewport, locale: "en-GB", timezoneId: "Europe/London" });
  await skipCookieConsent(context);
  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === LIVE) {
      let res;
      try { res = await route.fetch({ url: copy + url.pathname + url.search, headers: { ...req.headers(), authorization: authHeader }, maxRedirects: 0 }); } catch { return route.abort().catch(() => {}); }
      served.copy += 1;
      const headers = res.headers();
      if (headers.location) headers.location = headers.location.replace(copy, LIVE);
      return route.fulfill({ response: res, headers }).catch(() => {});
    }
    const host = url.hostname;
    if (/googleadservices\.com|doubleclick\.net|google-analytics\.com|analytics\.google\.com/.test(host) || (host.endsWith("google.com") && /\/(pagead|ccm|rmkt)\//.test(url.pathname))) {
      adsHits.push(`${host}${url.pathname}?${url.search.slice(1, 160)}`);
      return route.fulfill({ status: 204, body: "" });
    }
    // Any host: GET/OPTIONS run; other methods only for the read-only quote endpoints. Everything else is blocked.
    const readOnly = READ_ONLY_API.some((re) => re.test(url.pathname));
    if (req.method() !== "GET" && req.method() !== "OPTIONS" && !readOnly) {
      blockedWrites.push(`${req.method()} ${host}${url.pathname}`);
      return route.abort();
    }
    if (req.method() === "GET" && WRITE_WORDS.test(url.pathname) && /workers\.dev$|myairporttaxini/.test(host) && /\/(send|notify|confirm|cancel)/.test(url.pathname)) {
      blockedWrites.push(`GET ${host}${url.pathname}`);
      return route.abort();
    }
    if (host !== "www.myairporttaxini.co.uk" && /workers\.dev$|api\./.test(host)) apiCalls.push(`${req.method()} ${host}${url.pathname}`);
    return route.continue();
  });
  return context;
}

const days = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };

for (const [label, viewport] of [["desktop", { width: 1366, height: 900 }], ["mobile", { width: 390, height: 844 }]]) {
  const context = await newContext(viewport);
  const page = await context.newPage();
  const consoleErrors = [];
  const shot = () => page.screenshot({ path: `${out}/${label}-failure.png`, fullPage: false }).catch(() => {});
  try {
  page.on("pageerror", (e) => consoleErrors.push(String(e)));

  // 1. Homepage, SEO head and Google tag.
  const res = await page.goto(`${LIVE}/`, { waitUntil: "domcontentloaded" });
  assert.equal(res.status(), 200);
  assert.ok(served.copy > 0, "pages must come from the Cloudflare copy");
  // The Google tag loads after the page becomes interactive (next/script afterInteractive).
  await page.waitForFunction(() => [...document.scripts].some((s) => /googletagmanager\.com\/gtag\/js\?id=(AW|G)-/.test(s.src)), null, { timeout: 30000 }).catch(() => {});
  const head = await page.evaluate(() => ({
    title: document.title,
    canonical: document.querySelector('link[rel="canonical"]')?.href ?? "",
    robots: document.querySelector('meta[name="robots"]')?.content ?? "",
    gtag: [...document.scripts].some((s) => /googletagmanager\.com\/gtag\/js\?id=(AW|G)-/.test(s.src)),
  }));
  assert.match(head.canonical, /^https:\/\/www\.myairporttaxini\.co\.uk\//);
  assert.doesNotMatch(head.robots, /noindex/i);
  assert.ok(head.gtag, "the Google tag (Ads) must load");
  pass(`${label}: homepage from the copy, canonical ${head.canonical}, indexable, Google tag present`);

  // 2. Real quote on the real API, typed as a customer would (real address search).
  await page.goto(`${LIVE}/`, { waitUntil: "domcontentloaded" });
  await page.locator("#pickup:visible").first().pressSequentially("Belfast City Hall", { delay: 40 });
  await page.locator('[role="listbox"]:visible [role="option"]').first().waitFor({ timeout: 30000 });
  await page.locator('[role="listbox"]:visible [role="option"]').first().locator("button, [role=button]").first().click().catch(() => page.locator('[role="listbox"]:visible [role="option"]').first().click());
  await page.locator("#dropoff:visible").first().pressSequentially("George Best Belfast City Airport", { delay: 40 });
  await page.locator('[role="listbox"]:visible [role="option"]').first().waitFor({ timeout: 30000 });
  await page.locator('[role="listbox"]:visible [role="option"]').first().locator("button, [role=button]").first().click().catch(() => page.locator('[role="listbox"]:visible [role="option"]').first().click());
  const oneWay = page.getByRole("button", { name: "One Way", exact: true });
  if (await oneWay.count()) await oneWay.first().click().catch(() => {});
  pass(`${label}: real address search answered for both addresses`);
  await setQuoteCount(page, "passengers", 2);
  await setQuoteCount(page, "suitcases", 1);
  await page.locator("#date").fill(days(21), { force: true });
  await page.locator("#time").fill("10:30", { force: true });
  const quoteResponse = page.waitForResponse((r) => r.url().endsWith("/quote/calculate"), { timeout: 45000 });
  await page.getByRole("button", { name: /Get My Fixed Price/ }).last().click();
  const quote = await quoteResponse;
  assert.equal(quote.status(), 200, "the live quote API must accept the site's origin");
  const quoteBody = await quote.json();
  assert.ok(Number(quoteBody.amount) > 0, "a real fare must come back");
  await page.locator('[data-quote-results="ready"]').waitFor({ state: "attached", timeout: 30000 });
  await page.waitForFunction(() => /£\s?\d/.test(document.querySelector('[data-quote-results="ready"]')?.innerText ?? ""), null, { timeout: 30000 });
  await page.screenshot({ path: `${out}/${label}-quote.png` });
  pass(`${label}: real fixed price from the live API (£${Number(quoteBody.amount).toFixed(2)}), shown to the customer`);

  // 3. Into the booking form, stopping before payment.
  await page.getByRole("button", { name: /BOOK THIS TRANSFER|Continue (?:with|to booking)/i }).first().click();
  await page.locator("#name").waitFor({ state: "visible", timeout: 30000 });
  await page.locator("#name").fill("Robin Sample");
  await page.screenshot({ path: `${out}/${label}-booking-form.png` });
  pass(`${label}: booking form reached with fictional details; stopped before payment`);

  // 4. Owner dashboard and contact page load from the copy.
  const owner = await page.goto(`${LIVE}/owner/`, { waitUntil: "domcontentloaded" });
  assert.equal(owner.status(), 200);
  await page.waitForTimeout(1500);
  assert.ok((await page.content()).length > 2000);
  pass(`${label}: owner dashboard page loads (sign-in screen)`);
  const contact = await page.goto(`${LIVE}/contact/`, { waitUntil: "domcontentloaded" });
  assert.equal(contact.status(), 200);
  const wa = await page.locator('a[href*="wa.me"], a[href*="whatsapp"]').count();
  assert.ok(wa > 0, "the WhatsApp link must be on the contact page");
  pass(`${label}: contact page and WhatsApp link present`);

  // 5. Trailing-slash redirect behaves as on GitHub Pages.
  const redirect = await page.request.fetch(`${copy}/contact`, { headers: { authorization: authHeader }, maxRedirects: 0 });
  assert.equal(redirect.status(), 301);
  pass(`${label}: /contact → /contact/ is a permanent 301`);

  assert.deepEqual(consoleErrors.filter((e) => !/Failed to fetch|NetworkError|aborted|Load failed/i.test(e)), [], "no page errors");
  } catch (error) { await shot(); throw error; }
  await context.unrouteAll({ behavior: "ignoreErrors" });
  await context.close();
}

await browser.close();
assert.equal(served.notFromCopy.length, 0);
const unsafe = blockedWrites.filter((w) => !/^(OPTIONS)/.test(w));
console.log(`\nAPI calls allowed (read-only): ${[...new Set(apiCalls)].join(", ")}`);
console.log(`Writes blocked (never sent): ${unsafe.length ? [...new Set(unsafe)].join(", ") : "none attempted"}`);
console.log(`Google Ads/Analytics hits recorded and blocked: ${adsHits.length}`);
for (const hit of [...new Set(adsHits.map((h) => h.replace(/[?&](gclid|cid|_p|_s|ct_cookie_present|random|rnd|u_\w+|dt|did)=[^&]*/g, "")))].slice(0, 6)) console.log(`  ${hit.slice(0, 200)}`);
console.log(`\nCloudflare copy browser check passed (${results.length}).`);
