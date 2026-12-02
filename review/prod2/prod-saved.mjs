// GENUINE production check: save a quote on the live site (emailed to the business's own
// bookings@ mailbox, marked as a test), check the Google Ads attribution it carries, then reopen
// the saved-quote link in a fresh browser and check the journey is restored. No booking, payment,
// WhatsApp or customer message. Google tag hits, quote-lead and ad-fraud beacons are blocked so the
// test gclid never reaches Google Ads.
import fs from "node:fs";
const { chromium } = await import("playwright");
const BASE = "https://www.myairporttaxini.co.uk"; const OUT = process.env.OUT || "test-results/prod2"; fs.mkdirSync(OUT, { recursive: true });
const GCLID = "TEST-CLAUDE-CHECK-" + new Date().toISOString().slice(0, 10);
const BLOCK = /(google-analytics|googletagmanager|googleadservices|doubleclick|googlesyndication|google\.[a-z.]+\/(pagead|ccm|ads)|\/ad-fraud\/|\/quote-leads|facebook|clarity)/;
const BLOCK_WRITE = /\/(payments|bookings)/;
const res = { gclid: GCLID }; const browser = await chromium.launch();
async function ctx() {
  const c = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-GB", timezoneId: "Europe/London" });
  await c.addInitScript(() => { try { localStorage.setItem("matni-cookie-consent-v1", "accepted"); } catch {} });
  const blocked = [];
  await c.route("**/*", r => { const u = r.request().url(); if (BLOCK.test(u) || (r.request().method() !== "GET" && BLOCK_WRITE.test(u))) { blocked.push(r.request().method() + " " + u.split("?")[0]); return r.abort(); } return r.continue(); });
  return { c, blocked };
}
try {
  const { c, blocked } = await ctx(); const p = await c.newPage(); p.setDefaultTimeout(30000);
  let saveReq = null, saveRes = null;
  p.on("request", r => { if (/\/saved-quotes$/.test(r.url().split("?")[0]) && r.method() === "POST") saveReq = r.postDataJSON(); });
  p.on("response", async r => { if (/\/saved-quotes$/.test(r.url().split("?")[0]) && r.request().method() === "POST") { try { saveRes = { status: r.status(), body: await r.json() }; } catch {} } });
  await p.goto(`${BASE}/airports/belfast-international/?gclid=${GCLID}&utm_source=google&utm_medium=cpc&utm_campaign=claude-test`);
  await p.locator("#pickup").waitFor(); await p.waitForTimeout(2000);
  res.storedAttribution = await p.evaluate(() => sessionStorage.getItem("matni-ads-attribution-v1"));
  const field = (await p.locator("#pickup").inputValue()) ? "dropoff" : "pickup";
  await p.locator("#" + field).click(); await p.locator("#" + field).pressSequentially("Belfast City Hall", { delay: 50 });
  await p.locator("[role=option]").filter({ hasText: "City Hall" }).first().click(); await p.waitForTimeout(1500);
  const sels = p.locator("#passenger-luggage-section select"); await sels.nth(0).selectOption("2"); await sels.nth(1).selectOption("1");
  await p.locator("#date").fill("2027-01-13", { force: true }); await p.locator("#time").fill("12:00", { force: true }); await p.waitForTimeout(800);
  await p.getByRole("button", { name: /Get My Fixed Price/ }).last().click();
  await p.locator('[data-quote-results="ready"]').waitFor({ state: "attached", timeout: 45000 }); await p.waitForTimeout(2500);
  await p.getByRole("button", { name: /Continue to booking details/ }).first().click();
  await p.locator("[data-checkout-aside]").waitFor({ state: "attached" }); await p.waitForTimeout(1500);
  res.checkoutText = (await p.locator("[data-checkout-aside]").first().innerText()).replace(/\s+/g, " ").slice(0, 600);
  res.payButton = await p.evaluate(() => { const b = [...document.querySelectorAll("button")].find(x => /Pay £/.test(x.textContent || "") && x.offsetParent); return b ? { text: b.textContent.trim(), disabled: b.disabled } : null; });
  await p.getByRole("button", { name: /Email my quote/i }).filter({ visible: true }).first().click();
  await p.locator("[data-save-quote-body] input[type=email]").fill("bookings@myairporttaxini.co.uk");
  await p.locator("[data-save-quote-email-submit]").click();
  for (let i = 0; i < 40 && !saveRes; i++) await p.waitForTimeout(500);
  await p.waitForTimeout(1500);
  res.saveRequest = saveReq && { channel: saveReq.channel, measurementConsent: saveReq.measurementConsent, attribution: saveReq.attribution, journey: saveReq.journey && { pickup: saveReq.journey.pickupLabel, dropoff: saveReq.journey.dropoffLabel, date: saveReq.journey.tripDate, time: saveReq.journey.tripTime } };
  res.saveResponse = saveRes && { status: saveRes.status, reference: saveRes.body?.reference, emailSent: saveRes.body?.emailSent, quoteUrl: saveRes.body?.quoteUrl, total: saveRes.body?.summary?.totalLabel ?? saveRes.body?.summary?.priceLabel, expires: saveRes.body?.summary?.expiresAtLabel };
  res.modalText = (await p.locator("[data-save-quote-body]").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
  await p.screenshot({ path: `${OUT}/saved-1-created.png` }); res.blockedA = [...new Set(blocked)]; await c.close();
  // Reopen in a fresh browser, no gclid on the URL.
  if (res.saveResponse?.quoteUrl) {
    const { c: c2, blocked: b2 } = await ctx(); const q = await c2.newPage(); q.setDefaultTimeout(30000);
    const errs = []; q.on("pageerror", e => errs.push(String(e).slice(0, 160))); q.on("console", m => { if (m.type() === "error") errs.push(m.text().slice(0, 160)); });
    await q.goto(res.saveResponse.quoteUrl); await q.waitForTimeout(6000);
    res.reopened = await q.evaluate(() => ({ url: location.pathname + location.search.replace(/token=[^&]+/, "token=…"), pickup: document.querySelector("#pickup")?.value, dropoff: document.querySelector("#dropoff")?.value, date: document.querySelector("#date")?.value, time: document.querySelector("#time")?.value,
      summary: (document.querySelector("[data-saved-quote-summary]")?.innerText || "").replace(/\s+/g, " ").slice(0, 300), results: !!document.querySelector('[data-quote-results="ready"]'), checkout: !!document.querySelector("[data-checkout-aside]"),
      sessionAttribution: sessionStorage.getItem("matni-ads-attribution-v1") }));
    await q.screenshot({ path: `${OUT}/saved-2-reopened.png`, fullPage: false });
    const cont = q.getByRole("button", { name: /Continue to booking details|Book now|Continue to Booking/i }).filter({ visible: true }).first();
    if (await cont.count()) { await cont.click().catch(() => {}); await q.waitForTimeout(3000); }
    res.reopenedCheckout = await q.evaluate(() => ({ checkout: !!document.querySelector("[data-checkout-aside]"), text: (document.querySelector("[data-checkout-aside]")?.innerText || "").replace(/\s+/g, " ").slice(0, 400) }));
    await q.screenshot({ path: `${OUT}/saved-3-reopened-checkout.png` }); res.reopenErrors = [...new Set(errs)]; res.blockedB = [...new Set(b2)]; await c2.close();
  }
} catch (e) { res.error = String(e.message || e).slice(0, 300); }
await browser.close();
fs.writeFileSync(`${OUT}/saved-quote.json`, JSON.stringify(res, null, 2)); console.log(JSON.stringify(res, null, 2));
