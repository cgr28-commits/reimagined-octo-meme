/**
 * An address typed in a quote form's first moments still gets its suggestions (26 Dec 2026).
 *
 * When a page with a quote form opens, React first makes the form live, the browser paints, and only then
 * do the form's start-up effects run. One of the address box's start-up effects used to cancel any address
 * search already under way, so an address typed in that short gap got no suggestions until another key was
 * pressed. Safari's test browser landed in the gap now and then, which showed in "Homepage booking review"
 * as an address step that waited 30 seconds for a suggestion that never came.
 *
 * This check makes that order happen on purpose, in a real browser and with real typing:
 *   1. the moment React makes the address box live, React's messages to itself to carry on are kept back,
 *      so the form's start-up effects cannot run yet;
 *   2. the address is typed with Playwright's fill, exactly as the other browser checks type it;
 *   3. React is let carry on.
 * It then proves two things: that the typing really was handled before the start-up effects ran (if that
 * order cannot be produced the check has tested nothing, so it fails and says so), and that the suggestion
 * for the typed address appears and can be chosen.
 *
 * Run against a locally served static export (GITHUB_PAGES=true npm run build, then serve out/):
 *   TEST_BASE_URL=http://127.0.0.1:3000 node --import tsx scripts/check-address-early-typing-browser.mjs
 * Options (environment):
 *   PLAYWRIGHT_BROWSER=chromium|webkit   engine (default chromium)
 *
 * Every request that is not for the local server is answered here or refused, so nothing live is contacted
 * and no booking, payment or message can be made. The address is a made-up one.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium, webkit } from 'playwright';
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from '../shared/owner-pricing-config';
import { fictionalCustomer } from './fixtures/fictional-customers';
import { skipCookieConsent } from './playwright-cookie-consent.mjs';

const base = (process.env.TEST_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const engine = process.env.PLAYWRIGHT_BROWSER || 'chromium';
const output = `test-results/address-early-typing/${engine}`;
await fs.mkdir(output, { recursive: true });

const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
// The homepage, and the kinds of page on which the address step has stalled in Safari's test browser.
const SCENARIOS = [
  { name: 'homepage on a desktop', path: '/', field: 'pickup', viewport: DESKTOP },
  { name: 'homepage on a phone', path: '/', field: 'pickup', viewport: PHONE },
  { name: 'town page on a desktop', path: '/locations/newry-airport-taxis/', field: 'pickup', viewport: DESKTOP },
  { name: 'route page from an airport on a desktop (the address is the drop-off)', path: '/transfers/dublin-airport-to-belfast/', field: 'dropoff', viewport: DESKTOP },
];
// How often the check may set the order up again when the browser did not produce it. The proof itself
// (the suggestion appears) is never tried twice: once the order has been produced, its result stands.
const SET_UP_TRIES = 3;

// A made-up customer address (scripts/fixtures/fictional-customers.ts), answered by this check.
const customer = fictionalCustomer(0);
const ADDRESS = `${customer.address}, UK`;
const ADDRESS_ID = 'test-fictional-address';
const ADDRESS_START = ADDRESS.split(',')[0];
const suggestionName = new RegExp(ADDRESS_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

const settings = defaultOwnerPricingSettings();
// Invented settings, the same as the other quote form browser checks use.
settings.night = { ...settings.night, enabled: true, surchargeRate: 0.1 };
const pricingConfig = toPublicOwnerPricingConfig(settings);

const results = [];
const pass = (label) => { results.push(label); console.log('PASS', label); };

async function newContext(browser, viewport) {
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
  const traffic = { lookups: 0, writes: [], refused: new Set() };
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === new URL(base).origin) return route.continue();
    const json = (body) => route.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
    if (url.pathname.includes('/route/v1/driving')) {
      return json({ code: 'Ok', routes: [{ distance: 26000, duration: 1800, geometry: { coordinates: [[-6.0444, 54.5162], [-6.2158, 54.6575]], type: 'LineString' } }] });
    }
    if (url.pathname.endsWith('/addresses')) {
      if (url.searchParams.has('id')) return json({ placeId: ADDRESS_ID, address: ADDRESS, formattedAddress: ADDRESS, lat: 54.5162, lng: -6.0444, countryCode: 'GB', postalCode: 'BT28 1AA' });
      traffic.lookups += 1;
      const [mainText, ...rest] = ADDRESS.split(', ');
      return json({ suggestions: [{ id: ADDRESS_ID, label: ADDRESS, mainText, secondaryText: rest.join(', ') }] });
    }
    if (url.pathname === '/pricing/public') return json({ ok: true, config: pricingConfig });
    if (url.pathname === '/quote/availability') return json({ blocked: false, available: true, alternativeTimes: [] });
    if (request.method() !== 'GET' && /checkout|bookings|payment|short-notice|saved-quote|enquir/i.test(url.pathname)) traffic.writes.push(`${request.method()} ${url.pathname}`);
    traffic.refused.add(url.host);
    return route.abort();
  });
  return { context, traffic };
}

/**
 * Runs in the page before any of the page's own scripts. When React makes the address box live it tells
 * the check to type, and keeps React from carrying on until that typing has been handled.
 */
function holdReactWhenTheBoxGoesLive(fieldId) {
  const reactKnows = (el) => Boolean(el && Object.keys(el).some((key) => key.startsWith('__reactProps$')));
  const seen = (window.__earlyTyping = { order: [], holding: false });

  // React only goes straight on to the start-up effects while its time slice lasts. Moving its clock on at
  // the right moment makes it hand back to the browser first, as it does whenever the browser is busy.
  const realNow = performance.now.bind(performance);
  let moved = 0;
  performance.now = () => realNow() + moved;

  // React asks itself to carry on by posting a message. While the check is holding, those messages wait here.
  const RealChannel = window.MessageChannel;
  const waiting = [];
  window.MessageChannel = function MessageChannel() {
    const channel = new RealChannel();
    for (const port of [channel.port1, channel.port2]) {
      const post = port.postMessage.bind(port);
      port.postMessage = (...args) => { if (seen.holding) waiting.push(() => post(...args)); else post(...args); };
    }
    return channel;
  };
  const letGo = (why) => {
    if (!seen.holding) return;
    seen.holding = false;
    seen.order.push(why);
    for (const send of waiting.splice(0)) send();
  };

  // React reports every commit, and every time a commit's effects have run, to this hook (it is the one
  // React's own developer tools use).
  let waitingForTheBox = true;
  const hook = {
    renderers: new Map(),
    supportsFiber: true,
    isDisabled: false,
    inject(renderer) { const id = hook.renderers.size + 1; hook.renderers.set(id, renderer); return id; },
    checkDCE() {},
    onScheduleFiberRoot() {},
    onCommitFiberUnmount() {},
    setStrictMode() {},
    onCommitFiberRoot() {
      if (!waitingForTheBox || !reactKnows(document.getElementById(fieldId))) return;
      waitingForTheBox = false;
      seen.order.push('the address box went live');
      moved += 50;
      seen.holding = true;
      setTimeout(() => letGo('let go (nothing was typed in time)'), 5000);
      window.__theBoxIsLive();
    },
    onPostCommitFiberRoot() {
      if (!waitingForTheBox && !seen.order.includes('the start-up effects ran')) seen.order.push('the start-up effects ran');
    },
  };
  Object.defineProperty(window, '__REACT_DEVTOOLS_GLOBAL_HOOK__', { value: hook, configurable: true, writable: true });

  document.addEventListener('input', (event) => {
    if (!event.target || event.target.id !== fieldId) return;
    if (!seen.order.includes('the typing arrived')) seen.order.push('the typing arrived');
    // A later task than the typing itself: by then the page has handled it.
    setTimeout(() => letGo('let go (the typing has been handled)'), 0);
  }, true);
}

/** One go at setting the order up. Returns what happened, for the caller to judge. */
async function typeInTheGap(browser, scenario) {
  const { context, traffic } = await newContext(browser, scenario.viewport);
  await context.addInitScript(holdReactWhenTheBoxGoesLive, scenario.field);
  const page = await context.newPage();
  const box = page.locator(`#${scenario.field}`);
  let typing = null;
  await page.exposeBinding('__theBoxIsLive', () => {
    typing = box.fill(ADDRESS_START).then(() => null, (error) => error);
  });
  await page.goto(base + scenario.path, { waitUntil: 'load' });
  const until = Date.now() + 15000;
  while (!typing && Date.now() < until) await page.waitForTimeout(25);
  const typingError = typing ? await typing : new Error('React never reported the address box going live');
  const order = await page.evaluate(() => (window.__earlyTyping ? window.__earlyTyping.order : []));
  const live = order.indexOf('the address box went live');
  const typed = order.indexOf('the typing arrived');
  const effects = order.indexOf('the start-up effects ran');
  const inTheGap = !typingError && live === 0 && typed > live && (effects === -1 || effects > typed);
  return { context, traffic, page, box, order, inTheGap, typingError };
}

const browser = await ({ chromium, webkit }[engine] ?? chromium).launch();
try {
  for (const scenario of SCENARIOS) {
    const where = `${engine} ${scenario.viewport.width}px ${scenario.path}`;
    let go = null;
    const orders = [];
    for (let tries = 1; tries <= SET_UP_TRIES && !(go && go.inTheGap); tries += 1) {
      if (go) await go.context.close();
      go = await typeInTheGap(browser, scenario);
      orders.push(go.typingError ? `${go.order.join(' > ') || 'nothing seen'} (${String(go.typingError.message).split('\n')[0]})` : go.order.join(' > '));
    }
    try {
      assert.ok(
        go.inTheGap,
        `${where}: the check could not get the address typed between the box going live and its start-up effects, so it has proved nothing. ` +
          `What happened in each of its ${orders.length} tries: ${orders.map((o, i) => `[${i + 1}] ${o}`).join('; ')}. ` +
          'If React or the page has changed how it starts up, this check needs to be brought up to date; it must not be skipped.',
      );
      const suggestion = page => page.getByRole('button', { name: suggestionName }).first();
      const appeared = await suggestion(go.page).waitFor({ timeout: 10000 }).then(() => true, () => false);
      assert.ok(appeared, `${where}: an address typed in the form's first moments gets its suggestion (typed "${ADDRESS_START}", no suggestion in 10 seconds; address lookups asked for: ${go.traffic.lookups})`);
      assert.equal(await go.box.inputValue(), ADDRESS_START, `${where}: the typed address is still in the box`);
      await suggestion(go.page).click();
      await assert.doesNotReject(
        go.page.waitForFunction(([id, begins]) => document.getElementById(id)?.value.startsWith(begins), [scenario.field, ADDRESS_START]),
        `${where}: the suggestion can be chosen`,
      );
      assert.deepEqual(go.traffic.writes, [], `${where}: nothing is sent anywhere`);
    } catch (error) {
      const file = `${output}/FAILED-${scenario.viewport.width}-${scenario.path.split('/').filter(Boolean).join('_') || 'home'}.png`;
      await go.page.screenshot({ path: file, fullPage: true }).catch(() => {});
      console.error(`FAIL ${where} (screenshot: ${file})`);
      throw error;
    } finally {
      await go.context.close().catch(() => {});
    }
    pass(`${where}: ${scenario.name}: typed before the form's start-up effects (set up at try ${orders.length} of ${SET_UP_TRIES}), the suggestion appears and can be chosen`);
  }
} finally {
  await fs.writeFile(`${output}/results.json`, JSON.stringify(results, null, 2));
  await browser.close();
}
console.log(`\nAddress early-typing browser checks passed (${engine}): ${results.length} scenarios.`);
