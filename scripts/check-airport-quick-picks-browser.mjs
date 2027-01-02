/**
 * Airport quick-pick buttons on every airport quote tool (owner, 22 Dec 2026).
 *
 * The homepage's four one-tap airport buttons (Belfast Intl, Belfast City, Dublin, Derry) also show in
 * the instant quote tool of every airport page: the airport pages and hubs, the town "airport taxis"
 * pages, the town-to-airport route pages, Business Class Dublin Airport and the 7-seater airport pages.
 * This check drives the real pages in a browser, on desktop, tablet and phones (390px and 375px), and
 * proves that:
 *   - the buttons are there, look and sit like the homepage's, and nothing overflows the screen;
 *   - each page keeps its own card title and its pre-filled airport (marked as the chosen button);
 *   - a tapped airport replaces the airport already in the journey, in the box it is in (drop-off on a
 *     "to the airport" journey, pickup on a "from the airport" one, ?from=airport and the swap button
 *     included), and the other address, the party size, the dates, times and return journey stay;
 *   - the price request is made for the airport the customer chose, and "Flight arrival time" still
 *     shows only when the pickup is an airport;
 *   - the Derry button keeps to the greater Belfast service area, like the homepage's;
 *   - the homepage behaves exactly as before, and event, station, port and city-to-city quote tools
 *     have no airport buttons.
 *
 * Run against a locally served static export (GITHUB_PAGES=true npm run build, then serve out/):
 *   TEST_BASE_URL=http://127.0.0.1:3000 node --import tsx scripts/check-airport-quick-picks-browser.mjs
 * Options (environment):
 *   PLAYWRIGHT_BROWSER=chromium|webkit   engine (default chromium)
 *   AIRPORT_QUICK_PICKS_ALL_PAGES=1      also open EVERY exported quote page (TEST_OUT_DIR, default out/)
 *   AIRPORT_QUICK_PICKS_WIDTHS=390,375   only these widths (default 1280,820,390,375)
 *
 * Every request that is not for the local server is answered here or refused, so nothing live is
 * contacted and no booking, payment or message can be made. The address is a made-up one.
 */
import { chooseVehicle } from './playwright-choose-vehicle.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium, webkit } from 'playwright';
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from '../shared/owner-pricing-config';
import { fictionalCustomer } from './fixtures/fictional-customers';
import { standardFareTestDate } from './lib/standard-fare-date';
import { skipCookieConsent } from './playwright-cookie-consent.mjs';
import { gotoWhenQuiet } from './playwright-open-when-quiet.mjs';
import { setQuoteCount } from './playwright-quote-count.mjs';

const base = (process.env.TEST_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const engine = process.env.PLAYWRIGHT_BROWSER || 'chromium';
const sweepAllPages = process.env.AIRPORT_QUICK_PICKS_ALL_PAGES === '1';
const outDir = process.env.TEST_OUT_DIR || 'out';
const output = `test-results/airport-quick-picks/${engine}`;
await fs.mkdir(output, { recursive: true });

const ALL_VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'tablet', width: 820, height: 1180 },
  { name: 'phone', width: 390, height: 844 },
  { name: 'phone', width: 375, height: 667 },
];
const onlyWidths = (process.env.AIRPORT_QUICK_PICKS_WIDTHS || '').split(',').map(Number).filter(Boolean);
const VIEWPORTS = onlyWidths.length ? ALL_VIEWPORTS.filter((v) => onlyWidths.includes(v.width)) : ALL_VIEWPORTS;

const AIRPORTS = {
  BFS: { label: 'Belfast Intl', field: /^Belfast International Airport/ },
  BHD: { label: 'Belfast City', field: /^George Best Belfast City Airport/ },
  DUB: { label: 'Dublin', field: /^Dublin Airport/ },
  LDY: { label: 'Derry', field: /^City of Derry Airport/ },
};
const BUTTON_ORDER = ['BFS', 'BHD', 'DUB', 'LDY'];

/** One page of each kind that now has the buttons. `field`/`airport`: what the page pre-fills. */
const AIRPORT_PAGES = [
  { path: '/airports/belfast-international/', kind: 'airport page', field: 'dropoff', airport: 'BFS' },
  { path: '/airports/belfast-city/', kind: 'airport page', field: 'dropoff', airport: 'BHD' },
  { path: '/airports/dublin/', kind: 'airport page', field: 'dropoff', airport: 'DUB' },
  { path: '/airports/city-of-derry/', kind: 'airport page', field: 'dropoff', airport: 'LDY' },
  { path: '/airports/', kind: 'airports hub', field: null, airport: null },
  { path: '/airport-transfers-northern-ireland/', kind: 'airport transfers hub', field: null, airport: null },
  { path: '/locations/', kind: 'locations hub', field: null, airport: null },
  { path: '/locations/lisburn-airport-taxis/', kind: 'town page (photo hero)', field: null, airport: null },
  { path: '/locations/newry-airport-taxis/', kind: 'town page', field: null, airport: null },
  { path: '/transfers/belfast-to-dublin-airport/', kind: 'route page (to the airport)', field: 'dropoff', airport: 'DUB' },
  { path: '/transfers/bangor-to-belfast-international/', kind: 'route page (to the airport)', field: 'dropoff', airport: 'BFS' },
  { path: '/transfers/lisburn-to-belfast-city-airport/', kind: 'route page (to the airport)', field: 'dropoff', airport: 'BHD' },
  { path: '/transfers/belfast-to-city-of-derry/', kind: 'route page (to the airport)', field: 'dropoff', airport: 'LDY' },
  { path: '/transfers/dublin-airport-to-belfast/', kind: 'route page (from the airport)', field: 'pickup', airport: 'DUB' },
  { path: '/transfers/business-class-dublin-airport/', kind: 'Business Class Dublin Airport', field: 'dropoff', airport: 'DUB' },
  { path: '/transfers/belfast-to-dublin-airport-7-seater/', kind: '7-seater Dublin Airport', field: 'dropoff', airport: 'DUB' },
  { path: '/transfers/7-seater-airport-transfers-belfast/', kind: '7-seater airport transfers', field: null, airport: null },
];

/** Quote tools that are not airport tools: no airport buttons (owner's list of exclusions plus non-airport journeys). */
const PAGES_WITHOUT_BUTTONS = [
  '/events/',
  '/belfast-grand-central-station-taxi/',
  '/belfast-cruise-terminal-transfers/',
  '/long-distance-transfers/',
  '/transfers/belfast-to-derry/',
  '/transfers/belfast-to-dublin-city/',
  '/transfers/dublin-to-belfast/',
  '/transfers/belfast-dublin-christmas-taxi/',
  '/transfers/belfast-to-cork/',
  '/transfers/cork-to-belfast/',
  '/transfers/hen-party-transport-belfast/',
  '/transfers/stag-party-transport-belfast/',
  '/transfers/private-group-transfers-belfast/',
];

// A made-up customer address (scripts/fixtures/fictional-customers.ts), answered by this check.
const customer = fictionalCustomer(0);
const ADDRESS = `${customer.address}, UK`;
const ADDRESS_ID = 'test-fictional-address';
const ADDRESS_START = ADDRESS.split(',')[0];
const tripDate = standardFareTestDate(21);
const returnTripDate = standardFareTestDate(28);

const settings = defaultOwnerPricingSettings();
// Invented settings that ask for the date and time before the price (see playwright-schedule-pricing.mjs).
settings.night = { ...settings.night, enabled: true, surchargeRate: 0.1 };
const pricingConfig = toPublicOwnerPricingConfig(settings);

const results = [];
const pass = (label) => { results.push(label); console.log('PASS', label); };

async function newContext(browser, viewport, place = null) {
  const mobile = viewport.width < 768;
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    isMobile: mobile,
    hasTouch: viewport.width < 1200,
    deviceScaleFactor: mobile ? 2 : 1,
    reducedMotion: 'reduce',
    locale: 'en-GB',
    timezoneId: 'Europe/London',
  });
  await skipCookieConsent(context);
  const traffic = { quotes: [], writes: [], refused: new Set() };
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === new URL(base).origin) return route.continue();
    const json = (body) => route.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
    if (url.pathname.includes('/route/v1/driving')) {
      return json({ code: 'Ok', routes: [{ distance: 26000, duration: 1800, geometry: { coordinates: [[-6.0444, 54.5162], [-6.2158, 54.6575]], type: 'LineString' } }] });
    }
    if (url.pathname.endsWith('/addresses')) {
      if (url.searchParams.has('id')) {
        if (place) return json({ placeId: ADDRESS_ID, address: place.address, formattedAddress: place.address, lat: place.lat, lng: place.lng, countryCode: 'GB', postalCode: place.postalCode });
        return json({ placeId: ADDRESS_ID, address: ADDRESS, formattedAddress: ADDRESS, lat: 54.5162, lng: -6.0444, countryCode: 'GB', postalCode: 'BT28 1AA' });
      }
      const label = place?.address ?? ADDRESS;
      const [mainText, ...rest] = label.split(', ');
      return json({ suggestions: [{ id: ADDRESS_ID, label, mainText, secondaryText: rest.join(', ') }] });
    }
    if (url.pathname === '/pricing/public') return json({ ok: true, config: pricingConfig });
    if (url.pathname === '/quote/availability') return json({ blocked: false, available: true, alternativeTimes: [] });
    if (url.pathname === '/quote/calculate') {
      const journey = request.postDataJSON();
      traffic.quotes.push(journey);
      return json({ ok: true, amount: 60, journeyFareGbp: 60, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0,
        vehicleType: journey.vehicleType, returnJourney: Boolean(journey.returnJourney), distanceKm: 26, durationMinutes: 30 });
    }
    // Showing a price also reports it to the owner (/quote-leads), as it always has: refused below like the rest.
    if (request.method() !== 'GET' && /checkout|bookings|payment|short-notice|saved-quote|enquir/i.test(url.pathname)) traffic.writes.push(`${request.method()} ${url.pathname}`);
    traffic.refused.add(url.host);
    return route.abort();
  });
  return { context, traffic };
}

/**
 * Collects browser errors with the page they happened on. Two things are not failures of this check:
 *  - WebKit reports a link preload that is cancelled by moving to the next page as an error;
 *  - /events/ (no airport buttons, not touched by them) has an existing WebKit-only text mismatch, printed as a warning.
 */
function watchErrors(page, errors) {
  page.on('pageerror', (error) => {
    if (/index\.txt\?_rsc=\S* due to access control checks/.test(error.message)) return;
    const where = new URL(page.url()).pathname;
    if (engine === 'webkit' && where === '/events/' && /React error #418/.test(error.message)) {
      console.warn(`WARN ${engine} /events/: existing text mismatch (React #418), not from the airport buttons`);
      return;
    }
    errors.push(`${where}: ${error.message}`);
  });
}

/** Opens a page and waits until the quote form is interactive (React has attached its handlers). */
async function open(page, pagePath) {
  // The pointer stays where it last tapped: move it away, or the button under it shows its hover colours.
  await page.mouse.move(0, 0);
  // Safari's test browser sometimes loses a navigation made while the last page is still fetching, so the next
  // page is opened once the tab is quiet (playwright-open-when-quiet.mjs). The second try below stays as well.
  const go = () => gotoWhenQuiet(page, base + pagePath, { waitUntil: 'load' });
  await go().catch((error) => {
    if (!/WebKit encountered an internal error/.test(error.message)) throw error;
    console.warn(`WARN ${engine} ${pagePath}: the test browser failed to open the page, trying once more`);
    return page.waitForTimeout(500).then(go);
  });
  await page.locator('#quote-section-passengers').first().waitFor();
  await page.waitForFunction(() => {
    const button = document.querySelector('#quote [data-get-fixed-price]');
    return Boolean(button && Object.keys(button).some((key) => key.startsWith('__reactProps$')));
  });
  await page.evaluate(() => document.fonts.ready);
}

/** Runs one scenario; if it fails, saves what the customer would be looking at before failing the check. */
async function scenario(page, name, run) {
  try {
    return await run();
  } catch (error) {
    const file = `${output}/FAILED-${page.viewportSize().width}-${name}.png`;
    await page.screenshot({ path: file, fullPage: true }).catch(() => {});
    console.error(`FAIL ${engine} ${page.viewportSize().width}px ${name} (screenshot: ${file})`);
    throw error;
  }
}

const chip = (page, code) => page.locator(`#quote button[data-quick-pick="${code}"]:visible`);
const value = (page, id) => page.locator(`#${id}`).inputValue();

/** The visible airport buttons: order, labels, chosen marks and geometry. */
async function readButtons(page) {
  return page.evaluate(async () => {
    // Colours fade in when the page starts: read them once the fade has finished.
    await Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished.catch(() => {})));
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
    };
    const groups = [...document.querySelectorAll('#quote [data-quick-picks], #quote [data-quick-picks-head]')].filter(visible);
    const card = document.querySelector('#quote [data-quote-presentation="homepage"]')?.getBoundingClientRect();
    return {
      groups: groups.length,
      placement: groups[0]?.hasAttribute('data-quick-picks-head') ? 'title row' : 'under the drop-off box',
      gap: groups[0] ? getComputedStyle(groups[0]).columnGap : null,
      label: (() => { const l = groups[0]?.querySelector('[data-quick-picks-label]'); return l && visible(l) ? l.textContent.trim() : null; })(),
      card: card ? { left: card.left, right: card.right } : null,
      buttons: [...(groups[0]?.querySelectorAll('button[data-quick-pick]') ?? [])].map((b) => {
        const r = b.getBoundingClientRect();
        const s = getComputedStyle(b);
        const after = getComputedStyle(b, '::after').content;
        return {
          code: b.getAttribute('data-quick-pick'), text: b.textContent.trim(), chosen: b.hasAttribute('data-quick-pick-chosen'),
          left: r.left, right: r.right, top: r.top, width: r.width, height: r.height,
          fontSize: s.fontSize, fontWeight: s.fontWeight, radius: s.borderTopLeftRadius, borderColor: s.borderTopColor,
          background: s.backgroundImage !== 'none' ? 'gradient' : s.backgroundColor,
          code2: after && after !== 'none' && after !== 'normal' ? after.replace(/"/g, '') : null,
          clipped: b.scrollWidth > b.clientWidth + 1 || b.scrollHeight > b.clientHeight + 1,
        };
      }),
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      title: [...document.querySelectorAll('#quote [data-d3-card-head-title], #quote [data-desktop-card-head-title]')].filter(visible).map((el) => el.textContent.trim())[0] ?? null,
    };
  });
}

/** Everything the customer has entered, to prove an airport change leaves the rest alone. */
async function journeyDetails(page) {
  return page.evaluate(() => {
    const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const field = (id) => document.getElementById(id)?.value ?? null;
    const group = [...document.querySelectorAll('#quote [role="group"][aria-label="Journey type"]')].find(visible);
    const pressed = group ? [...group.querySelectorAll('button')].find((b) => b.getAttribute('aria-pressed') === 'true') : null;
    return {
      pickup: field('pickup'), dropoff: field('dropoff'),
      date: field('date'), time: field('time'), returnDate: field('returnDate'), returnTime: field('returnTime'),
      passengers: field('quote-section-passengers'), suitcases: field('quote-section-suitcases'),
      journey: pressed ? (/return/i.test(pressed.textContent) ? 'return' : 'one-way') : null,
      timeLabel: document.querySelector('#quote label[for="time"]')?.textContent.trim() ?? null,
      returnTimeLabel: document.querySelector('#quote label[for="returnTime"]')?.textContent.trim() ?? null,
    };
  });
}

async function chooseAddress(page, fieldId, start = ADDRESS_START) {
  await page.locator(`#${fieldId}`).fill(start);
  await page.getByRole('button', { name: new RegExp(start.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).first().click();
  await assert.doesNotReject(page.waitForFunction(([id, begins]) => document.getElementById(id)?.value.startsWith(begins), [fieldId, start]));
}

async function setTime(page, fieldId, hour, minute) {
  const trigger = page.locator(`[data-schedule-control="time"]:has(#${fieldId}) [data-d3-time-trigger]:visible`).first();
  if (await trigger.count()) {
    await trigger.click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('group', { name: 'Hour', exact: true }).getByRole('button', { name: hour, exact: true }).click();
    await dialog.getByRole('group', { name: 'Minute', exact: true }).getByRole('button', { name: minute, exact: true }).click();
    await dialog.getByRole('button', { name: /Confirm.*time/ }).click();
  } else {
    await page.locator(`#${fieldId}`).fill(`${hour}:${minute}`, { force: true });
  }
  assert.equal(await value(page, fieldId), `${hour}:${minute}`);
}

const swap = (page) => page.locator('#quote [data-d2-swap]:visible, #quote [data-desktop-swap]:visible').first().click();

/** The homepage's buttons at this width: the reference every airport page is compared with. */
async function homepageReference(browser, viewport) {
  const { context, traffic } = await newContext(browser, viewport);
  const page = await context.newPage();
  await open(page, '/');
  const reference = await readButtons(page);
  assert.equal(reference.groups, 1, 'homepage shows one row of airport buttons');
  assert.deepEqual(reference.buttons.map((b) => b.code), BUTTON_ORDER);
  assert.equal(reference.title, 'Get Your Fixed Price', 'homepage card title unchanged');
  assert.equal(await page.locator('[data-more-journeys]').count(), 1, 'homepage keeps its "Popular" journeys row');

  // Homepage behaviour is unchanged: the first tap fills the empty drop-off, the next fills the empty pickup.
  await chip(page, 'BFS').click();
  assert.match(await value(page, 'dropoff'), AIRPORTS.BFS.field);
  assert.equal(await value(page, 'pickup'), '');
  await chip(page, 'DUB').click();
  assert.match(await value(page, 'pickup'), AIRPORTS.DUB.field, 'homepage: second airport goes to the empty pickup, as before');
  assert.match(await value(page, 'dropoff'), AIRPORTS.BFS.field, 'homepage: first airport stays in the drop-off, as before');
  // Both boxes full: a third airport replaces the drop-off, as before.
  await chip(page, 'BHD').click();
  assert.match(await value(page, 'dropoff'), AIRPORTS.BHD.field);
  assert.match(await value(page, 'pickup'), AIRPORTS.DUB.field);
  assert.deepEqual(traffic.writes, []);
  await context.close();
  pass(`${engine} ${viewport.width}px / (homepage): four buttons ${reference.placement}, title and "Popular" row unchanged, selection behaviour unchanged`);
  return reference;
}

/** Buttons present, like the homepage's, page's own title and pre-filled airport kept. */
async function checkAppearance(page, item, viewport, reference) {
  const now = await readButtons(page);
  const where = `${viewport.width}px ${item.path}`;
  assert.equal(now.groups, 1, `${where}: exactly one visible row of airport buttons`);
  assert.equal(now.placement, reference.placement, `${where}: buttons sit where the homepage's do`);
  assert.deepEqual(now.buttons.map((b) => b.code), BUTTON_ORDER, `${where}: the four airports, in the homepage order`);
  assert.deepEqual(now.buttons.map((b) => b.text), BUTTON_ORDER.map((code) => AIRPORTS[code].label), `${where}: homepage button labels`);
  assert.equal(now.label, reference.label, `${where}: "Airports" label shown exactly as on the homepage`);
  assert.equal(now.gap, reference.gap, `${where}: same spacing between buttons as the homepage`);
  assert.equal(now.overflow, false, `${where}: no sideways scrolling`);
  assert.notEqual(now.title, 'Get Your Fixed Price', `${where}: the page keeps its own card title`);
  assert.ok(now.title, `${where}: the card has its title`);
  const tops = new Set(now.buttons.map((b) => Math.round(b.top)));
  assert.equal(tops.size, 1, `${where}: the four buttons share one row`);
  now.buttons.forEach((button, i) => {
    const ref = reference.buttons[i];
    assert.equal(button.clipped, false, `${where}: "${button.text}" is not clipped`);
    assert.ok(button.left >= now.card.left && button.right <= now.card.right + 0.5, `${where}: "${button.text}" stays inside the quote card`);
    assert.ok(button.right <= viewport.width + 0.5, `${where}: "${button.text}" stays on screen`);
    assert.ok(Math.abs(button.height - ref.height) <= 0.5, `${where}: "${button.text}" is as tall as on the homepage (${button.height} vs ${ref.height})`);
    // Width follows each page's own card padding, so allow a few pixels.
    assert.ok(Math.abs(button.width - ref.width) <= 4, `${where}: "${button.text}" is as wide as on the homepage (${button.width} vs ${ref.width})`);
    assert.equal(button.fontSize, ref.fontSize, `${where}: "${button.text}" text size`);
    assert.equal(button.fontWeight, ref.fontWeight, `${where}: "${button.text}" text weight`);
    assert.equal(button.radius, ref.radius, `${where}: "${button.text}" corner radius`);
    assert.equal(button.code2, ref.code2, `${where}: "${button.text}" airport code line matches the homepage`);
    const expectedChosen = button.code === item.airport;
    assert.equal(button.chosen, expectedChosen, `${where}: "${button.text}" ${expectedChosen ? 'is' : 'is not'} marked as the chosen airport`);
    if (!expectedChosen) {
      assert.equal(button.background, ref.background, `${where}: "${button.text}" background matches the homepage`);
      assert.equal(button.borderColor, ref.borderColor, `${where}: "${button.text}" border matches the homepage`);
    }
  });
  if (item.field) {
    assert.match(await value(page, item.field), AIRPORTS[item.airport].field, `${where}: the page's own airport is still pre-filled`);
    assert.equal(await value(page, item.field === 'dropoff' ? 'pickup' : 'dropoff'), '', `${where}: the other address box still starts empty`);
  } else {
    assert.equal(await value(page, 'pickup'), '', `${where}: pickup still starts empty`);
    assert.equal(await value(page, 'dropoff'), '', `${where}: drop-off still starts empty`);
  }
  assert.equal(await page.locator('[data-more-journeys]').count(), 0, `${where}: the homepage "Popular" row stays homepage-only`);
}

/** A different airport replaces the page's airport in the same box; nothing else moves. */
async function checkAlternativeAirport(page, item, viewport) {
  const where = `${viewport.width}px ${item.path}`;
  const other = BUTTON_ORDER.find((code) => code !== item.airport && code !== 'LDY') ?? 'BFS';
  if (item.field) {
    const untouched = item.field === 'dropoff' ? 'pickup' : 'dropoff';
    await chip(page, other).click();
    assert.match(await value(page, item.field), AIRPORTS[other].field, `${where}: ${AIRPORTS[other].label} replaces the pre-filled airport in the ${item.field} box`);
    assert.equal(await value(page, untouched), '', `${where}: the ${untouched} box is not filled by the airport button`);
    const marks = (await readButtons(page)).buttons.filter((b) => b.chosen).map((b) => b.code);
    assert.deepEqual(marks, [other], `${where}: only the new airport is marked as chosen`);
    // Tapping the chosen airport again changes nothing.
    await chip(page, other).click();
    assert.match(await value(page, item.field), AIRPORTS[other].field);
    assert.equal(await value(page, untouched), '');
    // Back to the page's own airport.
    await chip(page, item.airport).click();
    assert.match(await value(page, item.field), AIRPORTS[item.airport].field, `${where}: the page's own airport can be chosen again`);
  } else {
    // No airport yet: the homepage rule (empty drop-off first). A second airport then replaces the first.
    await chip(page, 'BFS').click();
    assert.match(await value(page, 'dropoff'), AIRPORTS.BFS.field, `${where}: first airport fills the empty drop-off`);
    assert.equal(await value(page, 'pickup'), '');
    await chip(page, 'DUB').click();
    assert.match(await value(page, 'dropoff'), AIRPORTS.DUB.field, `${where}: a different airport replaces the first in the drop-off`);
    assert.equal(await value(page, 'pickup'), '', `${where}: pickup stays free for the customer's address`);
  }
}

/** The full journey: details entered, airport changed, swapped, changed again, then priced. */
async function checkJourneyKept(browser, viewport, item) {
  const where = `${viewport.width}px ${item.path}`;
  const { context, traffic } = await newContext(browser, viewport);
  const page = await context.newPage();
  const errors = [];
  watchErrors(page, errors);
  await scenario(page, `journey-${slug(item.path)}`, async () => {
  await open(page, item.path);

  // Enter everything a customer would: address, return journey, dates, times, party.
  await chooseAddress(page, 'pickup');
  await page.locator('#quote [role="group"][aria-label="Journey type"]:visible').getByRole('button', { name: /Return/ }).click();
  await page.locator('#date').fill(tripDate);
  await setTime(page, 'time', '10', '30');
  await page.locator('#returnDate').fill(returnTripDate, { force: true });
  await setTime(page, 'returnTime', '15', '45');
  await setQuoteCount(page, 'passengers', 3);
  await setQuoteCount(page, 'suitcases', 2);
  const before = await journeyDetails(page);
  assert.match(before.pickup, new RegExp(`^${ADDRESS_START}`));
  assert.match(before.dropoff, AIRPORTS[item.airport].field);
  assert.deepEqual(
    { journey: before.journey, date: before.date, time: before.time, returnDate: before.returnDate, returnTime: before.returnTime, passengers: before.passengers, suitcases: before.suitcases },
    { journey: 'return', date: tripDate, time: '10:30', returnDate: returnTripDate, returnTime: '15:45', passengers: '3', suitcases: '2' },
  );
  assert.equal(before.timeLabel, 'Pickup time', `${where}: going to the airport asks for a pickup time`);
  assert.equal(before.returnTimeLabel, 'Flight arrival time', `${where}: the return from the airport asks for the flight arrival time`);

  // 1. A different airport: only the drop-off changes.
  const other = item.airport === 'BHD' ? 'BFS' : 'BHD';
  await chip(page, other).click();
  const changed = await journeyDetails(page);
  assert.match(changed.dropoff, AIRPORTS[other].field, `${where}: the new airport is in the drop-off box`);
  assert.deepEqual({ ...changed, dropoff: null }, { ...before, dropoff: null }, `${where}: address, journey type, dates, times, passengers and suitcases are all kept`);
  await page.screenshot({ path: `${output}/${viewport.width}-${slug(item.path)}-alternative-airport.png` });

  // 2. Swap: the airport is now the pickup. Another airport replaces it there; the address stays in the drop-off.
  await swap(page);
  const swapped = await journeyDetails(page);
  assert.match(swapped.pickup, AIRPORTS[other].field, `${where}: swap moves the airport to the pickup box`);
  assert.match(swapped.dropoff, new RegExp(`^${ADDRESS_START}`), `${where}: swap moves the address to the drop-off box`);
  assert.equal(swapped.timeLabel, 'Flight arrival time', `${where}: collecting from the airport asks for the flight arrival time`);
  assert.equal(swapped.returnTimeLabel, 'Pickup time', `${where}: the return to the airport asks for a pickup time`);
  await chip(page, 'DUB').click();
  const afterSwap = await journeyDetails(page);
  assert.match(afterSwap.pickup, AIRPORTS.DUB.field, `${where}: after a swap the new airport goes to the pickup box`);
  assert.deepEqual({ ...afterSwap, pickup: null }, { ...swapped, pickup: null }, `${where}: after a swap everything else is kept`);

  // 3. Swap back and price it: the price is asked for the airport the customer chose.
  await swap(page);
  const asked = traffic.quotes.length;
  await chip(page, other).click();
  const final = await journeyDetails(page);
  assert.match(final.dropoff, AIRPORTS[other].field);
  assert.deepEqual({ ...final, dropoff: null }, { ...before, dropoff: null }, `${where}: back to the original direction with every detail kept`);
  await page.getByRole('button', { name: /Get My Fixed Price/ }).last().click(); await chooseVehicle(page);
  await page.locator('[data-quote-fare-status="ready"]').first().waitFor({ state: 'attached' });
  // The page prices a complete journey straight away and reuses a price it already has, so look at every
  // request: this exact journey was priced for the chosen airport, and nothing else was asked for since.
  const matches = (quote) => AIRPORTS[other].field.test(quote.dropoffAddress) && quote.pickupAddress.startsWith(ADDRESS_START)
    && quote.returnJourney === true && quote.outboundDate === tripDate && quote.outboundTime === '10:30'
    && quote.returnDate === returnTripDate && quote.returnTime === '15:45' && quote.passengers === 3 && quote.suitcases === 2;
  assert.ok(traffic.quotes.some(matches), `${where}: the price was requested for the chosen airport with every journey detail`);
  for (const quote of traffic.quotes.slice(asked)) assert.ok(matches(quote), `${where}: no price is requested for another airport after the choice: ${JSON.stringify(quote)}`);
  const shown = await page.locator('#quote [data-quote-presentation="homepage"]').innerText();
  assert.match(shown, new RegExp(AIRPORTS[other].field.source.slice(1)), `${where}: the quote shows the chosen airport`);
  assert.doesNotMatch(shown, new RegExp(AIRPORTS[item.airport].field.source.slice(1)), `${where}: the quote no longer shows the page's first airport`);
  assert.deepEqual(traffic.writes, [], `${where}: no booking, payment or message request is made`);
  assert.deepEqual(errors, [], `${where}: no browser errors`);
  });
  await context.close();
  pass(`${engine} ${where}: alternative airport keeps address, return journey, dates, times and party; swap respected; price requested for the chosen airport`);
}

/** Google Ads "from the airport" landings: ?from=airport starts with the airport as the pickup. */
async function checkFromAirportLanding(browser, viewport) {
  const item = { path: '/airports/belfast-international/?from=airport' };
  const where = `${viewport.width}px ${item.path}`;
  const { context, traffic } = await newContext(browser, viewport);
  const page = await context.newPage();
  await scenario(page, 'from-airport-landing', async () => {
  await open(page, item.path);
  await page.waitForFunction(() => /^Belfast International Airport/.test(document.getElementById('pickup')?.value ?? ''));
  assert.equal(await value(page, 'dropoff'), '', `${where}: drop-off starts empty`);
  assert.deepEqual((await readButtons(page)).buttons.filter((b) => b.chosen).map((b) => b.code), ['BFS']);
  await chip(page, 'BHD').click();
  assert.match(await value(page, 'pickup'), AIRPORTS.BHD.field, `${where}: the new airport replaces the pickup airport`);
  assert.equal(await value(page, 'dropoff'), '', `${where}: drop-off stays free for the customer's address`);
  await chooseAddress(page, 'dropoff');
  await chip(page, 'DUB').click();
  assert.match(await value(page, 'pickup'), AIRPORTS.DUB.field);
  assert.match(await value(page, 'dropoff'), new RegExp(`^${ADDRESS_START}`), `${where}: the drop-off address is kept`);
  assert.equal((await journeyDetails(page)).timeLabel, 'Flight arrival time');
  assert.deepEqual(traffic.writes, []);
  });
  await context.close();
  pass(`${engine} ${where}: airport stays the pickup; a different airport replaces it there and the drop-off address is kept`);
}

/** Pages with no pre-filled airport: an address first, then an airport; clearing the airport; a fresh visit. */
async function checkNoPrefillAndReset(browser, viewport) {
  const { context, traffic } = await newContext(browser, viewport);
  const page = await context.newPage();
  await scenario(page, 'no-prefill-and-reset', async () => {
  // Town page: pickup address first, the airport then fills the drop-off and a second airport replaces it.
  let where = `${viewport.width}px /locations/newry-airport-taxis/`;
  await open(page, '/locations/newry-airport-taxis/');
  await chooseAddress(page, 'pickup');
  await chip(page, 'BFS').click();
  assert.match(await value(page, 'dropoff'), AIRPORTS.BFS.field, `${where}: the airport fills the empty drop-off`);
  await chip(page, 'DUB').click();
  assert.match(await value(page, 'dropoff'), AIRPORTS.DUB.field, `${where}: a different airport replaces it`);
  assert.match(await value(page, 'pickup'), new RegExp(`^${ADDRESS_START}`), `${where}: the pickup address is kept`);
  pass(`${engine} ${where}: address first, then airport; a different airport replaces the first; address kept`);

  // Hub page: drop-off address first, so the airport is the pickup (homepage rule), and a second airport replaces it there.
  where = `${viewport.width}px /airports/`;
  await open(page, '/airports/');
  await chooseAddress(page, 'dropoff');
  await chip(page, 'BHD').click();
  assert.match(await value(page, 'pickup'), AIRPORTS.BHD.field, `${where}: with a drop-off address entered, the airport is the pickup`);
  await chip(page, 'BFS').click();
  assert.match(await value(page, 'pickup'), AIRPORTS.BFS.field, `${where}: a different airport replaces the pickup airport`);
  assert.match(await value(page, 'dropoff'), new RegExp(`^${ADDRESS_START}`), `${where}: the drop-off address is kept`);
  pass(`${engine} ${where}: drop-off address first, airport becomes the pickup; a different airport replaces it; address kept`);

  // Airport page: clear the pre-filled airport, then choose another; and a fresh visit shows the page's own airport again.
  where = `${viewport.width}px /airports/dublin/`;
  await open(page, '/airports/dublin/');
  await page.locator('#dropoff').fill('');
  assert.equal(await value(page, 'dropoff'), '');
  assert.deepEqual((await readButtons(page)).buttons.filter((b) => b.chosen).map((b) => b.code), [], `${where}: no airport marked once the box is cleared`);
  await chip(page, 'BHD').click();
  assert.match(await value(page, 'dropoff'), AIRPORTS.BHD.field, `${where}: after clearing, the airport fills the empty drop-off`);
  await open(page, '/airports/dublin/');
  assert.match(await value(page, 'dropoff'), AIRPORTS.DUB.field, `${where}: a fresh visit shows the page's own airport again`);
  assert.deepEqual((await readButtons(page)).buttons.filter((b) => b.chosen).map((b) => b.code), ['DUB']);
  assert.deepEqual(traffic.writes, []);
  pass(`${engine} ${where}: cleared airport can be replaced; a fresh visit restores the page's own airport`);
  });
  await context.close();
}

/**
 * City of Derry Airport is only for the greater Belfast area (shared/ldy-service-area.ts). The Derry button must
 * keep to that rule exactly as the homepage does: outside the area no price is shown or asked for, in both directions.
 */
async function checkDerryServiceArea(browser, viewport) {
  const outside = { address: '1 Example Street, Enniskillen, BT74 1AA, UK', lat: 54.3438, lng: -7.6315, postalCode: 'BT74 1AA' };
  const rule = /greater Belfast area/i;
  for (const pagePath of ['/', '/locations/newry-airport-taxis/', '/transfers/belfast-to-dublin-airport/', '/transfers/dublin-airport-to-belfast/']) {
    const where = `${viewport.width}px ${pagePath}`;
    const fromAirport = pagePath === '/transfers/dublin-airport-to-belfast/';
    const { context, traffic } = await newContext(browser, viewport, outside);
    const page = await context.newPage();
    await scenario(page, `derry-area-${slug(pagePath)}`, async () => {
      await open(page, pagePath);
      await chooseAddress(page, fromAirport ? 'dropoff' : 'pickup', '1 Example Street');
      await chip(page, 'LDY').click();
      assert.match(await value(page, fromAirport ? 'pickup' : 'dropoff'), AIRPORTS.LDY.field);
      await page.locator('#date').fill(tripDate);
      await setTime(page, 'time', '10', '30');
      await setQuoteCount(page, 'passengers', 2);
      await setQuoteCount(page, 'suitcases', 1);
      await page.getByRole('button', { name: /Get My Fixed Price/ }).last().click({ force: true });
      await page.waitForTimeout(800);
      const derryQuotes = traffic.quotes.filter((quote) => AIRPORTS.LDY.field.test(quote.pickupAddress ?? '') || AIRPORTS.LDY.field.test(quote.dropoffAddress ?? ''));
      assert.deepEqual(derryQuotes, [], `${where}: no Derry price is asked for an address outside the area`);
      assert.equal(await page.locator('[data-quote-fare-status="ready"]').count(), 0, `${where}: no Derry price is shown for an address outside the area`);
      assert.match(await page.locator('#quote').innerText(), rule, `${where}: the customer is told why`);
      assert.deepEqual(traffic.writes, []);
    });
    await context.close();
  }
  pass(`${engine} ${viewport.width}px: the Derry button keeps to the greater Belfast service area on the homepage, town and route pages, in both directions`);
}

const slug = (pagePath) => pagePath.split('?')[0].split('/').filter(Boolean).join('_') || 'home';

/** Every exported page that has the quote calculator (for the full sweep). */
async function exportedQuotePages() {
  const pages = [];
  async function walk(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.name === '_next') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name === 'index.html') {
        const html = await fs.readFile(full, 'utf8');
        if (!html.includes('data-homepage-quote-fields')) continue;
        const rel = path.relative(outDir, dir).split(path.sep).join('/');
        const pre = (id) => {
          const input = new RegExp(`<input[^>]*\\bid="${id}"[^>]*>`).exec(html)?.[0] ?? '';
          return /\bvalue="([^"]*)"/.exec(input)?.[1] ?? '';
        };
        pages.push({ path: rel ? `/${rel}/` : '/', pickup: pre('pickup'), dropoff: pre('dropoff') });
      }
    }
  }
  await walk(outDir);
  return pages.sort((a, b) => a.path.localeCompare(b.path));
}

const airportOf = (text) => BUTTON_ORDER.find((code) => AIRPORTS[code].field.test(text)) ?? null;

const browser = await ({ chromium, webkit }[engine]).launch();
try {
  for (const viewport of VIEWPORTS) {
    const reference = await homepageReference(browser, viewport);

    // Appearance, the page's own pre-fill, and choosing a different airport, on one page of each kind.
    {
      const { context, traffic } = await newContext(browser, viewport);
      const page = await context.newPage();
      const errors = [];
      watchErrors(page, errors);
      for (const item of AIRPORT_PAGES) {
        await open(page, item.path);
        await checkAppearance(page, item, viewport, reference);
        await page.locator('#quote [data-quote-presentation="homepage"]').scrollIntoViewIfNeeded(); // #quote itself has no box on desktop
        await page.screenshot({ path: `${output}/${viewport.width}-${slug(item.path)}.png` });
        await checkAlternativeAirport(page, item, viewport);
        pass(`${engine} ${viewport.width}px ${item.path} (${item.kind}): buttons match the homepage, own title and pre-fill kept, different airport replaces it in place`);
      }
      // Quote tools that are not airport tools keep no airport buttons.
      for (const pagePath of PAGES_WITHOUT_BUTTONS) {
        await open(page, pagePath);
        assert.equal(await page.locator('#quote [data-quick-pick]').count(), 0, `${viewport.width}px ${pagePath}: no airport buttons`);
      }
      pass(`${engine} ${viewport.width}px: no airport buttons on ${PAGES_WITHOUT_BUTTONS.length} event, station, port, city-to-city and group quote tools`);
      assert.deepEqual(traffic.writes, [], 'no booking, payment or message request is made');
      assert.deepEqual(errors, [], 'no browser errors');
      await context.close();
    }

    // Full journeys.
    await checkJourneyKept(browser, viewport, { path: '/airports/belfast-international/', airport: 'BFS' });
    await checkJourneyKept(browser, viewport, { path: '/transfers/belfast-to-dublin-airport/', airport: 'DUB' });
    await checkFromAirportLanding(browser, viewport);
    await checkNoPrefillAndReset(browser, viewport);
    await checkDerryServiceArea(browser, viewport);

    // Optional: every exported quote page.
    if (sweepAllPages) {
      const pages = await exportedQuotePages();
      const { context, traffic } = await newContext(browser, viewport);
      const page = await context.newPage();
      let withButtons = 0;
      let without = 0;
      for (const exported of pages) {
        if (exported.path === '/') continue;
        await open(page, exported.path);
        if (PAGES_WITHOUT_BUTTONS.includes(exported.path)) {
          assert.equal(await page.locator('#quote [data-quick-pick]').count(), 0, `${viewport.width}px ${exported.path}: no airport buttons`);
          without += 1;
          continue;
        }
        const field = exported.pickup ? 'pickup' : exported.dropoff ? 'dropoff' : null;
        const item = { path: exported.path, field, airport: field ? airportOf(exported[field].replace(/&amp;/g, '&')) : null };
        assert.ok(!field || item.airport, `${exported.path}: pre-filled box holds one of the four airports`);
        await checkAppearance(page, item, viewport, reference);
        await checkAlternativeAirport(page, item, viewport);
        withButtons += 1;
      }
      assert.deepEqual(traffic.writes, []);
      await context.close();
      pass(`${engine} ${viewport.width}px full sweep: ${withButtons} airport quote pages have working buttons, ${without} non-airport quote pages have none`);
    }
  }
} finally {
  await fs.writeFile(`${output}/results.json`, JSON.stringify(results, null, 2));
  await browser.close();
}
console.log(`\nAirport quick-pick browser checks passed (${engine}): ${results.length} groups of checks.`);
