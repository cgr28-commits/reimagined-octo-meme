/**
 * The customer chooses the vehicle, and sees no price until they do (#1454), with the luggage guide (#1454) and without the repeated private-party line
 * (#1448). Runs against the static export in ./out with every service call intercepted: fictional journeys, no live
 * calls, bookings, messages or payments.
 *
 * Usage: node --import tsx scripts/check-vehicle-choice-browser.mjs [outDir]
 *   PLAYWRIGHT_BROWSER=webkit runs it in WebKit (Safari's engine). CHROMIUM_PATH uses an installed Chrome. WIDTHS=360,1440.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from '../shared/owner-pricing-config.ts';
import { skipCookieConsent } from './playwright-cookie-consent.mjs';
import { setQuoteCount } from './playwright-quote-count.mjs';
// Fictional journey between two public places.
const PLACES = {
  city: { placeId: 'test-city', placeName: 'Belfast City Hall', formattedAddress: 'Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK', displayAddress: 'Belfast City Hall, Belfast BT1 5GS, UK', lat: 54.5965, lng: -5.9301, countryCode: 'GB', postalCode: 'BT1 5GS' },
  bfs: { placeId: 'test-bfs', placeName: 'Belfast International Airport', formattedAddress: 'Belfast International Airport, Airport Rd, Aldergrove, Crumlin BT29 4AB, UK', displayAddress: 'Belfast International Airport, Crumlin BT29 4AB, UK', lat: 54.6575, lng: -6.2158, countryCode: 'GB', postalCode: 'BT29 4AB', types: ['airport'] },
  newry: { placeId: 'test-newry', placeName: 'Newry Town Hall', formattedAddress: 'Newry Town Hall, Bank Parade, Newry BT35 6HR, UK', displayAddress: 'Newry Town Hall, Newry BT35 6HR, UK', lat: 54.1756, lng: -6.3402, countryCode: 'GB', postalCode: 'BT35 6HR' },
};
import { standardFareTestDate } from './lib/standard-fare-date.ts';

const pw = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(`${process.env.PLAYWRIGHT_MODULE}/index.mjs`).href : 'playwright');
const engine = process.env.PLAYWRIGHT_BROWSER || 'chromium';
const root = path.resolve(process.argv[2] || 'out');
const base = 'http://localhost:3000';
const shots = path.resolve('test-results/vehicle-choice', engine);
await fs.mkdir(shots, { recursive: true });
const WIDTHS = process.env.WIDTHS ? process.env.WIDTHS.split(',').map(Number) : [320, 360, 375, 390, 430, 820, 1200, 1440];
const FARES = { saloon: 60, estate: 72 };
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.avif': 'image/avif' };
const settings = defaultOwnerPricingSettings();
settings.minibus = { ...settings.minibus, publicEnabled: true, requestQuote: true };
settings.executive = { ...settings.executive, requestQuote: true };
const date = standardFareTestDate();
const returnDate = standardFareTestDate(20);

const browser = await pw[engine].launch(engine === 'chromium' ? { args: ['--no-sandbox'], ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) } : {});
let passed = 0;
const pass = (label) => { passed += 1; console.log('PASS', label); };

/** What the customer can see now: cards, what is chosen, and whether anything acts as if a vehicle were chosen. */
const look = (page) => page.evaluate(() => {
  const shown = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const all = (sel) => [...document.querySelectorAll(sel)].filter(shown);
  const text = (el) => el?.innerText.replace(/\s+/g, ' ').trim() ?? null;
  const buttons = all('button:not(:disabled)').map(text);
  return {
    cards: all('[data-vehicle-category]').map((card) => card.dataset.vehicleCategory),
    chosen: all('[data-vehicle-category][aria-pressed="true"]').map((card) => card.dataset.vehicleCategory),
    guides: all('[data-vehicle-category]').map((card) => /Luggage guide/.test(card.innerText)),
    saloon: text(all('[data-vehicle-category="saloon"]')[0]),
    estate: text(all('[data-vehicle-category="estate"]')[0]),
    executive: text(all('[data-vehicle-category="executive"]')[0]),
    minibus: text(all('[data-vehicle-category="minibus"]')[0]),
    heading: text(all('[data-quote-vehicle-options-heading]')[0]),
    goOn: buttons.filter((label) => /^(continue|book|request quote|save my quote|email my quote)/i.test(label ?? '')),
    choose: all('[data-choose-vehicle-first]').length,
    sticky: text(all('[data-d2-sticky-summary]')[0]),
    panel: text(all('[data-quote-result-card]')[0]),
    note: text(all('[data-vehicle-luggage-note]')[0]),
    lapsed: text(all('[data-vehicle-choice-lapsed]')[0]),
    recommended: all('[data-vehicle-recommended-badge]').map((badge) => badge.closest('[data-vehicle-category]').dataset.vehicleCategory),
    blocked: all('[data-vehicle-category][aria-disabled="true"]').map((card) => card.dataset.vehicleCategory),
    confirm: all('[data-vehicle-card-status="confirm"]').map((line) => line.closest('[data-vehicle-category]').dataset.vehicleCategory),
    clipped: all('[data-vehicle-category] *, [data-vehicle-luggage-note] *, [data-vehicle-confidence] *, [data-d2-sticky] *').filter((el) => el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0 && getComputedStyle(el).overflowX !== 'visible').map((el) => el.outerHTML.slice(0, 90)),
    party: /Your own vehicle|Your party only/i.test(document.body.innerText),
    seven: /7[ -]seater/i.test(all('[data-quote-vehicle-categories]').map(text).join(' ')),
    checkout: shown(document.getElementById('name')),
    // Every amount of money on the quote screen, and on the cards, wherever it is shown.
    money: text(document.getElementById('quote'))?.match(/£\s?\d[\d.,]*/g) ?? [],
    onCards: all('[data-vehicle-category]').flatMap((card) => (text(card).match(/£[\d.,]+|\bfrom\b/gi) ?? []).map((found) => `${card.dataset.vehicleCategory} ${found}`)),
    selects: all('[data-vehicle-desktop-select]').map(text),
    overflow: document.documentElement.scrollWidth > innerWidth,
  };
});

try {
  for (const width of WIDTHS) {
    const mobile = width < 768;
    const context = await browser.newContext({ viewport: { width, height: mobile ? 844 : 950 }, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1, reducedMotion: 'reduce', locale: 'en-GB', timezoneId: 'Europe/London' });
    await skipCookieConsent(context);
    const errors = []; const writes = []; const calculated = []; let sending = false; const requests = []; const sentTo = []; const trip = { metres: 62000, version: settings.version }; const leads = []; const release = []; let hold = false;
    await context.route('**/*', async (route) => {
      const req = route.request(); const u = new URL(req.url());
      const json = (body) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
      if (u.origin === base) {
        const file = path.resolve(root, '.' + u.pathname + (u.pathname.endsWith('/') ? 'index.html' : ''));
        if (!file.startsWith(root + path.sep)) return route.abort();
        try { return await route.fulfill({ body: await fs.readFile(file), contentType: TYPES[path.extname(file)] || 'application/octet-stream' }); } catch { return route.fulfill({ status: 404, body: '' }); }
      }
      if (u.pathname.includes('/route/v1/driving')) return json({ code: 'Ok', routes: [{ distance: trip.metres, duration: 2900, geometry: { coordinates: [[-5.9302, 54.5964], [-6.34, 54.18]], type: 'LineString' } }] });
      if (u.pathname.endsWith('/addresses')) {
        const id = u.searchParams.get('id');
        const place = id === PLACES.bfs.placeId || /international/i.test(u.searchParams.get('q') || '') ? PLACES.bfs : id === PLACES.newry.placeId || /newry/i.test(u.searchParams.get('q') || '') ? PLACES.newry : PLACES.city;
        return json(id ? { ...place, address: place.formattedAddress, provider: 'google' } : { suggestions: [{ id: place.placeId, label: place.formattedAddress, mainText: place.placeName, secondaryText: 'Northern Ireland' }] });
      }
      if (u.pathname === '/saved-quotes/settings') return json({ enabled: true, popupEnabled: false, popupDelaySeconds: 20, validityDays: 7, emailEnabled: true, whatsappEnabled: true });
      if (u.pathname === '/pricing/public' && trip.owner) return json({ config: toPublicOwnerPricingConfig({ ...settings, version: 2, ...trip.owner }) });
      if (u.pathname === '/pricing/public') return json({ config: toPublicOwnerPricingConfig(trip.version > 1 ? { ...settings, version: trip.version, terminalAccess: { ...settings.terminalAccess, alwaysIncluded: true } } : settings) });
      if (u.pathname === '/quote/availability') return json({ blocked: false, available: true, alternativeTimes: [] });
      if (u.pathname === '/quote/smart-journey') return json({ ok: true, offer: null });
      if (u.pathname.endsWith('/quote/calculate')) {
        const j = req.postDataJSON(); calculated.push(j);
        if (hold) await new Promise((go) => release.push(go));
        if (/minibus|executive/i.test(j.vehicleType) && !trip.owner?.instant) return json({ ok: false, reason: 'personal_quote_required', message: 'On request' });
        const fare = (/estate/i.test(j.vehicleType) ? FARES.estate : FARES.saloon) * (j.returnJourney ? 2 : 1);
        return json({ ok: true, amount: fare, amountLabel: `£${fare}`, vehicleType: j.vehicleType, ...(trip.unsigned ? {} : { quoteReceipt: 'v4-optional-terminal-access.STAND.IN' }), returnJourney: Boolean(j.returnJourney), journeyFareGbp: fare, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0, distanceKm: 62, durationMinutes: 48 });
      }
      if (sending && req.method() === 'POST' && /a2a-quotes|bookings|checkout|payment/.test(u.pathname)) { sentTo.push(u.pathname); let body = {}; try { body = req.postDataJSON(); } catch {} requests.push(body); return json({ ok: true, success: true, reference: 'MATNI-AQ-ISOLATED-TEST', bookingReference: 'MATNI-AQ-ISOLATED-TEST', bookingSaved: true, emailSent: true, status: 'AWAITING_QUOTE' }); }
      if (req.method() === 'POST' && /"quoteTransactionId"/.test(req.postData() ?? '')) { leads.push(req.postData()); return json({ ok: true, recorded: true, emailed: true }); }
      if (req.method() === 'POST' && /checkout|bookings|payments|short-notice|saved-quotes/.test(u.pathname)) writes.push(u.pathname);
      return route.abort();
    });
    const page = await context.newPage(); page.setDefaultTimeout(30000);
    page.on('pageerror', (e) => errors.push(e.message));
    const shot = (name, opts = {}) => page.screenshot({ path: path.join(shots, `${width}-${name}.png`), ...opts });
    const settled = async () => { await page.waitForTimeout(700); };
    const ask = async (passengers, suitcases) => {
      if (!(await page.locator('#pickup').isVisible())) await page.locator('[data-d2-edit]:visible,[data-results-journey-edit]:visible').first().click();
      await page.locator('#pickup').waitFor();
      await setQuoteCount(page, 'passengers', passengers);
      await setQuoteCount(page, 'suitcases', suitcases);
      if (!(await page.locator('#date').inputValue())) await page.locator('#date').fill(date);
      if (!(await page.locator('#time').inputValue())) await page.locator('#time').fill('12:00');
      // 5+ suitcases: the form's own, older step asks the customer to confirm space with us first.
      const space = page.locator('[data-homepage-capacity-check] input:visible');
      if (await space.count()) await space.check();
      await page.getByRole('button', { name: /Get My Fixed Price/ }).last().click();
      await page.locator('[data-quote-results="ready"]').waitFor({ state: 'attached' });
      await page.locator('[data-vehicle-category]').filter({ visible: true }).first().waitFor();
      await settled();
    };
    const fillRoute = async (route) => {
      for (const [id, text] of route) {
        const input = page.locator(`#${id}`);
        await input.fill(text);
        await page.locator(`[id="${await input.getAttribute('aria-controls')}"]`).getByRole('button').first().click();
      }
    };
    const choose = async (id) => { await page.locator(`[data-vehicle-category="${id}"]:visible`).click(); await settled(); };
    try {
      await page.goto(`${base}/`);
      await page.locator('#pickup').waitFor(); await page.waitForTimeout(600);
      await fillRoute([['pickup', 'Belfast City Hall'], ['dropoff', 'Newry Town Hall']]);
      await ask(2, 2);

      // 1. Nothing is chosen for the customer, and nothing lets them go on as if it were.
      let now = await look(page);
      assert.deepEqual(now.cards, ['saloon', 'estate', 'executive', 'minibus'], `${width}: all four vehicles`);
      assert.deepEqual(now.chosen, [], `${width}: no vehicle chosen for the customer`);
      assert.equal(now.heading?.toLowerCase(), 'choose your vehicle', `${width}: heading`);
      assert.deepEqual(now.goOn, [], `${width}: no Continue, Book or Save before a choice`);
      assert.equal(now.choose, 1, `${width}: one "Choose a vehicle" button`);
      assert.ok(!/£/.test(`${now.sticky ?? ''}${now.panel ?? ''}`), `${width}: no total before a choice`);
      assert.deepEqual(now.money, [], `${width}: no price anywhere on the quote screen before a choice`);
      assert.match(now.saloon, /Select$/, `${width}: a card that can be chosen says Select`);
      assert.match(`${now.sticky ?? ''} ${now.panel ?? ''}`, /choose (a|your) vehicle/i, `${width}: says what to do to see the price`);
      assert.match(now.saloon, /Luggage guide 2 standard 23kg suitcases \+ 3 small bags/, `${width}: Saloon guide`);
      assert.match(now.estate, /Luggage guide 4 large suitcases \+ 3 small bags/, `${width}: Estate guide`);
      assert.match(now.executive, /Luggage guide 2 large suitcases \+ 3 small bags/, `${width}: Business Class guide`);
      assert.deepEqual(now.guides, [true, true, true, true], `${width}: every card has a luggage guide`);
      assert.equal(now.note, 'Luggage guide Bag sizes vary. Capacity is a guide only. Please contact us before booking if you have oversized or unusual luggage.', `${width}: luggage note`);
      assert.deepEqual([now.recommended, now.blocked, now.confirm, now.clipped], [['saloon'], [], [], []], `${width}: Saloon recommended for 2 and 2, nothing blocked or cut off`);
      assert.match(now.minibus, /8-Seater Minibus \(Minivan\).*Up to 8 passengers/, `${width}: 8-seater`);
      assert.equal(now.party, false, `${width}: private-party line gone`);
      assert.equal(now.seven, false, `${width}: no 7-seater wording`);
      assert.equal(now.overflow, false, `${width}: no sideways scrolling`);
      await page.locator('[data-quote-vehicle-options-heading]').evaluate((el) => { el.scrollIntoView({ block: 'start' }); scrollBy(0, -110); });
      await shot('1-none-chosen');
      await page.locator('[data-choose-vehicle-first]:visible').click(); await settled();
      assert.equal((await look(page)).checkout, false, `${width}: that button never opens the booking details`);
      await page.evaluate(() => document.querySelector('[data-choose-vehicle-first]').closest('form').requestSubmit()); await settled();
      now = await look(page);
      assert.equal(now.checkout, false, `${width}: submitting the form without a choice never opens the booking details`);
      assert.deepEqual(now.chosen, [], `${width}: still nothing chosen`);
      assert.ok(leads.length && leads.every((lead) => /Not chosen yet \(indicative price for Saloon/.test(lead)), `${width}: the owner's report says no vehicle is chosen yet`);
      pass(`${width}px: no default, no way on without a choice`);

      // 2. The chosen vehicle's own fare, everywhere.
      await choose('estate'); now = await look(page);
      assert.deepEqual(now.chosen, ['estate']);
      assert.ok(/Estate Car/.test(leads.at(-1)) && !/Not chosen/.test(leads.at(-1)), `${width}: then the vehicle they chose`);
      assert.match(`${now.sticky ?? ''} ${now.panel ?? ''}`, /£72/, `${width}: Estate total`);
      assert.deepEqual([now.onCards, [...new Set(now.money)]], [['estate £72'], ['£72']], `${width}: only the Estate fare, and only on its own card`);
      assert.ok(now.goOn.some((label) => /^continue/i.test(label)), `${width}: Continue appears`);
      assert.equal(now.choose, 0);
      assert.equal(now.party, false, `${width}: private-party line gone from the chosen card and total`);
      await shot('2-estate-chosen');
      if (width >= 1200) {
        // Ordinary text: the large-text rules must not touch this. Save and Email sit side by side, as before.
        const row = await page.evaluate(() => [...document.querySelectorAll('[data-results-secondary-row] > *')].filter((el) => el.getClientRects().length).map((el) => Math.round(el.getBoundingClientRect().top)));
        const head = await page.evaluate(() => [document.querySelector('header[data-site-header]'), document.querySelector('[data-checkout-progress]')].map((el) => Math.round(el.getBoundingClientRect().height)));
        assert.deepEqual(head, [85, 84], `${width}: the ordinary header stays one row, 84px and its border: ${head}`);
        assert.ok(row.length === 2 && row[0] === row[1], `${width}: the two small buttons stay on one row at ordinary text size: ${row}`);
      }
      await choose('saloon'); now = await look(page);
      assert.deepEqual(now.chosen, ['saloon']);
      assert.match(`${now.sticky ?? ''} ${now.panel ?? ''}`, /£60/, `${width}: Saloon total`);
      assert.deepEqual([now.onCards, [...new Set(now.money)]], [['saloon £60'], ['£60']], `${width}: the Estate fare is gone`);
      // No old total while the newly chosen vehicle's fare is on its way.
      hold = true; await page.locator('[data-d2-edit]:visible,[data-results-journey-edit]:visible').first().click();
      await page.locator('#time').fill('13:00'); await page.getByRole('button', { name: /Get My Fixed Price/ }).last().click();
      await page.locator('[data-vehicle-category="estate"]:visible').click(); await page.waitForTimeout(400);
      assert.deepEqual((await look(page)).money, [], `${width}: no stale fare while a new one is worked out`);
      hold = false; release.splice(0).forEach((go) => go());
      await page.waitForFunction(() => /£72/.test(document.getElementById('quote').innerText));
      await choose('saloon');
      // A changed journey at the very same price: the card's total goes until the server has signed the new journey's fare.
      assert.deepEqual((await look(page)).onCards, ['saloon £60']);
      hold = true; await page.locator('[data-d2-edit]:visible,[data-results-journey-edit]:visible').first().click();
      await page.locator('#time').fill('14:00'); await page.getByRole('button', { name: /Get My Fixed Price/ }).last().click();
      await page.locator('[data-vehicle-category="saloon"]:visible').waitFor(); await page.waitForTimeout(400);
      if (!(await look(page)).chosen.length) await choose('saloon');
      now = await look(page);
      assert.deepEqual([now.chosen, now.onCards, now.money], [['saloon'], [], []], `${width}: the last journey's total is not kept, though the price is the same`);
      hold = false; release.splice(0).forEach((go) => go());
      await page.waitForFunction(() => /£60/.test([...document.querySelectorAll('[data-vehicle-card-total]')].map((el) => el.innerText).join(' '))); await settled();
      assert.match(JSON.stringify(calculated.at(-1)), /14:00/, `${width}: priced again for the new time`);
      pass(`${width}px: choosing and changing shows that vehicle's fare`);

      // 3. Request-only vehicles stay requests.
      await choose('minibus'); now = await look(page);
      assert.deepEqual(now.chosen, ['minibus']);
      assert.ok(now.goOn.some((label) => /^request quote/i.test(label)) && !now.goOn.some((label) => /^(continue|book)/i.test(label)), `${width}: 8-seater is a request: ${now.goOn}`);
      assert.deepEqual(now.money, [], `${width}: no price for it on a journey this long`);
      await shot('3-request-only');
      await choose('saloon');

      // 4. A choice that still fits is kept. One that no longer fits is asked for again, never swapped.
      await ask(3, 1); now = await look(page);
      assert.deepEqual(now.chosen, ['saloon'], `${width}: a choice that still fits is kept`);
      await ask(3, 3); now = await look(page);
      assert.deepEqual(now.chosen, [], `${width}: a Saloon that no longer fits is not swapped for another car`);
      assert.match(now.lapsed ?? '', /choose again/i, `${width}: asked to choose again`);
      assert.deepEqual(now.cards, ['saloon', 'estate', 'executive', 'minibus'], `${width}: all four still shown for 3 suitcases`);
      assert.deepEqual([now.recommended, now.confirm, now.blocked], [['estate'], ['saloon', 'executive'], []], `${width}: Estate recommended, the others to confirm`);
      assert.ok(!now.goOn.some((label) => /^(continue|book)/i.test(label)), `${width}: no Continue until chosen again`);
      await page.locator('[data-quote-vehicle-options-heading]').evaluate((el) => { el.scrollIntoView({ block: 'start' }); scrollBy(0, -110); });
      await shot('4-choose-again');
      // Over the guide: the customer may still choose it, as a request. No price, booking or payment.
      const asked = calculated.length;
      await choose('saloon'); now = await look(page);
      assert.deepEqual([now.chosen, now.lapsed, now.money], [['saloon'], null, []], `${width}: Saloon over its guide is chosen, with no price`);
      assert.ok(now.goOn.every((label) => !/^(continue|book|save|email)/i.test(label)), `${width}: no booking or saving: ${now.goOn}`);
      assert.match(`${now.sticky ?? ''} ${now.panel ?? ''}`, /On request|TBC/, `${width}: no fare claimed`);
      assert.ok(calculated.slice(asked).every((j) => !(/saloon|executive/i.test(j.vehicleType) && j.suitcases > 2)), `${width}: never asks for an instant price for it`);
      await page.locator('[data-vehicle-category="saloon"]:visible').evaluate((el) => { el.scrollIntoView({ block: 'start' }); scrollBy(0, -110); });
      await shot('5-over-guide');
      await page.getByRole('button', { name: 'Confirm luggage space' }).filter({ visible: true }).first().click();
      await page.locator('#name').waitFor({ state: 'visible' }); await settled();
      const ask2 = await page.locator('#quote').innerText();
      assert.ok(!/£\s?\d/.test(ask2) && !/pay (now|£)|card payment/i.test(ask2), `${width}: the request form has no price or payment`);
      await shot('6-over-guide-request', { fullPage: true });
      // Sent as a request that names the vehicle and the suitcases, with no price. Fictional customer, nothing leaves the test.
      if (width === 390 || width === 1440) {
        await page.locator('#name').fill('Alex Example'); await page.locator('#mobile').fill('07700900123'); await page.locator('#email').fill('alex@example.com');
        await page.locator('input[type="checkbox"]').filter({ visible: true }).first().check({ force: true });
        sending = true;
        await page.getByRole('button', { name: /submit quote request/i }).filter({ visible: true }).first().click();
        await page.waitForFunction(() => /request/i.test(document.getElementById('bookingRequestResult')?.innerText ?? ''), null, { timeout: 15000 });
        await settled();
        const received = page.locator('#bookingRequestResult');
        assert.match(await received.innerText(), /received[\s\S]*thank you[\s\S]*reference: MATNI-AQ-ISOLATED-TEST/i, `${width}: the customer can read that the request was received`);
        if (!mobile) assert.equal(await received.locator('h2').evaluate((el) => getComputedStyle(el).color), 'rgb(255, 255, 255)', `${width}: and its heading shows on navy`);
        const request = requests.find((r) => r.booking?.vehicle);
        assert.match(request.booking.vehicle, /Saloon/, `${width}: the request names the chosen vehicle`);
        assert.deepEqual([request.booking.suitcases, request.booking.passengers, request.booking.estimatedPrice ?? null], [3, 3, null], `${width}: with the party and no price`);
        assert.ok(requests.some((r) => /more suitcases than the Saloon.*confirm the space/.test(JSON.stringify(r))), `${width}: the owner's email says what to confirm`);
        assert.ok(!sentTo.some((pathname) => /checkout|payment/.test(pathname)), `${width}: no payment started: ${sentTo}`);
        pass(`${width}px: over the guide goes as a request, never a booking`);
        await shot('6b-request-sent');
        sending = false; await page.goto(`${base}/`); await page.locator('#pickup').waitFor(); await page.waitForTimeout(600);
        await fillRoute([['pickup', 'Belfast City Hall'], ['dropoff', 'Newry Town Hall']]); await ask(3, 3);
      } else await page.locator('[data-back-to-quote]:visible').first().click();
      await page.locator('[data-vehicle-category="estate"]:visible').waitFor();
      await choose('estate'); now = await look(page);
      assert.deepEqual([now.chosen, now.lapsed], [['estate'], null]);
      assert.match(`${now.sticky ?? ''} ${now.panel ?? ''}`, /£72/, `${width}: a vehicle that fits goes back to its own price`);
      await ask(8, 2); now = await look(page);
      assert.deepEqual([now.cards, now.chosen, now.blocked, now.recommended], [['saloon', 'estate', 'executive', 'minibus'], [], ['saloon', 'estate', 'executive'], ['minibus']], `${width}: 8 passengers: only the 8-seater can be chosen, and it is still the customer's choice`);
      await page.locator('[data-vehicle-category="saloon"]:visible').click({ force: true }); await settled();
      assert.deepEqual((await look(page)).chosen, [], `${width}: too few seats can never be chosen`);
      await page.locator('[data-quote-vehicle-options-heading]').evaluate((el) => { el.scrollIntoView({ block: 'start' }); scrollBy(0, -110); });
      await shot('7-eight-passengers');
      await ask(2, 2); now = await look(page);
      assert.deepEqual(now.chosen, []);
      assert.deepEqual(now.money, [], `${width}: no price again until they choose`);
      pass(`${width}px: kept when it fits, asked again when it does not`);

      // 5. The booking carries exactly the chosen vehicle.
      await choose('estate');
      await page.getByRole('button', { name: /^Continue to booking/i }).filter({ visible: true }).first().click();
      await page.locator('#name').waitFor({ state: 'visible' }); await settled();
      assert.match(await page.locator('body').innerText(), /Estate \(Station Wagon\)/, `${width}: booking vehicle`);
      assert.match(await page.locator('body').innerText(), /£72/, `${width}: booking fare`);
      pass(`${width}px: booking keeps the chosen vehicle and fare`);

      // 6. A short airport journey with the owner's settings loaded: the request-only vehicles' starting prices, prominent
      // once chosen and never on a card or before a choice. Then the same screens with 150% text.
      trip.metres = 24000; trip.version = 2;
      await page.goto(`${base}/`); await page.locator('#pickup').waitFor(); await page.waitForTimeout(600);
      await fillRoute([['pickup', 'Belfast City Hall'], ['dropoff', 'Belfast International Airport']]);
      await ask(2, 2); now = await look(page);
      assert.deepEqual(now.money, [], `${width}: no starting price before a choice`);
      for (const [id, gbp] of [['executive', settings.executive.minimumFareGbp], ['minibus', 70]]) {
        await choose(id); now = await look(page);
        assert.match(`${now.sticky ?? ''} ${now.panel ?? ''}`, new RegExp(`From £${gbp}\\b`), `${width}: ${id} From £${gbp}: ${now.sticky} ${now.panel}`);
        assert.match(await page.locator('#quote').innerText(), /Subject to availability/, `${width}: subject to availability`);
        assert.deepEqual([now.onCards, now.clipped], [[], []], `${width}: nothing on the cards or cut off`);
        if (width < 1200) {
          const label = await page.evaluate(() => { const el = document.querySelector('[data-d2-sticky-label]'); const r = document.createRange(); r.selectNodeContents(el); return { text: el.innerText.trim(), px: parseFloat(getComputedStyle(el).fontSize), spare: Math.round((el.getBoundingClientRect().right - r.getBoundingClientRect().right) * 10) / 10 }; });
          console.log(`  ${width}px bar label: ${JSON.stringify(label)}`);
          assert.ok(label.px >= 12.4 && label.text === (id === 'minibus' ? '8-Seater · one way' : 'Business Class · one way'), `${width}: the bar's label keeps its ordinary size: ${JSON.stringify(label)}`);
        }
        await shot(`8-from-${id}`);
      }
      await choose('saloon'); now = await look(page);
      assert.deepEqual(now.onCards, ['saloon £65'], `${width}: the card has the full total, with the £5 airport charge in it`);
      assert.match(`${now.sticky ?? ''} ${now.panel ?? ''}`, /£65\b/, `${width}: the same total as the summary`);
      assert.deepEqual([...new Set(now.money)].filter((m) => m === '£70' || m === `£${settings.executive.minimumFareGbp}`), [], `${width}: no starting price left behind`);
      const bottom = page.locator('[data-vehicle-luggage-note]:visible');
      await bottom.evaluate((el) => { el.scrollIntoView({ block: 'start' }); scrollBy(0, -130); });
      await shot('9-guide-and-confidence');
      for (const size of ['150%', '200%']) {
      await page.evaluate((to) => { document.documentElement.style.fontSize = to; }, size); await settled(); now = await look(page);
      assert.equal(now.overflow, false, `${width}: no sideways scrolling with ${size} text`);
      // Measured as drawn: a card hides what runs past its edge, so scrollWidth alone would miss it.
      const cut = await page.evaluate(() => [...document.querySelectorAll('[data-vehicle-category]')].filter((card) => card.getClientRects().length).flatMap((card) => {
        const edge = card.getBoundingClientRect().right;
        const range = document.createRange();
        return [...card.querySelectorAll('span, small')].filter((el) => !el.children.length && el.textContent.trim() && getComputedStyle(el).visibility === 'visible').filter((el) => { range.selectNodeContents(el); return range.getBoundingClientRect().right > edge; }).map((el) => `${card.dataset.vehicleCategory}: ${el.textContent}`);
      }));
      // No word split in two: a word drawn on more than one line has more than one box.
      const split = await page.evaluate(() => [...document.querySelectorAll('[data-vehicle-option-copy]')].filter((el) => el.getClientRects().length).flatMap((copy) => {
        const found = []; const walk = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT); const range = document.createRange();
        while (walk.nextNode()) { const node = walk.currentNode; if (!node.parentElement.getClientRects().length) continue;
          for (const word of node.data.matchAll(/[A-Za-z]{4,}/g)) { range.setStart(node, word.index); range.setEnd(node, word.index + word[0].length); if (new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1) found.push(word[0]); } }
        return found; }));
      assert.deepEqual(split, [], `${width}: no word split across lines with ${size} text`);
      // The request button's words are drawn by the stylesheet, so they can only be measured by their box.
      const spill = await page.evaluate(() => [...document.querySelectorAll('[data-vehicle-desktop-request-action]')].filter((el) => el.getClientRects().length && (el.scrollWidth > el.clientWidth + 1 || parseFloat(getComputedStyle(el, '::before').width) > el.getBoundingClientRect().width)).length);
      if (width < 1200) assert.equal(spill, 0, `${width}: request buttons hold their words with ${size} text`);
      if (width >= 1200) {
        const desk = await page.evaluate(() => {
          const box = (sel) => [...document.querySelectorAll(sel)].find((el) => el.getClientRects().length)?.getBoundingClientRect();
          const logo = box('.quote-header-logo-wide'), steps = box('[data-checkout-progress]'), panel = box('[data-quote-result-card]'), list = box('[data-quote-vehicle-categories]');
          const out = [...document.querySelectorAll('[data-quote-result-card] button, [data-quote-result-card] a')].filter((el) => el.getClientRects().length && (el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > panel.right || el.getBoundingClientRect().left < panel.left)).map((el) => el.innerText);
          const sure = box('[data-vehicle-confidence]');
          const bar = document.querySelector('header[data-site-header]').getBoundingClientRect(), shell = box('header[data-site-header] .desktop-shell');
          return { bar: [bar.top, bar.bottom, shell?.bottom, steps.top, steps.bottom, getComputedStyle(document.documentElement).fontSize], sure: Math.round(sure.right) <= Math.round(list.right) + 1, clear: (logo.right <= steps.left || logo.bottom <= [...document.querySelectorAll('[data-checkout-progress] li')].map((li) => li.getBoundingClientRect().top).sort((a, b) => a - b)[0] + 1) && steps.left >= 0 && steps.right <= innerWidth,
            steps: Math.round(parseFloat(getComputedStyle(document.querySelector('[data-checkout-progress]')).fontSize) * 10) / 10,
            covered: document.querySelector('header[data-site-header]').getBoundingClientRect().bottom + 1 < steps.bottom, list: Math.round(list.width), panelClear: list.right <= panel.left, out };
        });
        assert.ok(desk.steps >= 14 * parseInt(size, 10) / 100 - 0.5, `${width}: the step labels grow with the customer's text: ${desk.steps}px at ${size}`);
        assert.ok(!desk.covered && desk.clear && desk.sure && desk.panelClear && desk.list >= 380 && !desk.out.length, `${width}: desktop header, list and panel keep apart with ${size} text: ${JSON.stringify(desk)}`);
      }
      const covered = await page.evaluate(() => [...document.querySelectorAll('[data-vehicle-option-layout]')].filter((el) => el.getClientRects().length).filter((el) => {
        const parts = [...el.children].filter((part) => part.getClientRects().length && !part.matches('[data-vehicle-selection-indicator]')).map((part) => part.getBoundingClientRect());
        return parts.some((a, i) => parts.some((b, j) => j > i && Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 2));
      }).length);
      assert.equal(covered, 0, `${width}: no picture, text or button over another on a card with ${size} text`);
      assert.deepEqual(cut, [], `${width}: no card text cut off with ${size} text`);
      if (width < 1200) {
        const bar = await page.evaluate(() => {
          const right = (sel) => { const el = document.querySelector(`[data-d2-sticky] ${sel}`); const r = document.createRange(); r.selectNodeContents(el); return { text: r.getBoundingClientRect().right, cut: el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== 'visible' }; };
          const button = document.querySelector('#quote-book-now-button').getBoundingClientRect();
          const under = button.top >= document.querySelector('[data-d2-sticky-summary]').getBoundingClientRect().bottom - 1;
          return { button: under ? innerWidth : button.left, share: document.querySelector('[data-d2-sticky]').getBoundingClientRect().height / innerHeight, label: right('[data-d2-sticky-label]'), details: right('[data-d2-price-details]') };
        });
        assert.ok(bar.label.text <= bar.button && bar.details.text <= bar.button && !bar.label.cut && !bar.details.cut && bar.share < 0.4, `${width}: the bar's name and Price details are clear of Continue: ${JSON.stringify(bar)}`);
      }
      await bottom.evaluate((el) => { el.scrollIntoView({ block: 'start' }); scrollBy(0, -180); }); await shot(`10-text-${parseInt(size, 10)}-guide`);
      await page.locator('[data-vehicle-category="estate"]:visible').evaluate((el) => { el.scrollIntoView({ block: 'start' }); scrollBy(0, -180); }); await shot(`10-text-${parseInt(size, 10)}-cards`);
      // The longest names in the phone bar, whole, at the customer's larger text too. The narrow phones only: wider bars have more room, and this keeps the run inside its time limit.
      if (width <= 390) {
        for (const id of ['executive', 'minibus']) {
          await choose(id);
          const label = await page.evaluate(() => { const el = document.querySelector('[data-d2-sticky-label]'), b = document.querySelector('#quote-book-now-button').getBoundingClientRect(); const r = document.createRange(); r.selectNodeContents(el); const w = r.getBoundingClientRect(); return { text: el.innerText.trim(), px: parseFloat(getComputedStyle(el).fontSize), name: (() => { const card = [...document.querySelectorAll('[data-vehicle-category][aria-pressed="true"]')].find((c) => c.getClientRects().length), n = card.querySelector('[data-vehicle-name]'), q = document.createRange(); q.selectNodeContents(n); return [Math.round(card.getBoundingClientRect().right - q.getBoundingClientRect().right), getComputedStyle(n).fontSize, Math.round(card.getBoundingClientRect().width)]; })(), lines: Math.round(w.height / parseFloat(getComputedStyle(el).lineHeight)), priceLines: (() => { const p = document.querySelector('[data-d2-sticky-price] strong'), q = document.createRange(); q.selectNodeContents(p); return new Set([...q.getClientRects()].map((x) => Math.round(x.top))).size; })(), cut: (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== 'visible') || w.right > innerWidth || (b.left < w.right && b.top < w.bottom && b.bottom > w.top) }; });
          console.log(`  ${width}px bar label at ${size}: ${JSON.stringify(label)}`);
          assert.ok(!label.cut && label.name[0] >= 2 && label.lines <= 2 && label.priceLines === 1 && label.px >= 12.4 * parseInt(size, 10) / 100 - 0.2, `${width}: the bar's label is whole at ${size}: ${JSON.stringify(label)}`);
          await shot(`10-text-${parseInt(size, 10)}-bar-${id}`);
        }
        await choose('saloon');
      }
      }
      pass(`${width}px: starting prices, luggage guide and 150% and 200% text`);
      await page.evaluate(() => { document.documentElement.style.fontSize = ''; });

      // 7. Five or more suitcases, a return, and vehicles the owner has switched off or sells at an instant price.
      const restart = async (owner) => {
        trip.metres = 62000; trip.owner = owner;
        await page.goto(`${base}/`); await page.locator('#pickup').waitFor(); await page.waitForTimeout(600);
        await fillRoute([['pickup', 'Belfast City Hall'], ['dropoff', 'Newry Town Hall']]);
      };
      const ALL = ['saloon', 'estate', 'executive', 'minibus'];
      await restart({});
      await page.getByRole('button', { name: /^Return/ }).filter({ visible: true }).first().click();
      await page.locator('#returnDate').fill(returnDate); await page.locator('#returnTime').fill('12:00');
      await ask(2, 2); await choose('saloon'); now = await look(page);
      assert.match(`${now.sticky ?? ''} ${now.panel ?? ''}`, /£1[12]\d/, `${width}: return total: ${now.sticky} ${now.panel}`);
      const total = /£[\d.]+/.exec(`${now.sticky ?? ''} ${now.panel ?? ''}`)[0];
      assert.deepEqual(now.onCards, [`saloon ${total}`], `${width}: return: the card and the summary agree`);
      await ask(2, 4); now = await look(page);
      assert.deepEqual([now.cards, now.chosen, now.money, now.recommended], [ALL, [], [], ['estate']], `${width}: return: more suitcases asks again and drops the old total`);
      await choose('saloon'); now = await look(page);
      assert.deepEqual([now.chosen, now.money], [['saloon'], []], `${width}: return over the guide: a request with no price`);
      await ask(5, 4); now = await look(page);
      assert.deepEqual([now.chosen, now.blocked, now.recommended], [[], ['saloon', 'estate', 'executive'], ['minibus']], `${width}: return: one passenger too many can't keep the Saloon`);
      await ask(2, 2); await choose('estate'); now = await look(page);
      assert.match(`${now.sticky ?? ''} ${now.panel ?? ''}`, /£1[34]\d/, `${width}: return: back to a fitting party, its own fare again`);
      pass(`${width}px: return journeys keep, drop and price the choice correctly`);

      await restart({}); await ask(2, 5); now = await look(page);
      assert.deepEqual([now.cards, now.confirm, now.blocked, now.recommended], [ALL, ['saloon', 'estate', 'executive'], [], ['minibus']], `${width}: 5+ suitcases`);
      assert.match(now.minibus, /We.ll confirm space for your bags/, `${width}: the 8-seater's space is always confirmed, never promised`);
      await choose('estate'); now = await look(page);
      assert.deepEqual([now.chosen, now.money], [['estate'], []], `${width}: an Estate for 5+ is a request`);
      await page.locator('[data-vehicle-category="estate"]:visible').evaluate((el) => { el.scrollIntoView({ block: 'start' }); scrollBy(0, -110); });
      await shot('11-five-suitcases');

      // Sold at an instant price in the dashboard: the price is back, but never over the guide.
      await restart({ instant: true, executive: { ...settings.executive, requestQuote: false, shortJourneyQuoteEnabled: false, instantFromMiles: 0 }, minibus: { ...settings.minibus, requestQuote: false } });
      await ask(2, 2); await choose('executive'); now = await look(page);
      assert.match(`${now.sticky ?? ''} ${now.panel ?? ''}`, /£\d/, `${width}: instant Business Class has its fare`);
      assert.deepEqual(now.onCards, [], `${width}: in the summary only; cards show it for Saloon and Estate`);
      await ask(2, 3); await choose('executive'); now = await look(page);
      assert.deepEqual([now.chosen, now.money], [['executive'], []], `${width}: instant Business Class over its guide is a request, with no fare and no starting price`);

      // A fare the server didn't sign stays in the summary, as today, but never goes on the card.
      trip.unsigned = true; await restart({}); await ask(2, 2); await choose('estate'); now = await look(page);
      assert.deepEqual([now.chosen, now.onCards], [['estate'], []], `${width}: no card price without a signed fare`);
      trip.unsigned = false;

      // Switched off: shown, labelled, and never chosen or recommended, even for the party that needs it.
      await restart({ executive: { ...settings.executive, publicEnabled: false }, minibus: { ...settings.minibus, publicEnabled: false } });
      await ask(2, 2); now = await look(page);
      assert.deepEqual([now.cards, now.blocked, now.recommended], [ALL, ['executive', 'minibus'], ['saloon']], `${width}: switched off vehicles are shown but blocked`);
      for (const text of [now.executive, now.minibus]) assert.match(text, /Not available to book online/, `${width}: and say so`);
      for (const text of [now.executive, now.minibus]) assert.doesNotMatch(text, /Select$|Request (a quote|availability)|Subject to availability/, `${width}: and offer nothing to press: ${text}`);
      await page.locator('[data-vehicle-category="minibus"]:visible').click({ force: true }); await settled();
      assert.deepEqual((await look(page)).chosen, [], `${width}: pressing one does nothing`);
      await page.locator('[data-vehicle-category="executive"]:visible').evaluate((el) => { el.scrollIntoView({ block: 'start' }); scrollBy(0, -110); });
      await shot('12-switched-off');
      trip.owner = null;
      pass(`${width}px: 5+ suitcases, instant and switched-off vehicles`);
      assert.deepEqual(errors, [], `${width}: page errors`);
      assert.deepEqual(writes, [], `${width}: no bookings, messages or payments`);
    } catch (error) { await shot('failure', { fullPage: true }); throw error; } finally { await context.close(); }
  }
  // One sheet of the tightest screens, for review: the phone bar's longest names and the desktop header at larger text.
  const sheet = await browser.newPage({ viewport: { width: 1480, height: 900 } });
  const files = WIDTHS.flatMap((width) => width <= 390 ? ['8-from-executive', '8-from-minibus', ...[150, 200].flatMap((size) => ['executive', 'minibus'].map((id) => `10-text-${size}-bar-${id}`))].map((name) => [`${width}-${name}`, 220]) : width === 1440 ? [150, 200].map((size) => [`${width}-10-text-${size}-cards`, 720]) : []);
  const pictures = await Promise.all(files.map(async ([name, wide]) => `<figure style="margin:0 10px 14px 0;width:${wide}px;display:inline-block;vertical-align:top"><figcaption>${name}</figcaption><img style="width:100%;border:1px solid #999" src="data:image/png;base64,${(await fs.readFile(path.join(shots, `${name}.png`))).toString('base64')}"></figure>`));
  await sheet.setContent(`<body style="font:13px sans-serif;margin:12px"><p>${engine}: fictional test journeys</p>${pictures.join('')}`, { waitUntil: 'load' });
  await sheet.screenshot({ path: path.join(shots, 'contact-sheet.png'), fullPage: true });
} finally { await browser.close(); }
console.log(`All ${passed} vehicle choice checks passed (${engine}).`);
