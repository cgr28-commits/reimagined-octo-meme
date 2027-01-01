/**
 * The two messages a customer sees when an address stops an online price (#1451), on the real quote page.
 *
 *   GITHUB_PAGES=true npm run build && npx serve out -l 3000
 *   node --import tsx scripts/check-ireland-only-quotes-browser.mjs
 *
 * Phones, tablets and desktop. The price service, maps and address search are stand-ins; the address is invented.
 * PLAYWRIGHT_BROWSER=webkit: the Safari engine.   SHOTS=<folder>: where the pictures go.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium, webkit } from 'playwright';
import * as area from '../shared/ireland-service-area';
import * as pricing from '../shared/owner-pricing-config';
import { AUTHORITATIVE_QUOTE_UNAVAILABLE_MESSAGE } from '../src/lib/authoritative-quote-fare';
import { fictionalCustomer } from './fixtures/fictional-customers';
import { standardFareTestDate } from './lib/standard-fare-date';
import { whenLive } from './lib/house-prompt.mjs';
import { skipCookieConsent } from './playwright-cookie-consent.mjs';
import { setQuoteCount } from './playwright-quote-count.mjs';

const base = (process.env.TEST_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const engine = process.env.PLAYWRIGHT_BROWSER || 'chromium';
const SHOTS = process.env.SHOTS || 'test-results/ireland-only-quotes';
fs.mkdirSync(SHOTS, { recursive: true });
const home = fictionalCustomer(1).address;
const config = pricing.toPublicOwnerPricingConfig(pricing.defaultOwnerPricingSettings());
const refusals = [
  [area.OUTSIDE_SERVICE_AREA_REASON, area.OUTSIDE_SERVICE_AREA_MESSAGE],
  [area.ADDRESS_CONFIRMATION_REASON, area.ADDRESS_CONFIRMATION_MESSAGE],
];
const broken = [];
const browser = await { chromium, webkit }[engine].launch({ headless: true });

for (const width of [320, 390, 430, 820, 1024, 1200, 1440]) for (const [reason, message] of refusals) {
  const name = `${engine} ${width}px ${reason}`;
  const context = await browser.newContext({ viewport: { width, height: width < 768 ? 844 : 900 }, isMobile: width < 768, hasTouch: width < 1200, reducedMotion: 'reduce', locale: 'en-GB', timezoneId: 'Europe/London', serviceWorkers: 'block' });
  try {
    await skipCookieConsent(context);
    const errors = [], asked = [];
    await context.route('**/*', (route) => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin === new URL(base).origin) return route.continue();
      const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' };
      const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(body) });
      if (request.method() === 'OPTIONS') return json({});
      if (url.pathname.includes('/driving')) return json({ code: 'Ok', routes: [{ distance: 52000, duration: 3000, geometry: { coordinates: [[-5.67, 54.66], [-6.216, 54.657]], type: 'LineString' } }] });
      if (url.pathname.endsWith('/addresses')) return json(url.searchParams.has('id')
        ? { placeId: 'test-home', address: home, formattedAddress: home, lat: 54.66, lng: -5.67, countryCode: 'GB', postalCode: 'BT20 3AA' }
        : { suggestions: [{ id: 'test-home', label: home, mainText: home, secondaryText: '' }] });
      if (url.pathname === '/pricing/public') return json({ ok: true, config });
      if (url.pathname === '/quote/calculate') { asked.push(JSON.parse(request.postData() || '{}').vehicleType); return json({ ok: false, reason, message }, 422); }
      return route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${base}/`);
    await page.locator('#pickup').waitFor();
    await whenLive(page);
    await page.waitForTimeout(400);
    await page.locator('#pickup').fill(home.split(',')[0]);
    const option = page.locator('[role="option"]:visible, #quote li button:visible').first();
    await option.waitFor();
    await option.click();
    await page.locator('[data-quick-pick="BFS"]:visible').first().click();
    if (width >= 1200) { await setQuoteCount(page, 'passengers', 2); await setQuoteCount(page, 'suitcases', 1); }
    await page.waitForTimeout(300);
    if (await page.locator('#date').count()) {
      await page.locator('#date').fill(standardFareTestDate(21), { force: true });
      await page.locator('#time').fill('12:00', { force: true });
    }
    await page.getByRole('button', { name: /Get My Fixed Price/ }).last().click();

    const shown = page.locator(width < 1200 ? '[data-outside-service-area]:visible' : '[data-quote-fare-status="unavailable"]:visible');
    await shown.first().waitFor();
    await page.waitForTimeout(1500); // past the page's own automatic retry
    assert.equal(await shown.count(), 1, 'the reason is shown once');
    assert.equal((await shown.textContent()).trim(), message);
    const text = await page.locator('body').innerText();
    assert.ok(!text.includes(AUTHORITATIVE_QUOTE_UNAVAILABLE_MESSAGE), 'not the usual fault message');
    assert.equal(await page.locator('[data-quote-price-retry]:visible').count(), 0, 'no pointless Try again');
    assert.equal(await page.locator('[data-quote-fare-status="ready"]:visible').count(), 0, 'no price');
    assert.ok(await page.getByRole('button', { name: /Price unavailable/ }).filter({ visible: true }).first().isDisabled(), 'booking cannot continue');
    // Nothing to choose, save or go on with, unlike a good journey whose vehicle is simply not chosen yet (#1454).
    const offered = page.locator('[data-vehicle-category], [data-choose-vehicle-first], [data-results-email-quote], [data-quote-save], [data-d3-sticky-send-quote], [data-saved-quote-offer]');
    assert.equal(await offered.filter({ visible: true }).count(), 0, 'no vehicle, Save or offer for a journey we cannot price');
    assert.equal(await page.getByRole('button', { name: /^(continue|book|pay|request)/i }).filter({ visible: true }).count(), 0, 'no way on to booking or payment');
    assert.doesNotMatch(await page.locator('#quote').innerText(), /£\s?\d/, 'no price anywhere on the quote screen');
    assert.equal(new Set(asked).size, asked.length, 'each vehicle is asked for once: a refusal is not retried');
    const box = await shown.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width, 'inside the screen');
    assert.ok(await shown.evaluate((el) => [el, ...el.querySelectorAll('*')].every((e) => e.scrollWidth <= e.clientWidth + 1 || getComputedStyle(e).display === 'inline')), 'no words cut off');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'no sideways scroll');
    assert.deepEqual(errors, [], 'no page errors');
    await shown.evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 350));
    await page.screenshot({ path: `${SHOTS}/${engine}-${width}-${reason}.png` });
    console.log(`PASS ${name}`);
  } catch (error) {
    broken.push(name);
    console.log(`FAULT ${name}\n${String(error.stack).slice(0, 900)}`);
  } finally { await context.close(); }
}
await browser.close();
if (broken.length) { console.error(`${broken.length} faults`); process.exit(1); }
console.log(`${engine}: both messages shown correctly at every size`);
