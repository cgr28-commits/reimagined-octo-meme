/**
 * "Fixed fare vs metered fare" on the real quote page (issue #1405), in a browser.
 *
 *   npm run dev                      (in another terminal; any local build of the site works)
 *   TEST_BASE_URL=http://127.0.0.1:3000 node --import tsx scripts/check-website-fare-comparison-browser.mjs
 *
 * The page's quote requests are answered by the Worker's own quote route, run here with in-memory storage and a
 * stand-in map, so the price, the signature and the comparison are the real code's. Every other outside request is
 * answered here or refused, and no booking or payment request may be made. Public landmarks only, no customers.
 *
 *   PLAYWRIGHT_BROWSER=webkit   the Safari engine.   SHOTS=<folder>   keeps the pictures.
 */
import { chooseVehicle } from './playwright-choose-vehicle.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium, webkit } from 'playwright';
import { FARE_EXPLANATION_OFF, FARE_EXPLANATION_SETTINGS_KEY } from '../shared/fare-explanation-settings';
import { toPublicOwnerPricingConfig } from '../shared/owner-pricing-config';
import { loadOwnerPricingOrDefault } from '../workers/addresses/src/owner-pricing-handlers';
import { handleQuoteCalculateRequest } from '../workers/addresses/src/quote-handlers';
import { channelEnv, installOutsideStandIns, nextFestive } from './lib/fare-explanation-harness';
import { installLineReader } from './lib/line-reader.mjs';
import { whenLive } from './lib/house-prompt.mjs';
import { skipCookieConsent } from './playwright-cookie-consent.mjs';
import { setQuoteCount } from './playwright-quote-count.mjs';
import { standardFareTestDate } from './lib/standard-fare-date';

installOutsideStandIns();
const say = console.log;
console.log = (...args) => { if (!String(args[0]).startsWith('{')) say(...args); };
const base = (process.env.TEST_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const engine = process.env.PLAYWRIGHT_BROWSER || 'chromium';
const SHOTS = process.env.SHOTS || 'test-results/website-fare-comparison';
fs.mkdirSync(SHOTS, { recursive: true });
const HALL = 'Belfast City Hall, Donegall Square N, Belfast, UK';
const NEW_YEARS_DAY = nextFestive('01-01');
const plus = (date, days) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

async function workerEnv(settings) {
  const today = new Date(Date.now()).toISOString().slice(0, 10);
  const env = await channelEnv({}, { driveCharge: true, liveHolidays: true });
  await env.TRACKING_STORE.put(FARE_EXPLANATION_SETTINGS_KEY, JSON.stringify({ ...FARE_EXPLANATION_OFF, ...settings }));
  await env.TRACKING_STORE.put('fare-explanation:eur-gbp', JSON.stringify({ date: today, gbpPerEur: 0.835 }));
  return { ...env, QUOTE_RECEIPT_SECRET: 'test-only-quote-receipt-secret' };
}

/** Runs in the page: faults in how the box is drawn, and what surrounds it. */
function look() {
  const boxes = [...document.querySelectorAll('[data-fare-comparison]')].filter((el) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
  const faults = [];
  const wide = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  if (wide > 0) faults.push(`the page scrolls sideways by ${wide}px`);
  const box = boxes[0];
  if (!box) return { count: 0, faults };
  const outer = box.getBoundingClientRect();
  if (outer.left < -1 || outer.right > innerWidth + 1) faults.push('the box is off the screen');
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ink = canvas.getContext('2d', { willReadFrequently: true });
  const luminance = (value) => {
    ink.clearRect(0, 0, 1, 1); ink.fillStyle = '#fff'; ink.fillRect(0, 0, 1, 1); ink.fillStyle = value; ink.fillRect(0, 0, 1, 1);
    const [r, g, b] = [...ink.getImageData(0, 0, 1, 1).data].slice(0, 3).map((c) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const el of box.querySelectorAll('p, li')) {
    const cs = getComputedStyle(el), r = el.getBoundingClientRect(), words = el.textContent.trim();
    if (el.scrollWidth > el.clientWidth + 1 || r.right > outer.right + 1 || r.left < outer.left - 1) faults.push(`cut or outside the box: ${words}`);
    const tile = el.closest('[data-fc="tile"]');
    if (tile && r.right > tile.getBoundingClientRect().right + 1) faults.push(`outside its tile: ${words}`);
    if (parseFloat(cs.fontSize) < 12.9) faults.push(`small text (${cs.fontSize}): ${words}`);
    const [a, b] = [luminance(cs.webkitTextFillColor || cs.color), luminance(getComputedStyle(tile ?? box).backgroundColor)].sort((x, y) => y - x);
    if ((a + 0.05) / (b + 0.05) < 4.5) faults.push(`hard to read (${((a + 0.05) / (b + 0.05)).toFixed(1)}:1): ${words}`);
    if (/[£€]/.test(words)) for (const word of window.__lines.words(el)) if (/[£€]/.test(word.text) && word.broken) faults.push(`amount split between lines: ${word.text}`);
  }
  const amounts = [...box.querySelectorAll('[data-fc="amount"]')];
  if (amounts.some((el) => el.getBoundingClientRect().height > parseFloat(getComputedStyle(el).lineHeight) * 1.5)) faults.push('an amount is on two lines');
  const text = (name) => [...box.querySelectorAll(`[data-fc="${name}"]`)].map((el) => el.textContent.trim());
  const card = document.querySelector('[data-vehicle-selected-footer]')?.contains(box)
    ? box.closest('[data-vehicle-selected-footer]').previousElementSibling?.getBoundingClientRect().bottom ?? null
    : document.querySelector('[data-quote-result-price]')?.getBoundingClientRect().bottom ?? null;
  return { count: boxes.length, faults, amounts: text('amount'), sizes: amounts.map((el) => parseFloat(getComputedStyle(el).fontSize)), labels: text('label'), basis: text('basis')[0], notes: text('note'), top: outer.top, card, sideBySide: amounts.length === 2 && Math.abs(amounts[0].getBoundingClientRect().top - amounts[1].getBoundingClientRect().top) < 30, buttons: box.querySelectorAll('button, a').length };
}

async function open(browser, env, { width, url = '/', date, time = '12:00', back = null, scale = 1, endsIn = null }) {
  const context = await browser.newContext({ viewport: { width, height: width < 768 ? 844 : width < 1200 ? 1180 : 900 }, deviceScaleFactor: width < 768 ? 2 : 1, isMobile: width < 768, hasTouch: width < 1200, reducedMotion: 'reduce', locale: 'en-GB', timezoneId: 'Europe/London', serviceWorkers: 'block' });
  await skipCookieConsent(context);
  const writes = [], errors = [], replies = [];
  const pricing = toPublicOwnerPricingConfig(await loadOwnerPricingOrDefault(env));
  await context.route('**/*', async (route) => {
    const request = route.request(), target = new URL(request.url());
    if (target.origin === new URL(base).origin) return route.continue();
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' }, body: JSON.stringify(body) });
    if (request.method() === 'OPTIONS') return json({});
    if (target.pathname.includes('/route/v1/driving')) return json({ code: 'Ok', routes: [{ distance: 168000, duration: 6900, geometry: { coordinates: [[-5.93, 54.6], [-6.25, 53.43]], type: 'LineString' } }] });
    if (target.pathname.endsWith('/addresses')) {
      if (target.searchParams.has('id')) return json({ placeId: 'test-hall', address: HALL, formattedAddress: HALL, lat: 54.5964, lng: -5.9301, countryCode: 'GB', postalCode: 'BT1 5GS' });
      return json({ suggestions: [{ id: 'test-hall', label: HALL, mainText: 'Belfast City Hall', secondaryText: 'Donegall Square N, Belfast, UK' }] });
    }
    if (target.pathname === '/pricing/public') return json({ config: pricing });
    if (target.pathname === '/quote/availability') return json({ blocked: false, available: true, alternativeTimes: [] });
    if (target.pathname === '/quote/calculate') {
      const response = await handleQuoteCalculateRequest(new Request('https://internal.invalid/quote/calculate', { method: 'POST', body: request.postData() }), null, env);
      const body = await response.json();
      // A short life for the comparison, so its end can be watched on an idle page. (new Date(): the harness moves Date.now.)
      if (endsIn && body.fareComparison) body.fareComparison.validUntil = new Date(new Date().getTime() + endsIn).toISOString();
      replies.push(body);
      return json(body, response.status);
    }
    if (request.method() === 'POST' && /checkout|bookings|short-notice|payment/.test(target.pathname)) writes.push(target.pathname);
    return route.abort();
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript((size) => {
    const style = document.createElement('style');
    style.textContent = `nextjs-portal{display:none!important}${size === 1 ? '' : `html{font-size:${size * 100}%!important}`}`;
    const add = () => document.head.appendChild(style);
    if (document.head) add(); else document.addEventListener('DOMContentLoaded', add);
  }, scale);
  await page.goto(base + url);
  await page.locator('#pickup').waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(installLineReader);
  await whenLive(page);
  await page.waitForTimeout(400);
  if (back) await page.locator('#quote button:visible', { hasText: /^Return/ }).first().click();
  for (const field of ['pickup', 'dropoff']) {
    const box = page.locator(`#${field}`);
    if (await box.inputValue()) continue;
    if (field === 'dropoff') { await page.locator('[data-quick-pick="DUB"]:visible').first().click(); continue; }
    await box.fill('Belfast City Hall');
    const option = page.locator('[role="option"]:visible, #quote li button:visible').first();
    await option.waitFor();
    await option.click();
  }
  if (width >= 1200) { await setQuoteCount(page, 'passengers', 2); await setQuoteCount(page, 'suitcases', 1); }
  await page.locator('#date').fill(date, { force: true });
  await page.locator('#time').fill(time, { force: true });
  if (back) { await page.locator('#returnDate').fill(back[0], { force: true }); await page.locator('#returnTime').fill(back[1], { force: true }); }
  await page.getByRole('button', { name: /Get My Fixed Price/ }).last().click(); await chooseVehicle(page);
  await page.locator('[data-quote-fare-status="ready"]').waitFor({ state: 'attached' });
  await page.waitForTimeout(900);
  const price = async () => (await page.locator('[data-quote-fare-status="ready"]').first().textContent()).trim();
  return { page, context, price, replies, done: async () => { assert.deepEqual(writes, [], 'no booking or payment request'); assert.deepEqual(errors, [], 'no page errors'); await context.close(); } };
}

const browser = await { chromium, webkit }[engine].launch({ headless: true, executablePath: engine === 'chromium' ? process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined : undefined });
const broken = [];
async function check(name, run) {
  try { await run(); say(`PASS ${engine} ${name}`); } catch (error) { broken.push(name); say(`FAULT ${engine} ${name}\n${error.message}`); }
}
async function shot(page, name) {
  const box = page.locator('[data-fare-comparison]:visible').first();
  if (await box.count()) await box.evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - innerHeight * 0.45));
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${SHOTS}/${engine}-${name}.png` });
}
function sound(seen, price, at) {
  assert.deepEqual(seen.faults, [], at);
  assert.equal(seen.count, 1, `${at}: shown once`);
  assert.equal(seen.amounts[0], price, `${at}: the fixed fare is the price on screen`);
  assert.match(seen.amounts[1], /^£[\d,]+–£[\d,]+$/, at);
  assert.equal(seen.buttons, 0, `${at}: no button of its own`);
  if (seen.card != null) assert.ok(seen.top >= seen.card - 1, `${at}: under the selected vehicle's price`);
}
try {
  const on = await workerEnv({ website: 'on', dublin: 'show', whenAbove: 'show' });
  const only = process.env.WIDTHS?.split(',').map(Number);
  for (const [width, scale] of [[320, 1], [375, 1], [390, 1], [430, 1], [768, 1], [820, 1], [1024, 1], [1200, 1], [1440, 1], [320, 1.5], [390, 1.5], [820, 1.5], [1440, 1.5]].filter(([size]) => !only || only.includes(size))) {
    const at = `${width}px${scale === 1 ? '' : ' at 150% text'}`;
    await check(`${at}: New Year's Day, Belfast City Hall to Dublin Airport`, async () => {
      const quote = await open(browser, on, { width, scale, date: NEW_YEARS_DAY });
      const seen = await quote.page.evaluate(look);
      await shot(quote.page, `new-years-day-${width}${scale === 1 ? '' : '-large-text'}`);
      sound(seen, await quote.price(), at);
      assert.equal(seen.labels[1], 'Illustrative NI metered fare');
      assert.equal(seen.basis, 'New Year’s Day tariff · 0–30 min waiting');
      assert.ok(seen.notes.includes('NI tariff illustration only, not a cross-border fare.'));
      if (width >= 1200 && scale === 1) assert.ok(await quote.page.getByRole('button', { name: /Continue to booking/i }).filter({ visible: true }).count(), 'the booking button is still there');
      // Desktop (#1454): in the price panel, which is narrower than a phone, so the two amounts are one above the other.
      if ((width === 390 || (width >= 768 && width < 1200)) && scale === 1) assert.ok(seen.sideBySide, 'side by side from an ordinary phone up, as designed');
      if (width >= 1200) assert.ok(await quote.page.evaluate(() => Boolean(document.querySelector('[data-quote-result-card] [data-fare-comparison]'))), 'in the price panel, not under a vehicle card');
      await quote.done();
    });
  }
  // The Irish illustration (#1427): with the Northern Ireland one, and alone.
  for (const [width, scale] of [[320, 1], [375, 1], [390, 1], [430, 1], [768, 1], [820, 1], [1200, 1], [1440, 1], [320, 1.5], [390, 1.5], [820, 1.5], [1440, 1.5]].filter(([size]) => !only || only.includes(size))) {
    const at = `${width}px${scale === 1 ? '' : ' at 150% text'}`;
    const large = scale === 1 ? '' : '-large-text';
    await check(`${at}: Irish and Northern Ireland figures together, and the Irish one alone`, async () => {
      const both = await open(browser, await workerEnv({ website: 'on', dublin: 'show', irish: 'show' }), { width, scale, date: NEW_YEARS_DAY });
      const seen = await both.page.evaluate(look);
      await shot(both.page, `irish-and-ni-${width}${large}`);
      sound(seen, await both.price(), at);
      assert.deepEqual(seen.labels.slice(1), ['Illustrative NI metered fare', 'Illustrative Irish metered fare']);
      assert.match(seen.amounts[2], /^€\d+–€\d+$/);
      assert.ok(seen.sizes[2] < seen.sizes[1] * 0.75 && seen.sizes[1] === seen.sizes[0], 'the Irish figure is the smaller one');
      assert.equal(seen.basis, 'NI meter: New Year’s Day tariff · 0–30 min waiting');
      assert.equal(seen.notes.filter((note) => /not a cross-border fare/.test(note)).length, 2);
      await both.done();
      const alone = await open(browser, await workerEnv({ website: 'on', dublin: 'off', irish: 'show' }), { width, scale, date: NEW_YEARS_DAY });
      const one = await alone.page.evaluate(look);
      assert.match(one.amounts[1], /^€\d+–€\d+$/);
      await shot(alone.page, `irish-only-${width}${large}`);
      assert.deepEqual(one.faults, [], at);
      assert.deepEqual([one.count, one.buttons, one.amounts[0]], [1, 0, await alone.price()]);
      assert.equal(one.labels[1], 'Illustrative Irish metered fare');
      assert.equal(one.basis, 'Premium rate · 0–30 min waiting');
      await alone.done();
    });
  }
  for (const width of [390, 820, 1440].filter((size) => !only || only.includes(size))) {
    await check(`${width}px: another vehicle takes its own price; back again too`, async () => {
      const quote = await open(browser, on, { width, date: NEW_YEARS_DAY });
      const saloon = await quote.price();
      await quote.page.locator('[data-vehicle-option]:visible, [data-quote-vehicle]:visible, button:visible', { hasText: /^Estate|Estate/ }).first().click();
      await quote.page.waitForFunction((was) => document.querySelector('[data-quote-fare-status="ready"]')?.textContent.trim() !== was, saloon);
      await quote.page.waitForTimeout(400);
      const estate = await quote.price();
      assert.notEqual(estate, saloon);
      sound(await quote.page.evaluate(look), estate, 'Estate');
      await quote.done();
    });
    await check(`${width}px: a return with one journey on a festive day`, async () => {
      const quote = await open(browser, on, { width, date: nextFestive('12-31'), back: [plus(nextFestive('12-31'), 4), '14:00'] });
      const seen = await quote.page.evaluate(look);
      await shot(quote.page, `return-${width}`);
      sound(seen, await quote.price(), 'return');
      assert.equal(seen.labels[1], 'Illustrative NI metered fare, both journeys');
      await quote.done();
    });
    await check(`${width}px: nothing on an ordinary day, and nothing with the switch off`, async () => {
      const ordinary = await open(browser, on, { width, date: standardFareTestDate(20, '12:00') });
      assert.deepEqual(await ordinary.page.evaluate(look), { count: 0, faults: [] });
      await ordinary.done();
      const off = await open(browser, await workerEnv({ whatsapp: 'on', email: 'on', phone: 'on', dublin: 'show' }), { width, date: NEW_YEARS_DAY });
      assert.equal((await off.page.evaluate(look)).count, 0);
      assert.equal(await off.page.locator('[data-fare-comparison]').count(), 0, 'not in the page at all');
      assert.ok(off.replies.length && off.replies.every((reply) => !('fareComparison' in reply)));
      await shot(off.page, `switch-off-${width}`);
      await off.done();
    });
    await check(`${width}px: an idle page drops the box when the fare it goes with runs out`, async () => {
      const quote = await open(browser, on, { width, date: NEW_YEARS_DAY, endsIn: 12_000 });
      assert.equal((await quote.page.evaluate(look)).count, 1);
      const price = await quote.price();
      // No tap, scroll or focus from here on.
      await quote.page.locator('[data-fare-comparison]').waitFor({ state: 'detached', timeout: 20_000 });
      assert.equal(await quote.price(), price, 'the price itself is untouched');
      await quote.done();
    });
    await check(`${width}px: the Belfast to Dublin Airport page`, async () => {
      const quote = await open(browser, on, { width, url: '/transfers/belfast-to-dublin-airport/', date: nextFestive('12-25') });
      const seen = await quote.page.evaluate(look);
      await shot(quote.page, `route-page-${width}`);
      sound(seen, await quote.price(), 'route page');
      assert.equal(seen.basis, 'Christmas Day tariff · 0–30 min waiting');
      await quote.done();
    });
  }
} finally {
  await browser.close();
}
assert.equal(broken.length, 0, `${broken.length} with a fault: ${broken.join('; ')}`);
say(`Website fare comparison browser check passed (${engine}).`);
