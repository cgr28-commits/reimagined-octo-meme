/**
 * Private Tours in a real browser (#1383): the Tours page, main-site navigation, separate start and finish,
 * airport tours, cruise days, saved plans and the enquiry form, on narrow phone, phone, tablet and laptop.
 *
 * Run against a locally served static export (GITHUB_PAGES=true npm run build, then serve out/):
 *   TEST_BASE_URL=http://127.0.0.1:3000 node --import tsx scripts/check-private-tours-browser.mjs
 * Options (environment): PLAYWRIGHT_BROWSER=chromium|webkit, PLAYWRIGHT_EXECUTABLE=/path/to/chrome
 *
 * Every request that is not for the local server is answered here or refused: no enquiry is ever really sent.
 * People and addresses are made up. Screenshots go to test-results/private-tours/<engine>/.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium, webkit } from 'playwright';
import { fictionalCustomer } from './fixtures/fictional-customers';
import { skipCookieConsent } from './playwright-cookie-consent.mjs';

const base = (process.env.TEST_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const engine = process.env.PLAYWRIGHT_BROWSER || 'chromium';
const output = `test-results/private-tours/${engine}`;
await fs.mkdir(output, { recursive: true });
const localHost = new URL(base).host;
const customer = fictionalCustomer(0);
const OTHER_HOTEL = 'Example Hotel, Belfast';

const SIZES = { narrow: [320, 640], phone: [390, 844], tablet: [820, 1180], laptop: [1440, 900] };
const PLAN = '/private-tours/plan/';
const PAGES = ['/tours/', '/private-tours/', '/private-tours/attractions/', PLAN, '/private-tours/cruise-excursions/',
  ...['giants-causeway', 'game-of-thrones', 'antrim-coast', 'belfast-city', 'cruise-express', 'cruise-causeway'].map((s) => `/private-tours/${s}/`), '/tours/giants-causeway/'];
const TOKEN = 'a'.repeat(32);
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };

const browser = await (engine === 'webkit' ? webkit : chromium).launch(process.env.PLAYWRIGHT_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE, args: ['--no-sandbox'] } : {});

async function run(size) {
  const [width, height] = SIZES[size];
  const touch = size !== 'laptop';
  const context = await browser.newContext({ viewport: { width, height }, isMobile: width < 700, hasTouch: touch, locale: 'en-GB', serviceWorkers: 'block' });
  await skipCookieConsent(context);
  // The seasonal welcome is not what this check is about.
  await context.addInitScript(() => {
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function getItem(key) { return String(key).startsWith('matni-christmas-welcome') ? String(Date.now()) : get.call(this, key); };
  });
  const sent = [];
  let answer = 'ok';
  let plan = null;
  await context.route('**/*', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.host === localHost || url.protocol === 'data:' || url.protocol === 'blob:') return route.continue();
    if (!url.hostname.startsWith('reimagined-octo-meme-tours.')) return route.abort();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    if (url.pathname === '/enquiries') {
      sent.push(request.postDataJSON());
      if (answer === 'fail') return route.fulfill({ status: 500, headers: CORS, json: {} });
      if (answer === 'refuse') return route.fulfill({ status: 400, headers: CORS, json: { ok: false, errors: ['flights.arrival.number'] } });
      return route.fulfill({ status: 201, headers: CORS, json: { ok: true, reference: 'TE-TEST0001', message: 'Thank you. We will review your plan personally and send you a private quote. Nothing is charged.' } });
    }
    if (url.pathname === '/itinerary/save') { plan = request.postDataJSON().plan; return route.fulfill({ status: 201, headers: CORS, json: { ok: true, token: TOKEN, expiresAt: '2027-02-01T00:00:00Z' } }); }
    if (url.pathname.startsWith('/itinerary/saved/')) return route.fulfill({ headers: CORS, json: { ok: true, plan } });
    return route.abort();
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => {
    // Safari's test engine reports a request that is cut off when the page is left as a page error. Two kinds are
    // expected here and say nothing about the page:
    //  - a link's background preload (the same exception as check-airport-quick-picks-browser.mjs);
    //  - a request to an outside service (the booking Worker's promo or notice settings, say), which this check
    //    refuses on purpose in the route handler above.
    // A request to the Private Tours Worker is never ignored, and neither is any other error.
    const cutOff = / due to access control checks\.?$/.test(error.message);
    const preload = /index\.txt\?_rsc=/.test(error.message);
    const outside = !error.message.includes(localHost) && !error.message.includes('reimagined-octo-meme-tours.');
    if (cutOff && (preload || outside)) return;
    errors.push(error.message);
  });
  const value = (selector) => page.locator(selector).inputValue();
  const shot = (name, fullPage = false) => page.screenshot({ path: `${output}/${name}-${size}.png`, fullPage });
  const open = async (path) => { await page.goto(base + path); await page.waitForSelector('.pt-timeline'); };
  const submit = () => page.locator('#request button[type=submit]').click();
  const problem = (text) => page.locator('#request [role=alert]', { hasText: text }).waitFor();
  const save = async () => { await page.getByRole('button', { name: 'Save this plan (30 days)' }).click(); await page.getByRole('button', { name: 'Delete saved plan' }).waitFor(); };
  const reopen = async () => { await page.goto(`${base}${PLAN}?plan=${TOKEN}`); await page.getByText('Your saved plan has been restored.').waitFor(); };

  // 1. Same place, the ordinary day: nothing extra is asked.
  await open(`${PLAN}?tour=giants-causeway&gclid=example`);
  assert.equal(new URL(page.url()).search, '?gclid=example', 'the tour link is tidied away and advertising parameters stay');
  assert.equal(await value('#q'), '');
  assert.equal(await page.locator('.pt-flight').count(), 0);
  assert.equal(await page.locator('#dn').count(), 0);

  // 2. Land at Belfast International, tour, finish at a hotel.
  await page.fill('#d', '2027-06-10');
  await page.selectOption('#p', 'bfs');
  await page.fill('#arrival-n', 'zz123');
  await page.fill('#arrival-t', '09:00');
  await page.fill('#t', '08:30');
  await page.getByText('Your flight lands at 09:00, after your start time').waitFor();
  await page.getByRole('button', { name: 'Start at 09:45' }).click();
  assert.equal(await value('#t'), '09:45');
  await page.selectOption('#q', 'belfast-centre');
  await shot('planner-airport', true);

  // 3. Day settings survive moving round the tours pages. The flight number does not leave the page.
  await page.getByRole('navigation', { name: 'Private Tours' }).getByText('Places').click();
  await page.waitForURL('**/attractions/');
  assert.ok(!/ZZ123/i.test(await page.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage }))));
  await page.getByRole('navigation', { name: 'Private Tours' }).getByText('Plan your day').click();
  await page.waitForSelector('.pt-timeline');
  assert.deepEqual([await value('#p'), await value('#q'), await value('#t'), await value('#d'), await value('#arrival-t'), await value('#arrival-n')], ['bfs', 'belfast-centre', '09:45', '2027-06-10', '09:00', '']);

  // 4. The form asks for what is missing, keeps everything when a request fails, and thanks the customer once.
  await submit(); await problem('enter your name');
  await page.fill('#n', customer.name); await page.fill('#e', customer.email); await page.selectOption('#lg', '2');
  await submit(); await problem('address you finish at');
  await page.fill('#dn', OTHER_HOTEL);
  await submit(); await problem('your arriving flight number');
  await page.fill('#arrival-n', 'zz123');
  await submit(); await problem('tick the box');
  assert.equal(sent.length, 0);
  await page.locator('#request label.check input').last().check();
  answer = 'refuse'; await submit(); await problem('Please check: your arriving flight number.');
  answer = 'fail'; await submit(); await problem('nothing has been lost');
  assert.equal(await value('#n'), customer.name);
  answer = 'ok'; await submit(); await page.getByText('Reference TE-TEST0001').waitFor();
  const first = sent.at(-1);
  assert.deepEqual([first.pickupZoneId, first.dropoffZoneId, first.separateFinish, first.dropoffNote, first.luggage.large], ['bfs', 'belfast-centre', true, OTHER_HOTEL, 2]);
  assert.deepEqual(first.flights, { arrival: { number: 'ZZ123', time: '09:00' } });
  assert.ok(!/staging/i.test(await page.locator('.pt-ok').innerText()));
  // The customer must actually see the confirmation, not be left lower down the page.
  await page.waitForFunction(() => { const r = document.querySelector('.pt-ok').getBoundingClientRect(); return r.top >= 60 && r.top < innerHeight / 2; }, null, { timeout: 5000 });
  await shot('request-received');

  // 5. Changing the airport clears the old flight, at either end, including through "same as pick-up" and a cruise.
  await open(`${PLAN}?tour=belfast-city`);
  await page.selectOption('#p', 'bfs'); await page.selectOption('#q', '');
  await page.fill('#arrival-n', 'ZZ1'); await page.fill('#arrival-t', '07:00'); await page.fill('#departure-n', 'ZZ2'); await page.fill('#departure-t', '21:00');
  await page.selectOption('#p', 'bhd');
  for (const id of ['#arrival-n', '#arrival-t', '#departure-n', '#departure-t']) assert.equal(await value(id), '', `${id} cleared with the airport`);
  await page.fill('#arrival-n', 'ZZ3'); await page.fill('#arrival-t', '08:00');
  await page.selectOption('#q', 'bfs'); await page.fill('#departure-n', 'ZZ4'); await page.fill('#departure-t', '21:00');
  assert.equal(await value('#arrival-n'), 'ZZ3', 'the arrival is untouched when only the finish changes');
  await page.selectOption('#q', 'grand-central'); await page.selectOption('#q', 'bfs');
  assert.equal(await value('#departure-t'), '');
  const later = page.getByLabel('I don’t have flight details yet, or I’m not flying in');
  await later.check(); await later.uncheck();
  assert.deepEqual([await value('#arrival-n'), await value('#arrival-t')], ['', ''], 'details do not come back after "not yet"');
  await page.fill('#departure-t', '21:00');
  const cruiseTick = page.getByLabel('I am on a cruise and must be back for all-aboard');
  await cruiseTick.check(); await cruiseTick.uncheck();
  assert.equal(await value('#q'), 'bfs'); assert.equal(await value('#departure-t'), '');

  // 6. Hotel, tour, Belfast City Airport: the flight home is protected, and the plan reopens as it was.
  await page.selectOption('#p', 'belfast-centre'); await page.selectOption('#q', 'bhd'); await page.fill('#t', '09:30'); await page.fill('#d', '2027-06-10');
  await page.fill('#departure-n', 'ZZ5'); await page.fill('#departure-t', '15:00');
  await page.getByText(/2 hours before, plus 30 minutes for traffic/).waitFor();
  await page.fill('#departure-t', '21:00');
  await page.waitForFunction(() => !document.querySelector('.pt-status.blocked'));
  await save();
  assert.ok(!/ZZ5/.test(JSON.stringify(plan)));
  await page.selectOption('#q', '');
  await reopen();
  assert.deepEqual([await value('#q'), await value('#departure-t'), await value('#departure-n')], ['bhd', '21:00', '']);
  await page.getByText('add your flight number again').waitFor();
  await page.selectOption('#q', 'bfs');
  assert.equal(await value('#departure-t'), '', 'a reopened flight time does not move to the other airport');

  // 7. Two different hotels in the same area stay two places: on screen, saved, reopened and sent.
  await page.selectOption('#q', 'belfast-centre');
  await page.locator('.pt-route', { hasText: 'a different address' }).waitFor();
  await page.fill('#pn', customer.address); await page.fill('#dn', OTHER_HOTEL);
  await save();
  assert.equal(plan.separateFinish, true); assert.ok(!JSON.stringify(plan).includes('Example'));
  await reopen();
  assert.equal(await value('#q'), 'belfast-centre');
  await page.fill('#n', customer.name); await page.fill('#e', customer.email); await page.fill('#pn', customer.address); await page.fill('#dn', OTHER_HOTEL);
  await page.locator('#request label.check input').last().check();
  await submit();
  await page.locator('.pt-ok', { hasText: 'a different address' }).waitFor();
  assert.deepEqual([sent.at(-1).separateFinish, sent.at(-1).dropoffNote], [true, OTHER_HOTEL]);
  // Moving the start into the chosen finish area keeps the separate address; an address is not reused for another area.
  await open(`${PLAN}?tour=belfast-city`);
  await page.selectOption('#p', 'grand-central'); await page.selectOption('#q', 'belfast-centre'); await page.fill('#dn', OTHER_HOTEL);
  await page.selectOption('#p', 'belfast-centre');
  assert.equal(await value('#q'), 'belfast-centre');
  await page.selectOption('#q', 'greater-belfast');
  assert.equal(await value('#dn'), '');
  // Same place stays the same place, and plans saved before this change still open that way.
  await page.selectOption('#q', ''); await save(); assert.equal(plan.separateFinish, false);
  await reopen(); assert.equal(await value('#q'), '');
  for (const key of ['separateFinish', 'dropoffZoneId', 'flightTimes', 'cruise']) delete plan[key];
  await reopen(); assert.equal(await value('#q'), '');

  // 8. A cruise day always finishes at the ship.
  await open(`${PLAN}?tour=cruise-causeway`);
  assert.ok(await page.locator('#q').isDisabled()); assert.equal(await value('#p'), 'belfast-harbour');
  await page.fill('#cs', 'Example Ship'); await page.getByLabel('These times come from my cruise line').check();
  await page.getByText(/Latest safe return/).waitFor();
  await shot('planner-cruise', true);

  // 9. Every tours page: main-site header and footer, one heading, no sideways scroll, comfortable tap targets.
  for (const path of PAGES) {
    await page.goto(base + path); await page.waitForTimeout(200);
    const seen = await page.evaluate(() => ({
      sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      home: Boolean(document.querySelector('header[data-site-header] a[href="/"]')), footer: Boolean(document.querySelector('footer')), headings: document.querySelectorAll('h1').length,
      small: [...document.querySelectorAll('.pt-top a, .pt-btn, .th-btn')].filter((el) => el.offsetParent && el.getBoundingClientRect().height < 43.5).length,
      clipped: [...document.querySelectorAll('.pt-top a')].filter((el) => el.scrollWidth > el.clientWidth + 1).length,
    }));
    assert.deepEqual(seen, { sideways: Math.min(seen.sideways, 0), home: true, footer: true, headings: 1, small: 0, clipped: 0 }, path);
    if (path.startsWith('/private-tours/')) await page.getByRole('link', { name: 'Main website' }).first().waitFor();
    if (['/tours/', '/private-tours/', PLAN, '/private-tours/giants-causeway/'].includes(path)) await shot(path.replaceAll('/', '-').replace(/^-|-$/g, ''));
  }
  // Both ways forward are on the first screen of the Tours page.
  await page.goto(`${base}/tours/`);
  for (const name of ['Choose your tour', 'Build your own tour']) {
    const box = await page.locator('.th-hero').getByRole('link', { name }).boundingBox();
    assert.ok(box && box.y + box.height <= height, `${name} is on the first screen`);
  }
  assert.equal(await page.locator('#th-title').evaluate((el) => getComputedStyle(el).webkitTextFillColor), 'rgb(255, 255, 255)');

  // 10. Dublin is by request only: never in the planner, and its links open the existing message form.
  const form = page.locator('#message form');
  assert.ok(!(await form.isVisible()));
  const ask = page.locator('.th-dublin').getByRole('link', { name: 'Send us a message' });
  const formShown = async () => {
    await form.waitFor({ state: 'visible' });
    await page.waitForFunction(() => { const t = document.querySelector('#message summary').getBoundingClientRect().top; const h = document.querySelector('[data-site-header]').getBoundingClientRect().bottom; return t >= h - 1 && t < innerHeight * 0.6; }, null, { timeout: 5000 });
  };
  await ask.scrollIntoViewIfNeeded(); await shot('dublin-by-request');
  await ask.click(); await formShown();
  await page.locator('#message summary').click(); assert.ok(!(await form.isVisible()));
  await ask.click(); await formShown();
  await open(`${PLAN}?tour=belfast-city`);
  assert.equal(await page.getByRole('link', { name: 'send us a message' }).count(), 0, 'not shown to a cruise guest');
  await cruiseTick.uncheck();
  await page.selectOption('#p', 'belfast-centre');
  assert.ok(!/dublin/i.test((await page.locator('#p option, #q option').allInnerTexts()).join(' ')));
  await page.getByRole('link', { name: 'send us a message' }).click();
  await page.waitForURL('**/tours/#message'); await formShown();
  await shot('message-form');
  assert.deepEqual(errors, []);
  await context.close();
  console.log(`${engine} ${size} (${width}px): passed, ${sent.length} requests answered locally`);
}

try {
  for (const size of Object.keys(SIZES)) await run(size);
} finally {
  await browser.close();
}
console.log('Private Tours browser check passed.');
