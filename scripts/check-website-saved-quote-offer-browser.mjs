/**
 * The optional 10% saved-quote offer on the real pages (issue #1407), in a browser.
 *
 *   GITHUB_PAGES=true npm run build && npx serve out -l 3000
 *   node --import tsx scripts/check-website-saved-quote-offer-browser.mjs
 *
 * Quote screen → offer → email or WhatsApp → booking page → payment request. Every request the pages make to the
 * Worker is answered by the Worker's own code with in-memory storage; email, WhatsApp, maps and cards are stand-ins.
 * Fictional customers only.   PLAYWRIGHT_BROWSER=webkit: the Safari engine.   SHOTS=<folder>: keeps the pictures.
 */
import { chooseVehicle } from './playwright-choose-vehicle.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium, webkit } from 'playwright';
import workerModule from '../workers/addresses/src/index';
import { alex, casey } from './lib/fare-explanation-harness';
import { checkouts, clock, emailAnswers, emails, installOfferStandIns, offerEnv, whatsApps, whatsAppOffer } from './lib/offer-harness';
import { installLineReader } from './lib/line-reader.mjs';
import { whenLive } from './lib/house-prompt.mjs';
import { skipCookieConsent } from './playwright-cookie-consent.mjs';
import { setQuoteCount } from './playwright-quote-count.mjs';
import { DEFAULT_PROMO_SETTINGS } from '../shared/promo-code';
import { standardFareTestDate } from './lib/standard-fare-date';
import { saveBelfastDublinOfferSettings } from '../workers/addresses/src/belfast-dublin-offer';
import { getOwnerPricingSettings, saveOwnerPricingSettings } from '../workers/addresses/src/owner-pricing-store';
import { verifyQuoteReceipt } from '../workers/addresses/src/quote-receipt';
import { shownTransferGbp } from '../workers/addresses/src/smart-journey-offers';

const worker = workerModule.fetch ? workerModule : workerModule.default;
installOfferStandIns();
const say = console.log;
console.log = (...args) => { if (!String(args[0]).startsWith('{')) say(...args); };
console.warn = console.error = () => {};
const base = (process.env.TEST_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const engine = process.env.PLAYWRIGHT_BROWSER || 'chromium';
const SHOTS = process.env.SHOTS || 'test-results/website-saved-quote-offer';
fs.mkdirSync(SHOTS, { recursive: true });
const HOME = casey.address;
let days = 14;
const nextDate = () => { const d = standardFareTestDate(days, '12:00'); days = Math.round((Date.parse(d) - Date.now()) / 86400000) + 2; return d; };

/** Faults in how a box is drawn: cut, small, hard to read, an amount split between lines, or the page scrolling sideways. */
function faultsIn(selector) {
  const faults = [];
  const wide = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  if (wide > 0) faults.push(`the page scrolls sideways by ${wide}px`);
  const box = [...document.querySelectorAll(selector)].find((el) => el.getClientRects().length);
  if (!box) return [...faults, `${selector} is not on the page`];
  const outer = box.getBoundingClientRect();
  if (outer.left < -1 || outer.right > innerWidth + 1) faults.push('off the screen');
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ink = canvas.getContext('2d', { willReadFrequently: true });
  const paint = (values) => { ink.clearRect(0, 0, 1, 1); for (const v of values) { ink.fillStyle = v; ink.fillRect(0, 0, 1, 1); } return [...ink.getImageData(0, 0, 1, 1).data].slice(0, 3); };
  const luminance = (rgb) => { const [r, g, b] = rgb.map((c) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  for (const el of box.querySelectorAll('p, button, a, label')) {
    if (!el.getClientRects().length || !el.textContent.trim()) continue;
    const cs = getComputedStyle(el), r = el.getBoundingClientRect(), words = el.textContent.trim().slice(0, 50);
    if (el.scrollWidth > el.clientWidth + 1 && cs.display !== 'inline' || r.right > outer.right + 1 || r.left < outer.left - 1) faults.push(`cut or outside: ${words}`);
    if (parseFloat(cs.fontSize) < 11.9) faults.push(`small text (${cs.fontSize}): ${words}`);
    const layers = [];
    for (let up = el; up; up = up.parentElement) layers.unshift(getComputedStyle(up).backgroundColor);
    const [a, b] = [luminance(paint(['#fff', ...layers, cs.webkitTextFillColor || cs.color])), luminance(paint(['#fff', ...layers]))].sort((x, y) => y - x);
    if ((a + 0.05) / (b + 0.05) < 4.5 && !el.disabled) faults.push(`hard to read (${((a + 0.05) / (b + 0.05)).toFixed(1)}:1): ${words}`);
    for (const word of window.__lines.words(el)) if (/£|\dam|\dpm/.test(word.text) && word.broken) faults.push(`split between lines: ${word.text}`);
  }
  return faults;
}

async function start(browser, env, { width, height = width < 768 ? 844 : width < 1200 ? 1180 : 900, scale = 1, url = '/', date = nextDate(), from = HOME, to = 'BFS', locale = 'en-GB', reviewLine = false, promotionEndsAt, smartJourneySavingGbp = 0, place: where = { lat: 54.66, lng: -5.67, countryCode: 'GB', postalCode: 'BT20 3AA' } }) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: width < 768 ? 2 : 1, isMobile: width < 768, hasTouch: width < 1200, reducedMotion: 'reduce', locale, timezoneId: 'Europe/London', serviceWorkers: 'block' });
  await skipCookieConsent(context);
  const errors = [], posts = [], lookups = [];
  const answer = async (route) => {
    const request = route.request(), target = new URL(request.url());
    if (target.origin === new URL(base).origin) return route.continue();
    const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' };
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(body) });
    if (request.method() === 'OPTIONS') return json({});
    if (target.pathname.includes('/route/v1/driving')) return json({ code: 'Ok', routes: [{ distance: 52000, duration: 3000, geometry: { coordinates: [[-5.67, 54.66], [-6.216, 54.657]], type: 'LineString' } }] });
    if (target.pathname.endsWith('/addresses')) {
      const place = { placeId: 'test-home', address: from, formattedAddress: from, ...where };
      return json(target.searchParams.has('id') ? place : { suggestions: [{ id: 'test-home', label: from, mainText: from, secondaryText: '' }] });
    }
    if (reviewLine && target.pathname === '/review/config' && reviewLine.on) return json({ notice: true, text: 'After your journey we may ask for a Google review.', optOutLabel: 'No thanks' });
    if (target.hostname === 'checkout.sumup.com') return route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Card page</title><p>Stand-in card page</p>' });
    // A Smart Journey fare for the signed fare of this very quote: the transfer price the Worker put in the receipt.
    if (smartJourneySavingGbp && target.pathname === '/quote/smart-journey') {
      const receipt = await verifyQuoteReceipt(request.postDataJSON().quoteReceipt, env.QUOTE_RECEIPT_SECRET, Date.now());
      if (!receipt.ok) return json({ offer: null });
      const normalFareGbp = shownTransferGbp(receipt.claims);
      return json({ offer: { token: 'sjo1.ISOLATED-TEST-OFFER.SIGNATURE', priceGbp: Math.round((normalFareGbp - smartJourneySavingGbp) * 100) / 100, normalFareGbp, savingGbp: smartJourneySavingGbp, pickupDate: date, pickupTime: '12:00', requestedTime: '12:00', timeChanged: false, airportCollection: false, expiresAt: new Date(Date.now() + 20 * 60_000).toISOString() } });
    }
    if (/^\/(quote\/|saved-quotes|quick-quotes|payments$|pricing\/public|booking-settings|promo\/config)/.test(target.pathname)) {
      const response = await worker.fetch(new Request(`https://internal.invalid${target.pathname}${target.search}`, {
        method: request.method(), headers: { Origin: 'https://www.myairporttaxini.co.uk', 'Content-Type': 'application/json', 'CF-Connecting-IP': `192.0.2.${1 + (posts.length % 250)}` }, ...(request.method() === 'POST' ? { body: request.postData() } : {}),
      }), env, { waitUntil: () => {}, passThroughOnException: () => {} });
      if (request.method() === 'POST') posts.push({ path: target.pathname, body: JSON.parse(request.postData() || '{}'), status: response.status });
      let body = await response.text();
      // An end on the browser's own clock, which the Worker's moved one can't share. Elsewhere the end is the owner's saved setting.
      if (promotionEndsAt && target.pathname === '/quote/calculate' && body.includes('"savedQuoteOffer"')) { const quoted = JSON.parse(body); if (quoted.savedQuoteOffer) quoted.savedQuoteOffer.promotionEndsAt = promotionEndsAt; body = JSON.stringify(quoted); }
      if (target.pathname.endsWith('/by-token')) lookups.push(`${response.status} ${body.slice(0, 80)}`);
      return route.fulfill({ status: response.status, contentType: 'application/json', headers, body });
    }
    return route.abort();
  };
  await context.route('**/*', answer);
  const page = await context.newPage();
  // Leaving a page while it is still asking the server something cuts that request off, and Safari reports it as a page
  // error. So a test that leaves waits until nothing is outstanding. No error is ignored.
  const open = new Set(), cutOff = [];
  const toServer = (request) => /\.workers\.dev$/.test(new URL(request.url()).hostname);
  page.on('request', (request) => { if (toServer(request)) open.add(request); });
  page.on('requestfinished', (request) => open.delete(request));
  page.on('requestfailed', (request) => { open.delete(request); if (toServer(request) && /abort|cancel/i.test(request.failure()?.errorText ?? '')) cutOff.push(new URL(request.url()).pathname); });
  const settled = async () => {
    for (let quiet = 0, waited = 0; quiet < 400; waited += 50) {
      if (waited > 15000) throw new Error(`still waiting for ${[...open].map((request) => new URL(request.url()).pathname).join(', ')}`);
      quiet = open.size ? 0 : quiet + 50;
      await page.waitForTimeout(50);
    }
  };
  // Safari reports a link's early load that a page change cut short. Nothing was asked of it, so it is not a fault.
  page.on('pageerror', (error) => { if (!(engine === 'webkit' && /\/index\.txt\?_rsc=\S* due to access control checks/.test(error.message))) errors.push(error.message); });
  await page.addInitScript((size) => {
    const style = document.createElement('style');
    style.textContent = `nextjs-portal{display:none!important}${size === 1 ? '' : `html{font-size:${size * 100}%!important}`}`;
    const add = () => document.head.appendChild(style);
    if (document.head) add(); else document.addEventListener('DOMContentLoaded', add);
  }, scale);
  await page.addInitScript(installLineReader);
  await page.goto(base + url);
  await page.locator('#pickup').waitFor();
  await page.evaluate(() => document.fonts.ready);
  await whenLive(page);
  await page.waitForTimeout(400);
  if (!(await page.locator('#pickup').inputValue())) {
    await page.locator('#pickup').fill(from === HOME ? '4 Sample Avenue' : from.split(',')[0]);
    const option = page.locator('[role="option"]:visible, #quote li button:visible').first();
    await option.waitFor();
    await option.click();
  }
  if (!(await page.locator('#dropoff').inputValue())) await page.locator(`[data-quick-pick="${to}"]:visible`).first().click();
  if (width >= 1200) { await setQuoteCount(page, 'passengers', 2); await setQuoteCount(page, 'suitcases', 1); }
  await page.locator('#date').fill(date, { force: true });
  await page.locator('#time').fill('12:00', { force: true });
  // As a customer does on a short laptop screen: scroll only until the button can be pressed, not half the page past it.
  if (width >= 1200) await page.getByRole('button', { name: /Get My Fixed Price/ }).last().evaluate((el) => window.scrollTo(0, Math.max(0, el.getBoundingClientRect().bottom + scrollY - innerHeight + 10)));
  await page.getByRole('button', { name: /Get My Fixed Price/ }).last().click(); await chooseVehicle(page);
  await page.locator('[data-quote-fare-status="ready"]').waitFor({ state: 'attached' });
  await page.waitForTimeout(900);
  return { page, context, answer, posts, lookups, settled, cutOff, done: async () => { assert.deepEqual(errors, [], 'no page errors'); await context.close(); } };
}
const box = '[data-saved-quote-offer]';
const shot = async (page, name, selector = box) => {
  const el = page.locator(`${selector}:visible`).first();
  if (await el.count()) await el.evaluate((node) => { const at = node.getBoundingClientRect(); window.scrollTo(0, at.top + scrollY - Math.max(90, (innerHeight - at.height) / 2)); });
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${SHOTS}/${engine}-${name}.png` });
};
const priceOf = async (page) => (await page.locator('[data-quote-fare-status="ready"]').first().textContent()).trim();
/** The one vehicle card with a price on it: the chosen Saloon or Estate, with the same total as the summary (owner, 2 Jan 2027, #1482). */
const cardTotals = (page) => page.locator('[data-vehicle-category]:visible').evaluateAll((cards) => cards.flatMap((card) => (card.textContent.match(/£[\d,.]*\d/g) ?? []).map((price) => `${card.dataset.vehicleCategory} ${price}`)));
const amounts = (text) => (text.match(/£[\d,.]*\d/g) ?? []);
const continueButton = (page) => page.getByRole('button', { name: /Continue to booking|BOOK THIS TRANSFER/i }).filter({ visible: true }).first();

const browser = await { chromium, webkit }[engine].launch({ headless: true, executablePath: engine === 'chromium' ? process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined : undefined });
const broken = [];
async function check(name, run) {
  emails.length = whatsApps.length = checkouts.length = emailAnswers.length = 0;
  clock.shift += 3600000; // the Worker's hourly limits never decide a test
  try { await run(); say(`PASS ${engine} ${name}`); } catch (error) { broken.push(name); say(`FAULT ${engine} ${name}\n${String(error.stack).slice(0, 1200)}`); }
}
const only = process.env.WIDTHS?.split(',').map(Number);
const sizes = [[320, 1], [375, 1], [390, 1], [430, 1], [768, 1], [820, 1], [1024, 1], [1200, 1], [1440, 1], [320, 1.5], [390, 1.5], [820, 1.5], [1440, 1.5]].filter(([w]) => !only || only.includes(w));
try {
  for (const [width, scale] of sizes) {
    const at = `${width}px${scale === 1 ? '' : ' at 150% text'}`, tag = `${width}${scale === 1 ? '' : '-large-text'}`;
    const phoneNumber = width === 390 || width === 1440;
    await check(`${at}: offered, claimed and carried to payment`, async () => {
      const env = await offerEnv();
      const { page, posts, done } = await start(browser, env, { width, scale });
      const full = await priceOf(page);
      assert.equal(await page.locator(`${box}:visible`).count(), 1, 'shown once');
      assert.deepEqual(await page.evaluate(faultsIn, box), [], 'the offer');
      await shot(page, `1-offer-${tag}`);
      const [offerPrice, was] = amounts(await page.locator(`${box}:visible [data-sqo="prices"]`).textContent());
      assert.equal(was, full, 'beside the price on screen');
      assert.ok(await continueButton(page).count(), 'the ordinary button is still there');
      assert.deepEqual(await cardTotals(page), [`saloon ${full}`], 'the chosen card: the full price until it is claimed');

      await page.locator('[data-sqo-open]:visible').click();
      const dialog = page.locator('[data-quote-action-dialog]');
      await dialog.waitFor();
      if (phoneNumber) { await page.locator('[data-offer-channel="whatsapp"]').click(); await dialog.locator('input').fill(alex.mobile); } else await dialog.locator('input').fill(alex.email);
      assert.deepEqual(await page.evaluate(faultsIn, '[data-saved-quote-offer-dialog]'), [], 'the picker');
      await page.screenshot({ path: `${SHOTS}/${engine}-2-picker-${tag}.png` });
      await page.locator('[data-offer-send]').click();
      await page.locator('[data-saved-quote-offer="claimed"]:visible').waitFor();
      await page.waitForTimeout(300);
      assert.deepEqual([emails.filter((e) => /10% off/.test(e.subject)).length, whatsApps.length], phoneNumber ? [0, 1] : [1, 0], 'one message, one channel');
      assert.deepEqual(await page.evaluate(faultsIn, box), [], 'the claimed offer');
      assert.match(await page.locator('[data-sqo="deadline"]:visible').textContent(), /^Offer valid until \w+day \d+ \w+( \d{4})?, \d+:\d\d[ap]m \(UK time\)$/);
      assert.equal(await priceOf(page), offerPrice, 'the page now shows the offer price');
      assert.deepEqual(await cardTotals(page), [`saloon ${offerPrice}`], 'and so does the chosen card');
      const elsewhere = await page.evaluate((old) => [...document.querySelectorAll('[data-quote-result-price], [data-vehicle-option][aria-pressed="true"], [data-mobile-total], [data-quote-sticky]')].filter((el) => el.getClientRects().length && el.textContent.includes(old)).map((el) => el.textContent.trim().slice(0, 80)), full);
      assert.deepEqual(elsewhere, [], 'and nowhere still shows the old total as the price to pay');
      const covered = await page.evaluate(() => {
        const price = document.querySelector('[data-d2-sticky-price] strong');
        if (!price?.getClientRects().length) return false;
        const r = price.getBoundingClientRect(), top = document.elementFromPoint(r.right - 3, r.top + r.height / 2);
        return !price.contains(top);
      });
      assert.equal(covered, false, 'the price in the bottom bar is not covered');
      await shot(page, `3-claimed-${tag}`);

      const quotesBefore = posts.length;
      await continueButton(page).click();
      await page.waitForURL(/\/book-quote\/\?id=/);
      await page.locator('[data-offer-summary]').waitFor();
      assert.equal(posts.slice(quotesBefore).filter((p) => p.path === '/payments').length, 0);
      assert.ok((await page.locator('body').textContent()).includes(offerPrice));
      assert.deepEqual(await page.evaluate(faultsIn, '[data-offer-summary]'), [], 'the booking page');
      assert.ok(await page.locator('#book-quote-date').isDisabled() && await page.locator('#book-quote-time').isDisabled(), 'the date and time are fixed');
      await shot(page, `4-booking-${tag}`, '[data-offer-summary]');
      const [email, mobile] = [page.locator('input[autocomplete="email"]'), page.locator('input[autocomplete="tel"]')];
      assert.equal(await (phoneNumber ? mobile : email).inputValue(), phoneNumber ? alex.mobile : alex.email, 'nothing to type twice');
      await page.locator('input[autocomplete="name"]').first().fill(alex.name);
      await email.fill(alex.email);
      await mobile.fill(alex.mobile);
      await page.locator('input[type="checkbox"]').last().check({ force: true }).catch(() => {});
      for (const tick of await page.locator('input[type="checkbox"]:visible').all()) if (/terms/i.test(await tick.evaluate((el) => el.closest('label')?.textContent ?? el.parentElement?.textContent ?? ''))) await tick.check({ force: true });
      await page.getByRole('button', { name: /Confirm Booking & Pay/ }).click();
      await page.waitForURL(/checkout\.sumup\.com/);
      assert.equal(checkouts.length, 1);
      assert.equal(`£${checkouts[0].amount.toFixed(checkouts[0].amount % 1 ? 2 : 0)}`, offerPrice, 'exactly the price shown');
      await done();
    });
  }
  // Passed over on the quote screen, then taken on the booking details page (owner, 1 Jan 2027).
  for (const [width, scale] of sizes) {
    const tag = `${width}${scale === 1 ? '' : '-large-text'}`;
    await check(`${width}px${scale === 1 ? '' : ' at 150% text'}: on the booking details page: offered beside the total, claimed and paid at that price`, async () => {
      const { page, posts, done } = await start(browser, await offerEnv(), { width, scale });
      const full = await priceOf(page);
      const [offerPrice] = amounts(await page.locator(`${box}:visible [data-sqo="prices"]`).textContent());
      await continueButton(page).click();
      const email = page.locator('form input[type="email"]:visible').first();
      await email.waitFor();
      await page.waitForTimeout(900);
      assert.doesNotMatch(page.url(), /book-quote/, 'the ordinary booking page');
      assert.equal(await page.locator(`${box}:visible`).count(), 1, 'shown once');
      assert.deepEqual(amounts(await page.locator(`${box}:visible [data-sqo="prices"]`).textContent()), [offerPrice, full], 'the same two prices as the quote screen');
      assert.deepEqual(await page.evaluate(faultsIn, box), [], 'the offer');
      const total = page.locator('[data-d2-pay-total] dd:visible, [data-checkout-sticky-total] [data-checkout-total-amount]:visible').first();
      assert.equal((await total.textContent()).trim(), full, 'the ordinary total is unchanged until it is claimed');
      const wording = await page.locator('#quote, main').first().innerText();
      assert.match(wording, /Your booking is confirmed once your payment is complete\./);
      assert.doesNotMatch(wording, /is reserved for your selected/);
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${SHOTS}/${engine}-details-1-top-${tag}.png` });
      await shot(page, `details-2-offer-${tag}`);
      // How tall the sticky price and Pay block is, for the next time something is added to it. Logged only.
      if (width >= 1200) say(`booking panel at ${tag}: ${await page.evaluate(() => { const b = document.querySelector('#step3-payment-actions'), pay = [...b.querySelectorAll('button')].find((el) => /^Pay /.test(el.textContent.trim())), o = document.querySelector('[data-saved-quote-offer]'); return `top to Pay ${Math.round(pay.getBoundingClientRect().bottom - b.getBoundingClientRect().top)}px, of which the offer ${Math.round(o.getBoundingClientRect().height)}px`; })}`);
      await page.locator('input[autocomplete="name"]:visible').first().fill(alex.name);
      await page.locator('input[type="tel"]:visible').first().fill(alex.mobile);
      await email.fill(alex.email);
      await page.locator('[data-sqo-open]:visible').click();
      const dialog = page.locator('[data-saved-quote-offer-dialog]');
      assert.equal(await dialog.locator('input').inputValue(), alex.email, 'the email they typed is already there');
      assert.deepEqual(await page.evaluate(faultsIn, '[data-saved-quote-offer-dialog]'), [], 'the picker');
      await page.screenshot({ path: `${SHOTS}/${engine}-details-3-picker-${tag}.png` });
      const before = posts.length;
      await page.locator('[data-offer-send]').click();
      await page.waitForURL(/\/book-quote\/\?id=/);
      await page.locator('[data-offer-summary]').waitFor();
      assert.equal(posts.slice(before).filter((p) => p.path === '/payments').length, 0, 'nothing was paid on the way');
      assert.equal(emails.filter((e) => /10% off/.test(e.subject)).length, 1, 'one message');
      assert.deepEqual([await page.locator('input[autocomplete="name"]').first().inputValue(), await page.locator('input[autocomplete="email"]').inputValue(), await page.locator('input[autocomplete="tel"]').inputValue()], [alex.name, alex.email, alex.mobile], 'nothing to type twice');
      assert.match(await page.locator('main').innerText(), /Your booking is confirmed once your payment is complete\./);
      const fare = page.getByText('Fixed fare', { exact: true }).locator('xpath=following-sibling::p[1]');
      assert.equal((await fare.textContent()).trim(), offerPrice);
      assert.deepEqual(await fare.evaluate((el) => [/manrope/i.test(getComputedStyle(el).fontFamily.split(',')[0]), Number(getComputedStyle(el).fontWeight) >= 700]), [true, true], 'the price is in the quote screen\'s type');
      assert.match(await page.locator('#book-quote-date').inputValue(), /^\d{1,2} [A-Z][a-z]{2,3} \d{4}$/, 'the month is in words');
      await shot(page, `details-4-booking-${tag}`, '[data-offer-summary]');
      for (const tick of await page.locator('input[type="checkbox"]:visible').all()) if (/terms/i.test(await tick.evaluate((el) => el.closest('label')?.textContent ?? el.parentElement?.textContent ?? ''))) await tick.check({ force: true });
      await page.getByRole('button', { name: /Confirm Booking & Pay/ }).click();
      await page.waitForURL(/checkout\.sumup\.com/);
      assert.equal(checkouts.length, 1);
      assert.equal(`£${checkouts[0].amount.toFixed(checkouts[0].amount % 1 ? 2 : 0)}`, offerPrice, 'exactly the price shown');
      await done();
    });
  }
  for (const width of [390, 1440].filter((w) => !only || only.includes(w))) {
    await check(`${width}px: on the booking details page: a child seat hides it, and switched off it never shows`, async () => {
      const first = await start(browser, await offerEnv(), { width });
      await continueButton(first.page).click();
      await first.page.locator(`${box}:visible`).waitFor();
      await first.page.getByRole('button', { name: /Request a child seat/ }).click();
      await first.page.getByRole('button', { name: '1', exact: true }).filter({ visible: true }).first().click();
      await first.page.locator('#child-seat-notes').waitFor();
      assert.equal(await first.page.locator(`${box}:visible`).count(), 0, 'a child seat is arranged by request');
      await first.done();
      const off = await start(browser, await offerEnv({ website: 'off' }), { width });
      await continueButton(off.page).click();
      await off.page.locator('form input[type="email"]:visible').first().waitFor();
      assert.equal(await off.page.locator(box).count(), 0, 'switched off');
      await off.done();
    });
  }
  for (const width of [390, 1440].filter((w) => !only || only.includes(w))) {
    const details = async (env, options = {}) => {
      const started = await start(browser, env, { width, ...options });
      await continueButton(started.page).click();
      await started.page.locator(`${box}:visible`).waitFor();
      return started;
    };
    const toPayments = (posts) => posts.filter((p) => p.path === '/payments').length;
    const claims = (posts) => posts.filter((p) => p.path === '/saved-quotes' && p.body.claimOffer).length;
    const payButton = (page) => page.getByRole('button', { name: /^Pay £/ }).filter({ visible: true }).first();
    const tickTerms = async (page) => { for (const tick of await page.locator('input[type="checkbox"]:visible').all()) if (/terms/i.test(await tick.evaluate((el) => el.closest('label')?.textContent ?? ''))) await tick.check({ force: true }); };
    const fill = async (page) => {
      await page.locator('input[autocomplete="name"]:visible').first().fill(alex.name);
      await page.locator('input[type="tel"]:visible').first().fill(alex.mobile);
      await page.locator('form input[type="email"]:visible').first().fill(alex.email);
      await tickTerms(page);
    };

    await check(`${width}px: details page, the answer is slow: one claim however often it is pressed, and the full price can't be paid meanwhile`, async () => {
      const { page, context, posts, done } = await details(await offerEnv());
      await fill(page);
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      await context.route('**/saved-quotes', async (route) => { if (route.request().method() === 'POST') await held; return route.fallback(); });
      await page.locator('[data-sqo-open]:visible').click();
      await page.evaluate(() => { const send = document.querySelector('[data-offer-send]'); send.click(); send.click(); send.click(); });
      await page.waitForTimeout(300);
      assert.ok(await page.getByRole('button', { name: 'Close' }).isDisabled(), 'it stays open until the answer');
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('[data-saved-quote-offer-dialog]').count(), 1);
      // Straight at the button behind it, and the form's own Enter key.
      await payButton(page).evaluate((el) => { el.click(); el.closest('form')?.requestSubmit(); });
      await page.waitForTimeout(900);
      assert.equal(toPayments(posts), 0, 'nothing is paid at the full price');
      release();
      await page.waitForURL(/\/book-quote\/\?id=/);
      await page.locator('[data-offer-summary]').waitFor();
      assert.deepEqual([claims(posts), toPayments(posts), emails.filter((e) => /10% off/.test(e.subject)).length], [1, 0, 1]);
      // Back: the page they left never offers to take the full price for the claimed journey by itself.
      await page.goBack();
      await page.waitForTimeout(1500);
      assert.equal(toPayments(posts), 0);
      assert.equal(await payButton(page).count(), 0, 'no full-price Pay button is waiting');
      await done();
    });

    const full = async (page) => Number((await payButton(page).textContent()).match(/£([\d.,]*\d)/)[1].replace(/,/g, ''));
    const paid = async (page) => { for (let i = 0; i < 60 && !checkouts.length; i += 1) await page.waitForTimeout(100); return checkouts.map((c) => c.amount); };
    const offersSent = () => emails.filter((e) => /10% off/.test(e.subject)).length;
    const ask = async (page) => {
      await page.locator('[data-sqo-open]:visible').click();
      await page.locator('[data-offer-send]').click().catch(async (error) => {
        const shows = await page.evaluate((offer) => ({ picker: document.querySelectorAll('[data-saved-quote-offer-dialog]').length, offer: document.querySelector(offer)?.innerText ?? null, focus: document.activeElement?.outerHTML.slice(0, 120) }), box);
        throw new Error(`the picker's send button: ${error.message.split('\n')[0]} ${JSON.stringify(shows)}`);
      });
    };
    /** What happens to each request for the offer, in turn: lost on the way there, done but the answer lost, or as usual. */
    const connection = async ({ context, answer }, fates) => {
      await context.route('**/saved-quotes', async (route) => {
        const fate = route.request().method() === 'POST' ? fates.shift() : undefined;
        if (fate === 'never arrived') return route.abort();
        if (fate === 'answer lost') return answer({ request: () => route.request(), fulfill: () => route.abort() });
        return route.fallback();
      });
    };

    await check(`${width}px: details page, the offer is sent but the answer is lost: the full price is never taken by surprise`, async () => {
      const started = await details(await offerEnv());
      const { page, posts, done } = started;
      await fill(page);
      const price = await full(page);
      await connection(started, ['answer lost']);
      await ask(page);
      const says = page.locator('[data-saved-quote-offer-dialog] [role="alert"]');
      await says.waitFor();
      assert.match(await says.textContent(), /Your offer may have been sent\..*If nothing arrives/, 'recorded is not the same as received');
      assert.deepEqual(await page.evaluate(faultsIn, '[data-saved-quote-offer-dialog]'), []);
      assert.equal(offersSent(), 1, 'asked twice, sent once');
      await page.getByRole('button', { name: 'Close' }).click();
      assert.match(await page.locator('[data-saved-quote-offer="unsettled"]:visible').textContent(), /may have been sent/);
      assert.deepEqual(await page.evaluate(faultsIn, box), []);
      await shot(page, `details-lost-1-${width}`);
      await payButton(page).click();
      const choice = page.locator('[data-unsettled-offer-dialog]');
      await choice.waitFor();
      assert.deepEqual(await page.evaluate(faultsIn, '[data-unsettled-offer-dialog]'), []);
      await page.screenshot({ path: `${SHOTS}/${engine}-details-lost-2-${width}.png` });
      await page.getByRole('button', { name: /check my messages/ }).click();
      await page.waitForTimeout(700);
      assert.equal(toPayments(posts), 0, 'pressing Pay asked first');
      // An extra is added afterwards: the button says today's total, explains the message, and charges exactly that.
      await payButton(page).click();
      assert.match(await page.locator('[data-pay-full-price]').textContent(), new RegExp(`£${price}(\\.00)? instead`));
      assert.equal(await page.locator('[data-unsettled-changed]').count(), 0);
      await page.getByRole('button', { name: 'Close' }).click();
      await page.getByText('Terminal Drop-off', { exact: true }).filter({ visible: true }).first().click();
      await page.waitForTimeout(1500);
      const dearer = await full(page);
      assert.ok(dearer > price, 'the paid drop-off is in the total');
      await page.getByRole('checkbox', { name: /confirm the updated price/ }).check({ force: true });
      await payButton(page).click();
      assert.match(await page.locator('[data-unsettled-changed]').textContent(), new RegExp(`now £${dearer}`));
      assert.match(await page.locator('[data-unsettled-offer-dialog]').textContent(), /original quote.*until the time it gives\. Later changes aren’t included/);
      assert.deepEqual(await page.evaluate(faultsIn, '[data-unsettled-offer-dialog]'), []);
      await page.screenshot({ path: `${SHOTS}/${engine}-details-lost-3-${width}.png` });
      const says2 = Number((await page.locator('[data-pay-full-price]').textContent()).match(/£([\d.,]*\d)/)[1].replace(/,/g, ''));
      assert.equal(says2, dearer, 'the button never shows an old amount');
      assert.equal(toPayments(posts), 0);
      await page.locator('[data-pay-full-price]').click();
      assert.deepEqual(await paid(page), [dearer], 'and that is what is charged');
      await done();
      // And the link in the message books at the offer price.
      checkouts.length = emails.length = 0;
      const again = await details(await offerEnv());
      await fill(again.page);
      await connection(again, ['answer lost']);
      await ask(again.page);
      await again.page.locator('[data-saved-quote-offer-dialog] [role="alert"]').waitFor();
      const link = new URL(emails.find((e) => /10% off/.test(e.subject)).html.match(/href="([^"]*book-quote[^"]*)"/)[1].replace(/&amp;/g, '&'));
      await again.settled();
      await again.page.goto(`${base}${link.pathname}${link.search}`);
      await again.page.locator('[data-offer-summary]').waitFor();
      await again.settled();
      await again.done();
    });

    await check(`${width}px: details page, lost on the way there: asked once more by itself, one message, and on to book`, async () => {
      const started = await details(await offerEnv());
      await fill(started.page);
      await connection(started, ['never arrived']);
      await ask(started.page);
      await started.page.waitForURL(/\/book-quote\/\?id=/);
      await started.page.locator('[data-offer-summary]').waitFor();
      assert.deepEqual([offersSent(), toPayments(started.posts)], [1, 0]);
      await started.done();
    });

    await check(`${width}px: details page, no connection at all: it says it doesn't know, and asks before taking the full price`, async () => {
      const started = await details(await offerEnv());
      const { page, posts, done } = started;
      await fill(page);
      const price = await full(page);
      await connection(started, ['never arrived', 'never arrived']);
      await ask(page);
      const says = page.locator('[data-saved-quote-offer-dialog] [role="alert"]');
      await says.waitFor();
      assert.match(await says.textContent(), /don’t know whether your offer was sent/);
      assert.deepEqual([claims(posts), toPayments(posts), emails.length], [0, 0, 0]);
      await page.getByRole('button', { name: 'Close' }).click();
      await payButton(page).click();
      await page.locator('[data-unsettled-offer-dialog]').waitFor();
      assert.equal(toPayments(posts), 0);
      // Closed without choosing: the next press asks again.
      await page.getByRole('button', { name: 'Close' }).click();
      // A free extra: the total is the same, so the words must still say the message doesn't have it.
      await page.getByRole('button', { name: /Request a child seat/ }).click();
      await page.getByRole('button', { name: '1', exact: true }).filter({ visible: true }).first().click();
      await page.locator('#child-seat-notes').fill('2-year-old, child seat');
      assert.match(await page.locator('[data-saved-quote-offer="unsettled"]:visible').textContent(), /original quote.*Later changes aren’t included/);
      assert.deepEqual(await page.evaluate(faultsIn, box), []);
      assert.equal(await full(page), price);
      await payButton(page).click();
      await page.locator('[data-unsettled-offer-dialog]').waitFor();
      assert.match(await page.locator('[data-unsettled-offer-dialog]').textContent(), /Later changes aren’t included/);
      assert.equal(await page.locator('[data-unsettled-changed]').count(), 0);
      await page.getByRole('button', { name: 'Close' }).click();
      // Past the longest an offer can stand there is nothing left to ask about, and the full price books.
      await page.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 25 * 3600000; });
      await payButton(page).click();
      await page.waitForTimeout(600);
      assert.equal(await page.locator('[data-unsettled-offer-dialog]').count(), 0, 'an ended offer is not asked about');
      assert.deepEqual(await paid(page), [price]);
      await done();
    });

    await check(`${width}px: details page, missing details stop ordinary Pay, and the full-price choice after a lost offer`, async () => {
      const started = await details(await offerEnv());
      const { page, posts, done } = started;
      await payButton(page).click();
      await page.locator('#customer-name-error').waitFor();
      assert.deepEqual([toPayments(posts), checkouts.length], [0, 0], 'ordinary Pay');
      await connection(started, ['never arrived', 'never arrived']);
      await page.locator('[data-sqo-open]:visible').click();
      await page.locator('[data-saved-quote-offer-dialog] input').fill(alex.email);
      await page.locator('[data-offer-send]').click();
      await page.locator('[data-saved-quote-offer-dialog] [role="alert"]').waitFor();
      await page.getByRole('button', { name: 'Close' }).click();
      await payButton(page).click();
      await page.locator('[data-pay-full-price]').click();
      await page.waitForTimeout(900);
      assert.ok(await page.locator('#customer-name-error').isVisible(), 'the same message');
      assert.deepEqual([toPayments(posts), checkouts.length], [0, 0], 'the full-price choice');
      await done();
    });

    await check(`${width}px: details page, the offers tick belongs to the contact who gave it`, async () => {
      for (const other of [false, true]) {
        const { page, posts, done } = await details(await offerEnv());
        await fill(page);
        const tick = () => page.getByRole('checkbox', { name: /occasional offers/ });
        await tick().check({ force: true });
        await page.locator('[data-sqo-open]:visible').click();
        if (other) await page.locator('[data-saved-quote-offer-dialog] input').fill(casey.email);
        await page.locator('[data-offer-send]').click();
        await page.waitForURL(/\/book-quote\/\?id=/);
        await page.locator('[data-offer-summary]').waitFor();
        assert.equal(await tick().isChecked(), !other, other ? 'another address is asked afresh' : 'the same address keeps it');
        if (!other) {
          await page.locator('input[autocomplete="tel"]').fill(casey.mobile);
          assert.equal(await tick().isChecked(), false, 'a changed number is asked afresh');
        }
        await tickTerms(page);
        await page.getByRole('button', { name: /Confirm Booking & Pay/ }).click();
        await page.waitForURL(/checkout\.sumup\.com/);
        assert.equal(posts.find((p) => p.path === '/payments').body.booking.marketingOptIn, undefined);
        emails.length = checkouts.length = 0;
        await done();
        if (!other) clock.shift += 25 * 3600000;
      }
    });

    // The line is built into the live website only (check-review-sequence-site.ts), so this one runs against such a build.
    if (process.env.NEXT_PUBLIC_REVIEW_NOTICE !== '1') say(`NOT RUN ${engine} ${width}px: "No thanks" carried over: needs a build with NEXT_PUBLIC_REVIEW_NOTICE=1`);
    else await check(`${width}px: details page, "No thanks" to review requests is kept, even if the line can't be shown again`, async () => {
      for (const shownAgain of [true, false]) {
        const reviewLine = { on: true };
        const { page, posts, done } = await details(await offerEnv(), { reviewLine });
        await fill(page);
        await page.locator('[data-review-request-notice] input:visible').first().check({ force: true });
        reviewLine.on = shownAgain;
        await ask(page);
        await page.waitForURL(/\/book-quote\/\?id=/);
        await page.locator('[data-offer-summary]').waitFor();
        await page.waitForTimeout(500);
        assert.equal(await page.locator('[data-review-request-notice] input').count(), shownAgain ? 1 : 0);
        if (shownAgain) assert.ok(await page.locator('[data-review-request-notice] input').isChecked());
        await tickTerms(page);
        await page.getByRole('button', { name: /Confirm Booking & Pay/ }).click();
        await page.waitForURL(/checkout\.sumup\.com/);
        assert.equal(posts.find((p) => p.path === '/payments').body.booking.reviewNotice, 'no_thanks');
        emails.length = checkouts.length = 0;
        await done();
      }
    });

    await check(`${width}px: details page, everything chosen there goes with them, on a phone set to the United States`, async () => {
      const { page, posts, done } = await details(await offerEnv(), { locale: 'en-US' });
      await fill(page);
      await page.locator('select[name="heardAbout"]').selectOption({ index: 1 });
      const heard = await page.locator('select[name="heardAbout"]').inputValue();
      await page.getByRole('checkbox', { name: /occasional offers/ }).check({ force: true });
      await page.locator('[data-sqo-open]:visible').click();
      await page.locator('[data-offer-send]').click();
      await page.waitForURL(/\/book-quote\/\?id=/);
      await page.locator('[data-offer-summary]').waitFor();
      for (const typed of [alex.email, alex.mobile.replace(/\s/g, ''), alex.name.split(' ')[0]]) assert.ok(!decodeURIComponent(page.url()).replace(/[\s+]/g, '').toLowerCase().includes(typed.toLowerCase()), 'nothing they typed is in the address');
      assert.ok(await page.getByRole('checkbox', { name: /occasional offers/ }).isChecked(), 'their own choice, shown so it can be changed');
      assert.equal(await page.getByRole('checkbox', { name: /terms/i }).isChecked(), false, 'the terms are agreed again at the new price');
      const iso = posts.find((p) => p.path === '/saved-quotes').body;
      const date = JSON.stringify(iso).match(/"(?:tripDate|outboundDate)":"(\d{4})-(\d\d)-(\d\d)"/);
      const words = `${Number(date[3])} ${new Date(`${date[1]}-${date[2]}-15T12:00:00Z`).toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })} ${date[1]}`;
      assert.equal(await page.getByLabel('Pickup date').inputValue(), words);
      assert.equal(await page.getByLabel('Pickup time').inputValue(), '12:00');
      assert.ok((await page.locator('main').innerText()).includes(`${words} at 12:00 (UK time)`));
      await shot(page, `details-us-${width}`, '#book-quote-date');
      await tickTerms(page);
      await page.getByRole('button', { name: /Confirm Booking & Pay/ }).click();
      await page.waitForURL(/checkout\.sumup\.com/);
      const { booking } = posts.find((p) => p.path === '/payments').body;
      assert.deepEqual([booking.heardAbout, booking.marketingOptIn, booking.tripDate, booking.tripTime], [heard, true, `${date[1]}-${date[2]}-${date[3]}`, '12:00']);
      await done();
    });

    await check(`${width}px: details page, no browser storage: still claimed and booked, typed again`, async () => {
      const started = await start(browser, await offerEnv(), { width });
      const { page, done } = started;
      await continueButton(page).click();
      await page.locator(`${box}:visible`).waitFor();
      const block = () => Object.defineProperty(window, 'sessionStorage', { configurable: true, get() { throw new DOMException('blocked', 'SecurityError'); } });
      await page.addInitScript(block);
      await page.evaluate(block);
      await page.locator('[data-sqo-open]:visible').click();
      await page.locator('[data-saved-quote-offer-dialog] input').fill(alex.email);
      await page.locator('[data-offer-send]').click();
      await page.waitForURL(/\/book-quote\/\?id=/);
      await page.locator('[data-offer-summary]').waitFor();
      assert.equal(await page.locator('input[autocomplete="name"]').first().inputValue(), '');
      await done();
    });

    await check(`${width}px: details page, a paid drop-off and a journey going back: the offer always matches the total beside it, or isn't there`, async () => {
      const { page, done } = await details(await offerEnv());
      const agree = async () => {
        const total = (await page.locator('[data-d2-pay-total] dd:visible, [data-checkout-sticky-total] [data-checkout-total-amount]:visible').first().textContent()).trim();
        const shown = page.locator(`${box}:visible [data-sqo="prices"]`);
        if (await shown.count()) assert.equal(amounts(await shown.textContent())[1], total);
        return total;
      };
      const before = await agree();
      const terminal = page.getByText('Terminal Drop-off', { exact: true }).filter({ visible: true }).first();
      if (await terminal.count()) {
        await terminal.click();
        await page.waitForTimeout(1500);
        assert.notEqual(await agree(), before, 'the paid drop-off is in the total');
      }
      assert.equal(await page.locator('[data-website-fare-comparison]:visible, [data-fare-comparison]:visible').count(), 0, 'the fare comparison stays on the quote screen');
      await page.getByRole('button', { name: /Back to your quote/ }).first().click();
      await page.locator(`${box}:visible`).first().waitFor();
      assert.equal(await page.locator(`${box}:visible`).count(), 1, 'once on the quote screen');
      assert.match(await page.locator('[data-sqo-open]:visible').textContent(), /^Claim your 10% discount$/);
      await done();
    });
  }
  // Seen without scrolling (#1435). Desktop: in the price panel, between the total and Continue, never on a vehicle card (#1454).
  // Phones and tablets: on top of the chosen vehicle. 664px and 548px: what Safari leaves of an iPhone's screen, and of a small one. The emailed
  // code is off, as it is on the site.
  for (const [width, height] of [[320, 548], [360, 640], [390, 664], [430, 740], [820, 1100], [1024, 700], [1280, 650], [1440, 800]].filter(([w]) => !only || only.includes(w))) {
    await check(`${width}×${height}: the offer is on the first screen, with the price, and above everything else`, async () => {
      const env = await offerEnv({}, { promoSettings: { ...DEFAULT_PROMO_SETTINGS, enabled: false, blackoutDates: [], journeyBefore: null } });
      // With the promotion's end date shown, which is the taller of the two.
      const { page, done } = await start(browser, env, { width, height, promotionEndsAt: new Date(Date.now() - clock.shift + 30 * 86400000).toISOString() });
      const seen = () => page.evaluate(() => {
        const shown = (q) => [...document.querySelectorAll(q)].filter((el) => el.getClientRects().length);
        const [offer] = shown('[data-saved-quote-offer]'), r = offer.getBoundingClientRect(), item = offer.closest('[role="listitem"]');
        const uncovered = [...offer.querySelectorAll('strong, button, p')].every((el) => { const b = el.getBoundingClientRect(); return [b.top + 2, b.bottom - 2].every((y) => { const top = document.elementFromPoint(b.left + b.width / 2, y); return top && offer.contains(top); }); });
        const button = offer.querySelector('button').getBoundingClientRect();
        const go = shown('#quote-book-now-button')[0]?.getBoundingClientRect();
        return {
          count: shown('[data-saved-quote-offer]').length, uncovered, target: Math.round(button.height),
          onScreen: r.top >= 0 && r.bottom <= innerHeight, continueOnScreen: Boolean(go) && go.top >= 0 && go.bottom <= innerHeight,
          vehicle: item?.querySelector('[data-vehicle-category][aria-pressed="true"]')?.getAttribute('data-vehicle-category') ?? null,
          inPanel: Boolean(offer.closest('[data-quote-result-card]')),
          aboveBenefits: shown('[data-vehicle-selected-benefits]').every((el) => r.bottom <= el.getBoundingClientRect().top + 1 || item !== el.closest('[role="listitem"]')),
        };
      });
      const now = await seen();
      assert.ok(now.target >= 44, `the button is ${now.target}px tall`);
      delete now.target;
      // How close it is, for the next time something is added above the button. Logged only.
      if (width >= 1200) console.log(`room under Continue at ${width}×${height}: ${await page.evaluate(() => Math.round(innerHeight - document.querySelector('#quote-book-now-button').getBoundingClientRect().bottom))}px`);
      assert.deepEqual(now, { count: 1, uncovered: true, onScreen: true, continueOnScreen: true, vehicle: width >= 1200 ? null : 'saloon', inPanel: width >= 1200, aboveBenefits: true });
      assert.deepEqual(await page.evaluate(faultsIn, box), []);
      await page.screenshot({ path: `${SHOTS}/${engine}-first-screen-${width}.png` });
      // It goes with the vehicle that is chosen.
      const saloon = await priceOf(page);
      await page.locator('[data-vehicle-category="estate"]').click();
      await page.waitForFunction((was) => document.querySelector('[data-quote-fare-status="ready"]')?.textContent.trim() !== was, saloon);
      await page.locator(`${box}:visible`).waitFor();
      const estate = await seen();
      assert.deepEqual([estate.count, estate.vehicle, estate.inPanel], [1, width >= 1200 ? null : 'estate', width >= 1200]);
      assert.deepEqual(await page.evaluate(faultsIn, box), [], 'read as easily with Estate');
      await shot(page, `first-screen-estate-${width}`);
      await done();
    });
  }
  // Owner, 1 Jan 2027: "Claim your 10% discount", the saving in pounds, and a second way to it beside the full price.
  for (const [width, scale] of [...sizes, ...[[320, 2], [375, 2], [390, 2]].filter(([w]) => !only || only.includes(w))]) {
    const tag = `${width}${scale === 1 ? '' : scale === 2 ? '-200' : '-large-text'}`;
    await check(`${width}px${scale === 1 ? '' : ` at ${scale * 100}% text`}: Claim your 10% discount: the exact saving, the end date, and the same claim from the phone bar`, async () => {
      const { page, posts, done } = await start(browser, await offerEnv({ endsAt: '2099-01-07T23:59:00.000Z' }), { width, scale });
      const offer = page.locator(`${box}:visible`), full = await priceOf(page);
      const pounds = (text) => Number(text.replace(/[£,]/g, ''));
      const [offerPrice, was] = amounts(await offer.locator('[data-sqo="prices"]').textContent()), [saving] = amounts(await offer.locator('[data-sqo="saving"]').textContent());
      assert.equal(was, full);
      assert.equal(Math.round((pounds(offerPrice) + pounds(saving)) * 100), Math.round(pounds(full) * 100), 'the three figures add up');
      assert.match(await offer.locator('[data-sqo="saving"]').textContent(), /^Save £[\d.]+ on this journey$/);
      assert.deepEqual(await offer.locator('[data-sqo="small"]').allTextContents(), ['Valid for up to 24 hours from claiming.', '10% offer ends Wednesday 7 January 2099, 11:59pm.']);
      assert.equal(await offer.locator('[data-sqo-open]').textContent(), 'Claim your 10% discount');
      assert.deepEqual(await page.evaluate(faultsIn, box), []);
      const link = page.locator('[data-sqo-sticky-open]:visible');
      assert.equal(await link.count(), width < 1200 ? 1 : 0, 'desktop has the button itself under the total');
      const before = posts.length;
      if (width < 1200) {
        await page.screenshot({ path: `${SHOTS}/${engine}-claim-${tag}.png` });
        const clear = await page.evaluate(() => {
          const el = document.querySelector('[data-sqo-sticky-open]'), r = el.getBoundingClientRect(), edge = getComputedStyle(el, '::after');
          const others = [...document.querySelectorAll('[data-d2-sticky] button')].filter((b) => b !== el && b.getClientRects().length);
          const touches = others.some((b) => { const o = b.getBoundingClientRect(); return o.left < r.right && o.right > r.left && o.top < r.bottom && o.bottom > r.top; });
          const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          // The words themselves: the button's own overflow is its invisible tap area.
          const range = document.createRange(); range.selectNodeContents(el); const w = range.getBoundingClientRect();
          // Every neighbour, pressed at its middle and just inside each corner, still gets the press itself, and so does this link.
          const gets = (b) => { const o = b.getBoundingClientRect(), x = o.width / 6, y = o.height / 4; return [[o.left + o.width / 2, o.top + o.height / 2], [o.left + x, o.top + y], [o.right - x, o.top + y], [o.left + x, o.bottom - y], [o.right - x, o.bottom - y]].every(([px, py]) => { const hit = document.elementFromPoint(px, py); return hit && b.contains(hit); }); };
          const stolen = [el, ...others].filter((b) => !gets(b)).map((b) => b.textContent.trim());
          return { stolen, onTop: el.contains(top), touches, cut: w.left < 0 || w.right > r.right + 1 || w.height > r.height + parseFloat(getComputedStyle(el).fontSize) / 2 || r.top < 0 || r.bottom > innerHeight || others.some((b) => b.getBoundingClientRect().right > innerWidth + 1), colour: getComputedStyle(el).webkitTextFillColor, tap: Math.round(r.height - parseFloat(edge.top) - parseFloat(edge.bottom)) };
        });
        assert.deepEqual(clear.stolen, [], 'each button in the bar gets its own press');
        assert.ok(clear.tap >= 44, `it can be tapped over ${clear.tap}px`);
        assert.deepEqual([clear.onTop, clear.touches, clear.cut, clear.colour], [true, false, false, 'rgb(20, 97, 47)']);
        assert.deepEqual([await link.textContent(), await link.getAttribute('aria-label')], ['Claim 10% off', 'Claim your 10% discount']);
        await link.click();
      } else {
        await page.screenshot({ path: `${SHOTS}/${engine}-claim-${tag}.png` });
        await offer.locator('[data-sqo-open]').click();
      }
      assert.equal(await page.locator('[data-saved-quote-offer-dialog]:visible').count(), 1, 'one picker');
      assert.equal(await priceOf(page), full, 'nothing changes until it is claimed');
      assert.equal(posts.length, before, 'and nothing is sent');
      await page.locator('[data-saved-quote-offer-dialog] input').fill(alex.email);
      await page.locator('[data-offer-send]').click();
      await page.locator('[data-saved-quote-offer="claimed"]:visible').waitFor();
      assert.deepEqual([await priceOf(page), await link.count()], [offerPrice, 0]);
      // The claimed total on the chosen card and in the bar: whole, inside its box, clear of the buttons beside it.
      assert.deepEqual(await cardTotals(page), [`saloon ${offerPrice}`]);
      const cardFaults = await page.evaluate(() => {
        const wide = (el) => { const r = document.createRange(); r.selectNodeContents(el); return r.getBoundingClientRect(); };
        const total = [...document.querySelectorAll('[data-vehicle-card-total]')].find((el) => el.getClientRects().length), edge = total.closest('[data-vehicle-category]').getBoundingClientRect().right;
        const faults = [total, ...total.children].filter((el) => wide(el).right > edge - 4).map((el) => `past the card's edge: ${el.textContent}`);
        const bar = document.querySelector('[data-d2-sticky]');
        if (bar?.getClientRects().length) for (const words of bar.querySelectorAll('[data-d2-sticky-label], [data-d2-sticky-price] strong, [data-d2-price-details]')) {
          const w = wide(words);
          if (words.scrollWidth > words.clientWidth + 1 && getComputedStyle(words).overflowX !== 'visible') faults.push(`cut short: ${words.textContent}`);
          for (const b of bar.querySelectorAll('button:not([data-d2-price-details])')) { const o = b.getBoundingClientRect(); if (b.getClientRects().length && o.left < w.right - 1 && o.right > w.left + 1 && o.top < w.bottom - 1 && o.bottom > w.top + 1) faults.push(`${words.textContent} under ${b.textContent}`); }
        }
        if (bar?.getClientRects().length && bar.getBoundingClientRect().height > innerHeight * 0.45) faults.push(`the bar covers ${Math.round(bar.getBoundingClientRect().height / innerHeight * 100)}% of the screen`);
        return faults;
      });
      assert.deepEqual(cardFaults, [], 'the card and the bar at the claimed price');
      await page.locator('[data-vehicle-card-total]:visible').evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - innerHeight / 2));
      await page.waitForTimeout(250);
      await page.screenshot({ path: `${SHOTS}/${engine}-claimed-card-${tag}.png` });
      await done();
    });
  }
  // Left open past the end, with nobody touching it: the page lets go of the offer by itself.
  for (const width of [390, 1440].filter((w) => !only || only.includes(w))) {
    await check(`${width}px: the promotion ended since the page was opened: the offer, its link and an open picker go by themselves`, async () => {
      // By the browser's own clock: the Worker's is moved in these tests.
      const blank = await browser.newPage(), ends = new Date(await blank.evaluate(() => Date.now()) + 12000).toISOString();
      await blank.close();
      const { page, posts, done } = await start(browser, await offerEnv(), { width, promotionEndsAt: ends });
      await page.locator('[data-sqo-open]:visible').click();
      await page.locator('[data-saved-quote-offer-dialog]:visible').waitFor();
      const before = posts.length;
      await page.locator('[data-saved-quote-offer-dialog]').waitFor({ state: 'detached', timeout: 15000 });
      assert.ok(await page.evaluate(() => Date.now()) >= Date.parse(ends), 'not before the end');
      assert.deepEqual([await page.locator(`${box}:visible`).count(), await page.locator('[data-sqo-sticky-open]:visible').count(), posts.length], [0, 0, before]);
      assert.match(await priceOf(page), /^£/);
      assert.ok(await continueButton(page).isEnabled());
      await done();
    });
    await check(`${width}px: details page: coming back to the tab, before and after the promotion ends, loses nothing typed and sends nothing`, async () => {
      const blank = await browser.newPage(), ends = new Date(await blank.evaluate(() => Date.now()) + 20000).toISOString();
      await blank.close();
      const { page, posts, done } = await start(browser, await offerEnv(), { width, promotionEndsAt: ends });
      await continueButton(page).click();
      const email = page.locator('form input[type="email"]:visible').first(), name = page.locator('input[autocomplete="name"]:visible').first(), phone = page.locator('input[type="tel"]:visible').first();
      await name.fill(alex.name); await email.fill(alex.email); await phone.fill(alex.mobile);
      const before = posts.length;
      const back = () => page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); });
      const kept = async () => assert.deepEqual([await name.inputValue(), await email.inputValue(), (await phone.inputValue()).replace(/\D/g, '').slice(-9), posts.length], [alex.name, alex.email, alex.mobile.replace(/\D/g, '').slice(-9), before]);
      await back(); await kept();
      assert.equal(await page.locator(`${box}:visible`).count(), 1, 'still offered before the end');
      await page.locator(`${box}:visible`).waitFor({ state: 'detached', timeout: 30000 });
      await back(); await kept();
      assert.ok(await page.evaluate(() => Date.now()) >= Date.parse(ends));
      await done();
    });
  }
  await check('844×390: a phone on its side: the claim link and every button in the bar get their own press', async () => {
    const { page, done } = await start(browser, await offerEnv(), { width: 390 });
    // Quoted upright, then turned.
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForTimeout(500);
    const stolen = await page.evaluate(() => [...document.querySelectorAll('[data-d2-sticky] button')].filter((b) => b.getClientRects().length).filter((b) => { const o = b.getBoundingClientRect(), hit = document.elementFromPoint(o.left + o.width / 2, o.top + o.height / 2); return !hit || !b.contains(hit); }).map((b) => b.textContent));
    assert.deepEqual(stolen, []);
    await page.locator('[data-sqo-sticky-open]:visible').click();
    assert.equal(await page.locator('[data-saved-quote-offer-dialog]:visible').count(), 1);
    await done();
  });
  await check('the promotion has ended since the price was worked out: no offer, nothing in the bar, the ordinary price stays', async () => {
    const { page, done } = await start(browser, await offerEnv(), { width: 390, promotionEndsAt: '2026-12-31T23:59:00.000Z' });
    assert.deepEqual([await page.locator(`${box}:visible`).count(), await page.locator('[data-sqo-sticky-open]:visible').count()], [0, 0]);
    assert.match(await page.locator('[data-d3-sticky-save-quote-note]:visible').textContent(), /Save now, book later/);
    await done();
  });
  // The longest things that can be shown: a four-figure price, on the dearer vehicle, and a long email address once claimed.
  for (const width of [320, 390, 1440].filter((w) => !only || only.includes(w))) {
    await check(`${width}px: a price over £1,000 and a long email address, claimed, with nothing cut or covered`, async () => {
      const env = await offerEnv();
      const pricing = await getOwnerPricingSettings(env.TRACKING_STORE);
      await saveOwnerPricingSettings(env.TRACKING_STORE, { ...pricing, saloonFormula: { enabled: true, startingChargeGbp: 500, ratePerMileGbp: 22, minimumFareGbp: 30 } });
      clock.shift += 60000;
      const { page, done } = await start(browser, env, { width });
      const saloon = await priceOf(page);
      await page.locator('[data-vehicle-category="estate"]').click();
      await page.waitForFunction((was) => document.querySelector('[data-quote-fare-status="ready"]')?.textContent.trim() !== was, saloon);
      await page.locator(`${box}:visible`).waitFor();
      const [offerPrice, was] = amounts(await page.locator(`${box}:visible [data-sqo="prices"]`).textContent());
      assert.ok(Number(was.replace(/[£,]/g, '')) >= 1000, was);
      assert.deepEqual(await page.evaluate(faultsIn, box), [], 'the offer');
      await shot(page, `long-1-offer-${width}`);
      const long = 'alexandria.example-with-a-very-long-name.and-another@a-long-company-name.example.com';
      await page.locator('[data-sqo-open]:visible').click();
      await page.locator('[data-saved-quote-offer-dialog] input').fill(long);
      await page.locator('[data-offer-send]').click();
      await page.locator('[data-saved-quote-offer="claimed"]:visible').waitFor();
      assert.ok((await page.locator('[data-saved-quote-offer="claimed"]:visible').textContent()).includes(long));
      assert.equal(await priceOf(page), offerPrice);
      assert.deepEqual(await page.evaluate(faultsIn, box), [], 'the claimed offer');
      await shot(page, `long-2-claimed-${width}`);
      const clear = await page.evaluate(() => {
        const go = [...document.querySelectorAll('#quote-book-now-button')].find((el) => el.getClientRects().length), r = go.getBoundingClientRect();
        const price = document.querySelector('[data-d2-sticky-price] strong');
        const p = price?.getClientRects().length ? price.getBoundingClientRect() : null;
        return { pressable: go.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)), priceClear: !p || p.right <= r.left || p.bottom <= r.top || p.top >= r.bottom };
      });
      if (width < 1200) assert.deepEqual(clear, { pressable: true, priceClear: true }, 'Continue and the price in the bottom bar');
      await continueButton(page).click();
      await page.waitForURL(/\/book-quote\/\?id=/);
      await done();
    });
  }
  // Between Dublin Airport and Belfast International, both ways (#1438): shown at one price, then refused when it was asked for.
  for (const width of [390, 1440].filter((w) => !only || only.includes(w))) {
    const twoAirports = async () => {
      const env = await offerEnv();
      await saveBelfastDublinOfferSettings(env.TRACKING_STORE, { website: 'on', whatsapp: 'off', percent: 10 }, new Date());
      const pricing = await getOwnerPricingSettings(env.TRACKING_STORE);
      await saveOwnerPricingSettings(env.TRACKING_STORE, { ...pricing, terminalAccess: { ...pricing.terminalAccess, bfsGbp: 5, bhdGbp: 4, alwaysIncluded: true } });
      clock.shift += 60000;
      return env;
    };
    const dublin = { from: 'Dublin Airport, Co. Dublin, Ireland', to: 'BFS', place: { lat: 53.4264, lng: -6.2499, countryCode: 'IE', postalCode: '' } };
    const belfast = { from: 'Belfast International Airport, Airport Rd, Aldergrove BT29 4AB, UK', to: 'DUB', place: { lat: 54.6575, lng: -6.2158, countryCode: 'GB', postalCode: 'BT29 4AB' } };
    for (const [name, route] of [['Dublin Airport to Belfast International', dublin], ['Belfast International to Dublin Airport', belfast]]) await check(`${width}px: ${name}, claimed and paid at the price shown`, async () => {
      const tag = `${route.to.toLowerCase()}-${width}`;
      const { page, done } = await start(browser, await twoAirports(), { width, ...route });
      const full = await priceOf(page);
      const [offerPrice, was] = amounts(await page.locator(`${box}:visible [data-sqo="prices"]`).textContent());
      assert.equal(was, full);
      await shot(page, `airports-1-offer-${tag}`);
      await page.locator('[data-sqo-open]:visible').click();
      await page.locator('[data-saved-quote-offer-dialog] input').fill(alex.email);
      await page.locator('[data-offer-send]').click();
      const refused = page.locator('[data-saved-quote-offer-dialog] [role="alert"]');
      await page.locator('[data-saved-quote-offer="claimed"]:visible').or(refused).first().waitFor();
      assert.equal(await refused.count() ? await refused.textContent() : '', '', 'not refused');
      assert.equal(await priceOf(page), offerPrice);
      await shot(page, `airports-2-claimed-${tag}`);
      await continueButton(page).click();
      await page.waitForURL(/\/book-quote\/\?id=/);
      await page.locator('[data-offer-summary]').waitFor();
      assert.deepEqual(await page.evaluate(faultsIn, '[data-offer-summary]'), [], 'the booking page');
      await shot(page, `airports-3-booking-${tag}`, '[data-offer-summary]');
      await page.locator('input[autocomplete="name"]').first().fill(alex.name);
      await page.locator('input[autocomplete="tel"]').fill(alex.mobile);
      const flight = page.locator('input[placeholder*="EI"]:visible, input[name*="flight" i]:visible, input[id*="flight" i]:visible').first();
      if (await flight.count()) await flight.fill('EI123');
      for (const tick of await page.locator('input[type="checkbox"]:visible').all()) await tick.check({ force: true });
      await page.getByRole('button', { name: /Confirm Booking & Pay/ }).click();
      await page.waitForURL(/checkout\.sumup\.com/);
      assert.equal(`£${checkouts[0].amount.toFixed(checkouts[0].amount % 1 ? 2 : 0)}`, offerPrice, 'exactly the price shown');
      await done();
    });
    await check(`${width}px: Dublin Airport to Belfast International, switched off: refused in plain words if the page is old, then not shown`, async () => {
      const env = await twoAirports();
      const { page, done } = await start(browser, env, { width, ...dublin });
      const full = await priceOf(page);
      await saveBelfastDublinOfferSettings(env.TRACKING_STORE, { website: 'off', whatsapp: 'off', percent: 10 }, new Date());
      await page.locator('[data-sqo-open]:visible').click();
      await page.locator('[data-saved-quote-offer-dialog] input').fill(alex.email);
      await page.locator('[data-offer-send]').click();
      const says = page.locator('[data-saved-quote-offer-dialog] [role="alert"]');
      await says.waitFor();
      assert.match(await says.textContent(), /offer isn't available for this journey\. Your fixed price is unchanged/);
      assert.equal(emails.length + checkouts.length, 0);
      await page.getByRole('button', { name: 'Close' }).click();
      assert.equal(await priceOf(page), full);
      await done();
      const fresh = await start(browser, env, { width, ...dublin });
      assert.equal(await fresh.page.locator(`${box}:visible`).count(), 0, 'not shown');
      await continueButton(fresh.page).click();
      await fresh.page.locator('input[autocomplete="email"]:visible, #book-email:visible, input[type="email"]:visible').first().waitFor();
      await fresh.done();
    });
  }
  // A Smart Journey fare beside the real quote (#1319): each button names the whole amount payable, airport charges
  // included, and a claimed 10% offer leaves no button naming a fare the customer would not get.
  for (const [width, scale] of [[320, 1], [390, 1], [390, 1.5], [820, 1], [1440, 1], [1440, 1.5]].filter(([w]) => !only || only.includes(w))) {
    const at = `${width}px${scale === 1 ? '' : ' at 150% text'}`, tag = `${width}${scale === 1 ? '' : '-large-text'}`;
    const sj = '[data-smart-journey-quote-offer]:visible';
    const pounds = (text) => Number(amounts(text).at(-1).replace(/[£,]/g, ''));
    const withAccess = async () => {
      const env = await offerEnv();
      const pricing = await getOwnerPricingSettings(env.TRACKING_STORE);
      await saveOwnerPricingSettings(env.TRACKING_STORE, { ...pricing, terminalAccess: { ...pricing.terminalAccess, bfsGbp: 5, bhdGbp: 4, alwaysIncluded: true } });
      clock.shift += 60000;
      return env;
    };
    const city = { lat: 54.5965, lng: -5.9301, countryCode: 'GB', postalCode: 'BT1 5GS' };
    for (const [name, route, services] of [
      ['to Belfast International', {}, 5],
      ['Belfast to Dublin Airport', { from: 'Belfast City Hall, Donegall Square N, Belfast BT1 5GS', to: 'DUB', place: city }, 0],
      ['Dublin Airport to Belfast', { from: 'Dublin Airport, Co. Dublin, Ireland', to: 'BHD', place: { lat: 53.4264, lng: -6.2499, countryCode: 'IE', postalCode: '' } }, 4],
    ]) await check(`${at}: ${name}, the Smart Journey buttons name the whole amount`, async () => {
      const { page, done } = await start(browser, await withAccess(), { width, scale, smartJourneySavingGbp: 12, ...route });
      await page.locator(sj).waitFor();
      const full = pounds(await priceOf(page));
      assert.equal(pounds(await page.locator(`${sj} [data-smart-journey-continue-original]`).textContent()), full, 'the original fare is the price on screen');
      assert.equal(pounds(await page.locator(`${sj} [data-smart-journey-book]`).textContent()), Math.round((full - 12) * 100) / 100, 'the Smart Journey fare is that price less the saving');
      const line = page.locator(`${sj} [data-smart-journey-quote-total]`);
      assert.equal(await line.count() ? pounds(await line.textContent()) : 0, services, 'the airport charge on top, once');
      assert.deepEqual(await page.evaluate(faultsIn, '[data-smart-journey-quote-offer]'), []);
      await shot(page, `smart-journey-${route.to ?? 'BFS'}-${tag}`, '[data-smart-journey-quote-offer]');
      await page.locator(`${sj} [data-smart-journey-book]`).click();
      const pay = page.getByRole('button', { name: /Pay £.*Confirm Booking/ }).first();
      await page.locator('#name').waitFor();
      const inFull = page.getByRole('button', { name: /Pay in Full Online/ });
      if (await inFull.count()) await inFull.first().click();
      assert.equal(pounds(await pay.textContent()), Math.round((full - 12) * 100) / 100, 'and the same amount at payment');
      assert.equal(await page.locator(box).count(), 0, 'a Smart Journey fare is never offered the 10% as well');
      await done();
    });
    await check(`${at}: the 10% offer claimed beside a Smart Journey fare: one discount, and no button for the other`, async () => {
      const { page, done } = await start(browser, await withAccess(), { width, scale, smartJourneySavingGbp: 12 });
      await page.locator(sj).waitFor();
      const [offerPrice] = amounts(await page.locator(`${box}:visible [data-sqo="prices"]`).textContent());
      await shot(page, `smart-journey-both-${tag}`, '[data-smart-journey-quote-offer]');
      await page.locator('[data-sqo-open]:visible').click();
      await page.locator('[data-saved-quote-offer-dialog] input').fill(alex.email);
      await page.locator('[data-offer-send]').click();
      await page.locator('[data-saved-quote-offer="claimed"]:visible').waitFor();
      assert.equal(await page.locator('[data-sqo-sticky-open]').count(), 0, 'nor a second claim in the bar');
      assert.equal(await page.locator(sj).count(), 0, 'no Smart Journey button that would open the 10% quotation instead');
      assert.equal(await priceOf(page), offerPrice, 'the 10% price alone');
      await shot(page, `smart-journey-claimed-${tag}`);
      await continueButton(page).click();
      await page.waitForURL(/\/book-quote\/\?id=/);
      await page.locator('[data-offer-summary]').waitFor();
      assert.ok((await page.locator('body').textContent()).includes(offerPrice));
      await done();
    });
  }
  for (const width of [390, 820, 1440].filter((w) => !only || only.includes(w))) {
    await check(`${width}px: the switch off, or Belfast to Dublin: nothing is added`, async () => {
      for (const [settings, options] of [[{ website: 'off' }, {}], [{}, { from: 'Belfast City Hall, Donegall Square N, Belfast BT1 5GS', to: 'DUB' }]]) {
        const { page, done } = await start(browser, await offerEnv(settings), { width, ...options });
        assert.equal(await page.locator(box).count(), 0);
        if (settings.website) await shot(page, `switch-off-${width}`, '[data-quote-fare-status="ready"]');
        await done();
      }
    });
    await check(`${width}px: before WhatsApp approves its message, email is the only choice`, async () => {
      whatsAppOffer.status = 'pending';
      try {
        const { page, done } = await start(browser, await offerEnv(), { width });
        await page.locator('[data-sqo-open]:visible').click();
        const dialog = page.locator('[data-saved-quote-offer-dialog]');
        assert.equal(await dialog.locator('[data-offer-channel]').count(), 0);
        assert.equal(await dialog.locator('input').getAttribute('type'), 'email');
        assert.doesNotMatch(await dialog.textContent(), /WhatsApp/);
        await shot(page, `email-only-${width}`, '[data-saved-quote-offer-dialog]');
        await dialog.locator('input').fill(casey.email);
        await page.locator('[data-offer-send]').click();
        await page.locator('[data-saved-quote-offer="claimed"]:visible').waitFor();
        await done();
      } finally { whatsAppOffer.status = 'approved'; }
    });
    await check(`${width}px: New Year's Day, beside its holiday notice`, async () => {
      const { page, done } = await start(browser, await offerEnv(), { width, date: '2028-01-01' });
      assert.equal(await page.locator(`${box}:visible`).count(), 1);
      assert.deepEqual(await page.evaluate(faultsIn, box), []);
      assert.equal(amounts(await page.locator(`${box}:visible [data-sqo="prices"]`).textContent())[1], await priceOf(page));
      await shot(page, `new-years-day-${width}`);
      await done();
    });
    await check(`${width}px: claimed, then another time at the same ordinary price: the card and the summary go back to the full price`, async () => {
      const { page, done } = await start(browser, await offerEnv(), { width });
      const full = await priceOf(page);
      await page.locator('[data-sqo-open]:visible').click();
      await page.locator('[data-saved-quote-offer-dialog] input').fill(casey.email);
      await page.locator('[data-offer-send]').click();
      await page.locator('[data-saved-quote-offer="claimed"]:visible').waitFor();
      const claimed = await priceOf(page);
      assert.deepEqual(await cardTotals(page), [`saloon ${claimed}`]);
      await page.locator('[data-d2-edit]:visible,[data-results-journey-edit]:visible').first().click();
      await page.locator('#time').fill('13:00', { force: true });
      await page.getByRole('button', { name: /Get My Fixed Price/ }).last().click(); await chooseVehicle(page);
      await page.waitForFunction((was) => document.querySelector('[data-quote-fare-status="ready"]')?.textContent.trim() === was, full);
      await page.waitForTimeout(500);
      assert.deepEqual([await cardTotals(page), await page.locator('[data-saved-quote-offer="claimed"]:visible').count()], [[`saloon ${full}`], 0], 'the claimed price belongs to the first time only');
      await done();
    });
    await check(`${width}px: another vehicle has its own offer, and drops one already claimed`, async () => {
      const { page, done } = await start(browser, await offerEnv(), { width });
      const saloon = await priceOf(page);
      const estate = async () => page.locator('[data-vehicle-option]:visible, [data-quote-vehicle]:visible, button:visible', { hasText: /^Estate|Estate/ }).first().click();
      await page.locator('[data-sqo-open]:visible').click();
      await page.locator('[data-saved-quote-offer-dialog] input').fill(casey.email);
      await page.locator('[data-offer-send]').click();
      await page.locator('[data-saved-quote-offer="claimed"]:visible').waitFor();
      const claimed = await priceOf(page);
      await estate();
      await page.waitForFunction((was) => document.querySelector('[data-quote-fare-status="ready"]')?.textContent.trim() !== was, claimed);
      await page.waitForTimeout(500);
      assert.equal(await page.locator('[data-saved-quote-offer="claimed"]:visible').count(), 0);
      assert.notEqual(await priceOf(page), saloon);
      assert.deepEqual(await cardTotals(page), [`estate ${await priceOf(page)}`], 'the Estate card has its own full price, and the Saloon none');
      // Asking again for the same journey is refused in plain words, and the ordinary price still goes on.
      await page.locator('[data-sqo-open]:visible').click();
      await page.locator('[data-saved-quote-offer-dialog] input').fill(casey.email);
      await page.locator('[data-offer-send]').click();
      await page.locator('[data-saved-quote-offer-dialog] [role="alert"]').waitFor();
      assert.match(await page.locator('[data-saved-quote-offer-dialog] [role="alert"]').textContent(), /may have been sent\..*If nothing arrives/);
      await shot(page, `refused-${width}`, '[data-saved-quote-offer-dialog]');
      await page.getByRole('button', { name: 'Close' }).click();
      await continueButton(page).click();
      await page.waitForTimeout(600);
      assert.doesNotMatch(page.url(), /book-quote/, 'the ordinary booking steps');
      await done();
    });
    await check(`${width}px: a message that can't be sent says so, and the price is unchanged`, async () => {
      const { page, done } = await start(browser, await offerEnv(), { width });
      const full = await priceOf(page);
      emailAnswers.push(422, 422, 422);
      await page.locator('[data-sqo-open]:visible').click();
      await page.locator('[data-saved-quote-offer-dialog] input').fill(casey.email);
      await page.locator('[data-offer-send]').click();
      await page.locator('[data-saved-quote-offer-dialog] [role="alert"]').waitFor();
      assert.match(await page.locator('[data-saved-quote-offer-dialog] [role="alert"]').textContent(), /couldn't send that email/);
      await page.getByRole('button', { name: 'Close' }).click();
      assert.equal(await priceOf(page), full);
      await done();
    });
    await check(`${width}px: the browser drops the move from the message's link to the booking page: the quote and its button are shown`, async () => {
      const env = await offerEnv();
      const { page, context, posts, settled, cutOff, done } = await start(browser, env, { width });
      await page.locator('[data-sqo-open]:visible').click();
      await page.locator('[data-saved-quote-offer-dialog] input').fill(casey.email);
      await page.locator('[data-offer-send]').click();
      await page.locator('[data-saved-quote-offer="claimed"]:visible').waitFor();
      const saved = [...env.TRACKING_STORE.data.keys()].find((k) => k.startsWith('saved-quote:token:')).split(':').pop();
      await settled();
      // An answer of "no content" leaves the browser where it is, as a dropped move does.
      let dropped = 0;
      const drop = (route) => { if (!route.request().isNavigationRequest()) return route.fallback(); dropped += 1; return route.fulfill({ status: 204 }); };
      await context.route('**/book-quote/**', drop);
      await page.goto('about:blank');
      await page.goto(`${base}/quote/#t=${saved}`);
      const summary = page.locator('[data-saved-quote-summary]:visible');
      await summary.waitFor({ timeout: 20000 });
      assert.equal(dropped, 2, 'one more try before the quote is shown');
      assert.match(await summary.innerText(), /Your 10% offer[\s\S]*Offer valid until[\s\S]*Book now at £/);
      await shot(page, `dropped-${width}`, '[data-saved-quote-summary]');
      assert.deepEqual(await page.evaluate(faultsIn, '[data-saved-quote-summary]'), []);
      await settled();
      assert.deepEqual(cutOff, [], 'nothing the shown quote needs was cut off');
      await page.waitForTimeout(7000);
      assert.equal(dropped, 2, 'it never keeps trying');
      await context.unroute('**/book-quote/**', drop);
      await settled();
      // The button itself, tapped. It points at the live site, which is stood in for here.
      const tapped = [];
      const live = (route) => { tapped.push(route.request().url()); return route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Booking page</title>' }); };
      await context.route('https://www.myairporttaxini.co.uk/**', live);
      await summary.getByRole('link', { name: /^Book now at £/ }).click();
      for (let i = 0; i < 50 && !tapped.length; i += 1) await page.waitForTimeout(100);
      const to = new URL(tapped[0]);
      assert.equal(to.pathname, '/book-quote/');
      await context.unroute('https://www.myairporttaxini.co.uk/**', live);
      await page.goto(`${base}${to.pathname}${to.search}`);
      await page.locator('[data-offer-summary]').waitFor();
      await settled();
      // Dropped once only: the second try takes them to the booking page by itself.
      let first = 0;
      const once = (route) => { if (!route.request().isNavigationRequest() || first) return route.fallback(); first += 1; return route.fulfill({ status: 204 }); };
      await context.route('**/book-quote/**', once);
      await page.goto('about:blank');
      await page.goto(`${base}/quote/#t=${saved}`);
      // Not waitForURL: that gives up at the dropped move.
      for (let i = 0; i < 100 && !/\/book-quote\/\?id=/.test(page.url()); i += 1) await page.waitForTimeout(200);
      assert.match(page.url(), /\/book-quote\/\?id=/, 'the second try takes them there');
      assert.equal(first, 1);
      await settled();
      // A slow first answer, longer than the wait for the second try: still one booking page, and nothing is asked to pay.
      let slow = 0;
      const late = async (route) => { if (!route.request().isNavigationRequest()) return route.fallback(); slow += 1; if (slow === 1) await new Promise((r) => setTimeout(r, 4000)); return route.fallback().catch(() => {}); };
      await context.route('**/book-quote/**', late);
      await page.goto('about:blank');
      await page.goto(`${base}/quote/#t=${saved}`);
      for (let i = 0; i < 100 && !/\/book-quote\/\?id=/.test(page.url()); i += 1) await page.waitForTimeout(200);
      await page.locator('[data-offer-summary]').waitFor();
      await page.waitForTimeout(4000);
      assert.equal(slow, 2, 'the late first answer starts nothing more');
      assert.match(page.url(), /\/book-quote\/\?id=/);
      await context.unroute('**/book-quote/**', late);
      await settled();
      assert.deepEqual(posts.filter((post) => /payment|checkout/.test(post.path)), [], 'nothing was paid or started');
      await done();
    });
    await check(`${width}px: a saved quote without the offer, one being changed, an ended one and the wait: all can be read`, async () => {
      const env = await offerEnv();
      const { page, context, settled, done } = await start(browser, env, { width });
      await page.locator('[data-sqo-open]:visible').click();
      await page.locator('[data-saved-quote-offer-dialog] input').fill(casey.email);
      await page.locator('[data-offer-send]').click();
      await page.locator('[data-saved-quote-offer="claimed"]:visible').waitFor();
      const saved = [...env.TRACKING_STORE.data.keys()].find((k) => k.startsWith('saved-quote:token:')).split(':').pop();
      await settled();
      const found = await (await worker.fetch(new Request(`https://internal.invalid/saved-quotes/by-token?t=${saved}`, { headers: { Origin: 'https://www.myairporttaxini.co.uk', 'CF-Connecting-IP': '192.0.2.9' } }), env, { waitUntil: () => {}, passThroughOnException: () => {} })).json();
      const { offer, heldPrice, ...plain } = found.quote;
      assert.ok(offer && heldPrice, 'the server holds both');
      let moves = 0, answer = {}, hold;
      await context.route('**/book-quote/**', (route) => { if (!route.request().isNavigationRequest()) return route.fallback(); moves += 1; return route.fulfill({ status: 204 }); });
      await context.route('**/saved-quotes/by-token**', async (route) => {
        if (route.request().method() === 'OPTIONS') return route.fallback();
        await hold;
        return route.fulfill({ status: answer.ok ? 200 : 410, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(answer) });
      });
      const open = async (reply, hash = '') => { moves = 0; answer = reply; await page.goto('about:blank'); await page.goto(`${base}/quote/#t=${saved}${hash}`); };
      const summary = page.locator('[data-saved-quote-summary]:visible');
      const readable = async (name, selector = '[data-saved-quote-summary]') => { assert.deepEqual(await page.evaluate(faultsIn, selector), [], name); await shot(page, `${name}-${width}`, selector); await settled(); };

      await open({ ok: true, quote: { ...plain, heldPrice } });
      await summary.waitFor({ timeout: 20000 });
      assert.equal(moves, 2);
      assert.match(await summary.innerText(), /Your saved quote · £[\s\S]*Price held until[\s\S]*Book at £/);
      assert.doesNotMatch(await summary.innerText(), /offer|10%/i);
      await readable('held');

      await open({ ok: true, quote: plain });
      await summary.waitFor();
      assert.equal(moves, 0, 'no price is held, so it goes nowhere');
      assert.match(await summary.innerText(), /original fare £[\s\S]*recalculated using current prices/);
      assert.equal(await summary.locator('a').count(), 0, 'and an old price has no booking button');
      await readable('ordinary');

      await open({ ok: true, quote: { ...plain, heldPrice, offer } }, '&edit=1');
      await summary.waitFor();
      assert.equal(moves, 0, 'changing the journey stays here');
      await readable('changing');

      let release;
      hold = new Promise((resolve) => { release = resolve; });
      await open({ ok: false, error: 'expired' });
      await page.locator('main [role="status"]').waitFor();
      assert.deepEqual(await page.evaluate(faultsIn, 'main'), [], 'the wait');
      release();
      await page.locator('main [role="alert"]').waitFor();
      assert.match(await page.locator('main').innerText(), /expired[\s\S]*Get a new quote/);
      assert.equal(moves, 0);
      await readable('ended', 'main');
      await done();
    });
    await check(`${width}px: the message's own link, then the end of the offer`, async () => {
      const env = await offerEnv();
      const { page, lookups, settled, cutOff, done } = await start(browser, env, { width });
      await page.locator('[data-sqo-open]:visible').click();
      await page.locator('[data-saved-quote-offer-dialog] input').fill(casey.email);
      await page.locator('[data-offer-send]').click();
      await page.locator('[data-saved-quote-offer="claimed"]:visible').waitFor();
      const link = new URL(emails.find((e) => /10% off/.test(e.subject)).html.match(/href="([^"]*book-quote[^"]*)"/)[1].replace(/&amp;/g, '&'));
      const saved = [...env.TRACKING_STORE.data.keys()].find((k) => k.startsWith('saved-quote:token:')).split(':').pop();
      // Opened several times: this is the link in the customer's message, so once is not enough.
      for (let visit = 1; visit <= 4; visit += 1) {
        await settled();
        await page.goto('about:blank');
        await page.goto(`${base}/quote/#t=${saved}`);
        await page.waitForURL(/\/book-quote\/\?id=/).catch(async (error) => {
          const shown = (await page.locator('main').innerText().catch(() => '')).trim().slice(0, 200);
          throw new Error(`visit ${visit} stayed on ${new URL(page.url()).pathname}; lookups: ${JSON.stringify(lookups)}; the page says: ${shown}; ${error.message.split('\n')[0]}`);
        });
        assert.equal(new URL(page.url()).searchParams.get('id'), link.searchParams.get('id'), 'WhatsApp and email lead to the same quotation');
      }
      await settled();
      clock.shift += (24 * 60 + 1) * 60000;
      await page.goto(`${base}${link.pathname}${link.search}`);
      await page.locator('[data-offer-ended]').waitFor();
      assert.deepEqual(await page.evaluate(faultsIn, '[data-offer-ended]'), []);
      await shot(page, `ended-${width}`, '[data-offer-ended]');
      await settled();
      const fullLink = await page.locator('[data-offer-ended] a').getAttribute('href');
      await page.goto(`${base}${new URL(fullLink).pathname}${new URL(fullLink).search}`);
      await page.getByRole('button', { name: /Confirm Booking & Pay/ }).waitFor();
      assert.equal(await page.locator('[data-offer-summary]').count(), 0, 'the full price still books');
      await settled();
      assert.deepEqual(cutOff, [], 'no page was left while it was still loading');
      await done();
    });
  }
} finally {
  await browser.close();
}
assert.equal(broken.length, 0, `${broken.length} with a fault: ${broken.join('; ')}`);
say(`Website saved-quote offer browser check passed (${engine}).`);
