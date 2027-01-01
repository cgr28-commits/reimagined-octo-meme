/**
 * White quote pages (#1391), past the first step: a whole quote on the other pages with the quote tool.
 *
 * On each page: a very long address, a return journey, the messages for missing dates, then a price of over £1,000.
 * And, on a page of each kind, a price that cannot be worked out. Checked at every step: nothing scrolls sideways,
 * sits off the screen or is cut inside its box; no amount is split between two lines; the messages are there and
 * readable; the results show the whole amount; an unavailable price never offers booking.
 *
 * Reads only: every outside request is refused or invented, and no booking or payment request may be made.
 *
 *   TEST_BASE_URL=http://127.0.0.1:3000 PLAYWRIGHT_BROWSER=chromium node --import tsx scripts/check-white-quote-results-browser.mjs
 *   ALL_PAGES=1 walks every page, not one of each kind. WIDTHS=390,820 runs some sizes only.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, webkit } from 'playwright';
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from '../shared/owner-pricing-config';
import { installLineReader } from './lib/line-reader.mjs';
import { whenLive } from './lib/house-prompt.mjs';
import { skipCookieConsent } from './playwright-cookie-consent.mjs';
import { chooseVehicle } from './playwright-choose-vehicle.mjs';
import { setQuoteCount } from './playwright-quote-count.mjs';

const base = (process.env.TEST_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const engine = process.env.PLAYWRIGHT_BROWSER || 'chromium';
const widths = (process.env.WIDTHS || '390,820,1440').split(',').map(Number);
const SHOTS = 'test-results/white-quote-results';
fs.mkdirSync(SHOTS, { recursive: true });
const LONG = 'Apartment 1204, Example Riverside Exchange Tower, 12 Example Street, Belfast, County Antrim BT1 5GS, UK';
const KINDS = ['/airports/', '/airports/dublin/', '/locations/newry-airport-taxis/', '/transfers/bangor-to-belfast-international/', '/transfers/dublin-to-belfast/', '/transfers/belfast-to-cork/', '/transfers/belfast-to-derry/', '/belfast-cruise-terminal-transfers/', '/belfast-grand-central-station-taxi/', '/long-distance-transfers/', '/events/', '/transfers/7-seater-airport-transfers-belfast/'];

const every = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== '_next') walk(full); }
    else if (entry.name === 'index.html' && dir !== 'out' && /<main[^>]*\sdata-white-quote/.test(fs.readFileSync(full, 'utf8'))) every.push(`/${path.relative('out', dir)}/`);
  }
})('out');
const only = process.env.ONLY_PAGES ? new RegExp(process.env.ONLY_PAGES) : null;
for (const kind of KINDS) assert.ok(every.includes(kind), `${kind} is one of the white quote pages`);
const pages = only ? every.filter((url) => only.test(url)) : process.env.ALL_PAGES ? every : KINDS;
const day = (ahead) => new Date(Date.now() + ahead * 86400000).toISOString().slice(0, 10);

/** Runs in the page: faults in how the quote's words are drawn. */
function faults() {
  const L = window.__lines;
  const found = [];
  const wide = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  if (wide > 0) found.push(`scrolls sideways by ${wide}px`);
  for (const el of document.querySelectorAll('.homepage-hero *')) {
    if (!el.getClientRects().length || el.closest('.sr-only, [hidden], select, svg')) continue;
    const cs = getComputedStyle(el);
    const words = el.textContent.trim();
    const r = el.getBoundingClientRect();
    if (cs.visibility === 'hidden' || cs.opacity === '0' || r.width < 4) continue;
    if (![...el.childNodes].some((node) => node.nodeType === 3 && node.nodeValue.trim())) continue;
    if (r.right > innerWidth + 1 || r.left < -1) found.push(`off the screen: ${words.slice(0, 50)}`);
    // The journey summary shortens a long address with "…" on purpose (globals.css, [data-d2-stop] span).
    if (/hidden|clip/.test(cs.overflowX) && !(cs.textOverflow === 'ellipsis' && el.closest('[data-d2-stop]')) && el.scrollWidth > el.clientWidth + 1) found.push(`cut: ${words.slice(0, 50)}`);
    if (words.includes('£') && words.length < 200) for (const word of L.words(el)) if (word.text.includes('£') && word.broken) found.push(`amount split between lines: ${word.text}`);
  }
  return [...new Set(found)];
}

async function walkQuote(browser, url, width, priced) {
  const at = `${engine} ${width}px ${url}${priced ? '' : ' (no price)'}`;
  const context = await browser.newContext({ viewport: { width, height: width < 768 ? 844 : width < 1200 ? 1180 : 900 }, isMobile: width < 768, hasTouch: width < 1200, reducedMotion: 'reduce', locale: 'en-GB', timezoneId: 'Europe/London', serviceWorkers: 'block' });
  await skipCookieConsent(context);
  const writes = [];
  const errors = [];
  await context.route('**/*', (route) => {
    const request = route.request();
    const target = new URL(request.url());
    if (target.origin === new URL(base).origin) return route.continue();
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
    if (target.pathname.includes('/route/v1/driving')) return json({ code: 'Ok', routes: [{ distance: 26000, duration: 1800, geometry: { coordinates: [[-5.93, 54.6], [-6.2, 54.66]], type: 'LineString' } }] });
    if (target.pathname.endsWith('/addresses')) {
      if (target.searchParams.has('id')) return json({ placeId: 'test-long', address: LONG, formattedAddress: LONG, lat: 54.5964, lng: -5.9302, countryCode: 'GB', postalCode: 'BT1 5GS' });
      return json({ suggestions: [{ id: 'test-long', label: LONG, mainText: 'Apartment 1204, Example Riverside Exchange Tower', secondaryText: '12 Example Street, Belfast BT1 5GS, UK' }] });
    }
    if (target.pathname === '/pricing/public') return json({ config: toPublicOwnerPricingConfig(defaultOwnerPricingSettings()) });
    if (target.pathname === '/quote/availability') return json({ blocked: false, available: true, alternativeTimes: [] });
    if (target.pathname === '/quote/calculate') {
      if (!priced) return json({ ok: false, error: 'unavailable' }, 500);
      const journey = request.postDataJSON();
      return json({ ok: true, amount: 1234.56, journeyFareGbp: 1234.56, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0, vehicleType: journey.vehicleType, returnJourney: Boolean(journey.returnJourney), distanceKm: 26, durationMinutes: 30 });
    }
    if (request.method() === 'POST' && /checkout|bookings|short-notice|payment/.test(target.pathname)) writes.push(target.pathname);
    return route.abort();
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  const file = `${SHOTS}/${engine}${url.replace(/\//g, '_')}${width}${priced ? '' : '-noprice'}`;
  let step = 'open';
  try {
    await page.goto(base + url);
    await page.locator('#pickup').waitFor();
    if (width < 1200) await page.waitForFunction(() => document.querySelector('#quote > [data-quote-presentation="homepage"]')?.getAttribute('data-d2') === 'journey');
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(installLineReader);
    // Pressing and typing start here: once the page answers (lib/house-prompt.mjs).
    await whenLive(page);

    step = 'choose a return';
    await page.locator('#quote button:visible', { hasText: /^Return/ }).first().click();
    step = 'enter addresses';
    let typed = 0;
    for (const field of ['pickup', 'dropoff']) {
      const box = page.locator(`#${field}`);
      if (await box.inputValue()) continue;
      const pick = page.locator('[data-quick-pick="BHD"]:visible');
      if (typed && await pick.count()) { await pick.click(); continue; }
      await box.fill(typed ? 'Belfast City Airport' : 'Example Riverside Exchange Tower');
      const option = page.locator('[role="option"]:visible, #quote li button:visible').first();
      await option.waitFor();
      await option.click();
      typed++;
    }
    assert.ok(typed >= 1, `${at}: an address was entered`);
    if (width >= 1200) { await setQuoteCount(page, 'passengers', 2); await setQuoteCount(page, 'suitcases', 1); }
    assert.deepEqual(await page.evaluate(faults), [], `${at}: first step with a long address`);

    step = 'ask without dates';
    const ask = page.getByRole('button', { name: /Get My Fixed Price/ }).last();
    await ask.click();
    assert.equal(await page.locator('[data-quote-results="ready"]').count(), 0, `${at}: no price without dates`);
    await page.getByText(/Please select a return date and time/).first().waitFor();
    assert.deepEqual(await page.evaluate(faults), [], `${at}: messages for missing dates`);
    await page.screenshot({ path: `${file}-dates.png` });

    step = 'get the price';
    await page.locator('#date').fill(day(12), { force: true });
    await page.locator('#time').fill('12:00', { force: true });
    await page.locator('#returnDate').fill(day(16), { force: true });
    await page.locator('#returnTime').fill('14:00', { force: true });
    await ask.click();
    if (priced) {
      await chooseVehicle(page);
      await page.locator('[data-quote-fare-status="ready"]').waitFor({ state: 'attached' });
      const price = (await page.locator('[data-quote-fare-status="ready"]').textContent()).trim();
      assert.match(price, /^£[\d,]{4,}(?:\.\d{2})?$/, `${at}: a price of over £1,000`);
      await page.getByText(price, { exact: true }).filter({ visible: true }).first().waitFor();
    } else {
      await page.getByText('Price unavailable').filter({ visible: true }).first().waitFor();
      assert.equal(await page.getByRole('button', { name: /Continue (?:with|to booking)|BOOK THIS TRANSFER/i }).filter({ visible: true }).count(), 0, `${at}: no booking without a price`);
    }
    await page.waitForTimeout(500);
    assert.deepEqual(await page.evaluate(faults), [], `${at}: ${priced ? 'results' : 'unavailable price'}`);
    await page.screenshot({ path: `${file}-result.png` });
    assert.deepEqual(writes, [], `${at}: no booking or payment request`);
    assert.deepEqual(errors, [], `${at}: no page errors`);
  } catch (error) {
    await page.screenshot({ path: `${file}-fault.png` }).catch(() => {});
    throw new Error(`${at}, at "${step}": ${error.message}`);
  } finally {
    await context.close();
  }
}

const browser = await { chromium, webkit }[engine].launch({ headless: true, executablePath: engine === 'chromium' ? process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined : undefined });
try {
  const broken = [];
  for (const width of widths) {
    const queue = [...pages.map((url) => [url, true]), ...KINDS.map((url) => [url, false])];
    const before = broken.length;
    await Promise.all(Array.from({ length: 3 }, async () => {
      while (queue.length) {
        const [url, priced] = queue.shift();
        await walkQuote(browser, url, width, priced).catch((error) => { broken.push(error.message); console.log('FAULT', error.message.split('\n').slice(0, 14).join('\n')); });
      }
    }));
    if (broken.length === before) console.log(`PASS ${engine} ${width}px: ${pages.length} pages to a price, ${KINDS.length} with no price`);
  }
  assert.equal(broken.length, 0, `${broken.length} quotes with a fault`);
} finally {
  await browser.close();
}
console.log(`White quote results check passed (${engine}).`);
