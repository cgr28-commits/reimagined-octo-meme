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
  newry: { placeId: 'test-newry', placeName: 'Newry Town Hall', formattedAddress: 'Newry Town Hall, Bank Parade, Newry BT35 6HR, UK', displayAddress: 'Newry Town Hall, Newry BT35 6HR, UK', lat: 54.1756, lng: -6.3402, countryCode: 'GB', postalCode: 'BT35 6HR' },
};
import { standardFareTestDate } from './lib/standard-fare-date.ts';

const pw = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(`${process.env.PLAYWRIGHT_MODULE}/index.mjs`).href : 'playwright');
const engine = process.env.PLAYWRIGHT_BROWSER || 'chromium';
const root = path.resolve(process.argv[2] || 'out');
const base = 'http://localhost:3000';
const shots = path.resolve('test-results/vehicle-choice', engine);
await fs.mkdir(shots, { recursive: true });
const WIDTHS = process.env.WIDTHS ? process.env.WIDTHS.split(',').map(Number) : [320, 360, 375, 390, 430, 820, 1440];
const FARES = { saloon: 60, estate: 72 };
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.avif': 'image/avif' };
const settings = defaultOwnerPricingSettings();
settings.minibus = { ...settings.minibus, publicEnabled: true, requestQuote: true };
settings.executive = { ...settings.executive, requestQuote: true };
const date = standardFareTestDate();

const browser = await pw[engine].launch(engine === 'chromium' ? { args: ['--no-sandbox'], ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) } : {});
let passed = 0;
const pass = (label) => { passed += 1; console.log('PASS', label); };

/** What the customer can see now: cards, what is chosen, and whether anything acts as if a vehicle were chosen. */
const look = (page) => page.evaluate(() => {
  const shown = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const all = (sel) => [...document.querySelectorAll(sel)].filter(shown);
  const text = (el) => el?.innerText.replace(/\s+/g, ' ').trim() ?? null;
  const buttons = all('button').map(text);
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
    party: /Your own vehicle|Your party only/i.test(document.body.innerText),
    seven: /7[ -]seater/i.test(all('[data-quote-vehicle-categories]').map(text).join(' ')),
    checkout: shown(document.getElementById('name')),
    // Every amount of money on the quote screen, and on the cards, wherever it is shown.
    money: text(document.getElementById('quote'))?.match(/£\s?\d[\d.,]*/g) ?? [],
    onCards: all('[data-vehicle-category]').map(text).join(' ').match(/£|\bfrom\b/gi) ?? [],
    selects: all('[data-vehicle-desktop-select]').map(text),
    overflow: document.documentElement.scrollWidth > innerWidth,
  };
});

try {
  for (const width of WIDTHS) {
    const mobile = width < 768;
    const context = await browser.newContext({ viewport: { width, height: mobile ? 844 : 950 }, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1, reducedMotion: 'reduce', locale: 'en-GB', timezoneId: 'Europe/London' });
    await skipCookieConsent(context);
    const errors = []; const writes = []; const leads = []; const release = []; let hold = false;
    await context.route('**/*', async (route) => {
      const req = route.request(); const u = new URL(req.url());
      const json = (body) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
      if (u.origin === base) {
        const file = path.resolve(root, '.' + u.pathname + (u.pathname.endsWith('/') ? 'index.html' : ''));
        if (!file.startsWith(root + path.sep)) return route.abort();
        try { return await route.fulfill({ body: await fs.readFile(file), contentType: TYPES[path.extname(file)] || 'application/octet-stream' }); } catch { return route.fulfill({ status: 404, body: '' }); }
      }
      if (u.pathname.includes('/route/v1/driving')) return json({ code: 'Ok', routes: [{ distance: 62000, duration: 2900, geometry: { coordinates: [[-5.9302, 54.5964], [-6.34, 54.18]], type: 'LineString' } }] });
      if (u.pathname.endsWith('/addresses')) {
        const id = u.searchParams.get('id');
        const place = id === PLACES.newry.placeId || /newry/i.test(u.searchParams.get('q') || '') ? PLACES.newry : PLACES.city;
        return json(id ? { ...place, address: place.formattedAddress, provider: 'google' } : { suggestions: [{ id: place.placeId, label: place.formattedAddress, mainText: place.placeName, secondaryText: 'Northern Ireland' }] });
      }
      if (u.pathname === '/saved-quotes/settings') return json({ enabled: true, popupEnabled: false, popupDelaySeconds: 20, validityDays: 7, emailEnabled: true, whatsappEnabled: true });
      if (u.pathname === '/pricing/public') return json({ config: toPublicOwnerPricingConfig(settings) });
      if (u.pathname === '/quote/availability') return json({ blocked: false, available: true, alternativeTimes: [] });
      if (u.pathname === '/quote/smart-journey') return json({ ok: true, offer: null });
      if (u.pathname.endsWith('/quote/calculate')) {
        const j = req.postDataJSON();
        if (hold) await new Promise((go) => release.push(go));
        if (/minibus|executive/i.test(j.vehicleType)) return json({ ok: false, reason: 'personal_quote_required', message: 'On request' });
        const fare = (/estate/i.test(j.vehicleType) ? FARES.estate : FARES.saloon) * (j.returnJourney ? 2 : 1);
        return json({ ok: true, amount: fare, amountLabel: `£${fare}`, vehicleType: j.vehicleType, returnJourney: Boolean(j.returnJourney), journeyFareGbp: fare, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0, distanceKm: 62, durationMinutes: 48 });
      }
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
      await page.getByRole('button', { name: /Get My Fixed Price/ }).last().click();
      await page.locator('[data-quote-results="ready"]').waitFor({ state: 'attached' });
      await page.locator('[data-vehicle-category]').filter({ visible: true }).first().waitFor();
      await settled();
    };
    const choose = async (id) => { await page.locator(`[data-vehicle-category="${id}"]:visible`).click(); await settled(); };
    try {
      await page.goto(`${base}/`);
      await page.locator('#pickup').waitFor(); await page.waitForTimeout(600);
      for (const [id, text] of [['pickup', 'Belfast City Hall'], ['dropoff', 'Newry Town Hall']]) {
        const input = page.locator(`#${id}`);
        await input.fill(text);
        await page.locator(`[id="${await input.getAttribute('aria-controls')}"]`).getByRole('button').first().click();
      }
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
      assert.match(now.note, /guide, not a guarantee/, `${width}: luggage note`);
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
      assert.deepEqual([now.onCards, [...new Set(now.money)]], [[], ['£72']], `${width}: only the Estate fare, and not on a card`);
      assert.ok(now.goOn.some((label) => /^continue/i.test(label)), `${width}: Continue appears`);
      assert.equal(now.choose, 0);
      assert.equal(now.party, false, `${width}: private-party line gone from the chosen card and total`);
      await shot('2-estate-chosen');
      await choose('saloon'); now = await look(page);
      assert.deepEqual(now.chosen, ['saloon']);
      assert.match(`${now.sticky ?? ''} ${now.panel ?? ''}`, /£60/, `${width}: Saloon total`);
      assert.deepEqual([now.onCards, [...new Set(now.money)]], [[], ['£60']], `${width}: the Estate fare is gone`);
      // No old total while the newly chosen vehicle's fare is on its way.
      hold = true; await page.locator('[data-d2-edit]:visible,[data-results-journey-edit]:visible').first().click();
      await page.locator('#time').fill('13:00'); await page.getByRole('button', { name: /Get My Fixed Price/ }).last().click();
      await page.locator('[data-vehicle-category="estate"]:visible').click(); await page.waitForTimeout(400);
      assert.deepEqual((await look(page)).money, [], `${width}: no stale fare while a new one is worked out`);
      hold = false; release.splice(0).forEach((go) => go());
      await page.waitForFunction(() => /£72/.test(document.getElementById('quote').innerText));
      await choose('saloon');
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
      assert.ok(!now.cards.includes('saloon'), `${width}: Saloon not offered for 3 large suitcases`);
      assert.ok(!now.goOn.some((label) => /^(continue|book)/i.test(label)), `${width}: no Continue until chosen again`);
      await page.locator('[data-quote-vehicle-options-heading]').evaluate((el) => { el.scrollIntoView({ block: 'start' }); scrollBy(0, -110); });
      await shot('4-choose-again');
      await choose('estate'); now = await look(page);
      assert.deepEqual([now.chosen, now.lapsed], [['estate'], null]);
      await ask(8, 2); now = await look(page);
      assert.deepEqual([now.cards, now.chosen], [['minibus'], []], `${width}: even the only vehicle is the customer's choice`);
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
      assert.deepEqual(errors, [], `${width}: page errors`);
      assert.deepEqual(writes, [], `${width}: no bookings, messages or payments`);
    } catch (error) { await shot('failure', { fullPage: true }); throw error; } finally { await context.close(); }
  }
} finally { await browser.close(); }
console.log(`All ${passed} vehicle choice checks passed (${engine}).`);
