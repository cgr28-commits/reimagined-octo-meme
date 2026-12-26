/**
 * INVESTIGATION ONLY. Not a check, not for main, never to be merged.
 * (Owner, 26 Dec 2026: "investigate the Safari failures separately without weakening any tests".)
 *
 * "Homepage booking review" fails now and then in Safari's test browser (WebKit) in two ways:
 *   1. an address is typed and its suggestion never appears (30-second stall, desktop width);
 *   2. the next page will not open ("WebKit encountered an internal error", or a navigation timeout).
 * This script repeats the steps that fail, the way scripts/check-airport-quick-picks-browser.mjs takes
 * them, and prints what happened inside the page each time. It asserts nothing and always exits 0.
 *
 * Every request that is not for the local server is answered here or refused, so nothing live is
 * contacted and no booking, payment or message can be made. The address is a made-up one.
 *
 *   TEST_BASE_URL=http://127.0.0.1:3000 PLAYWRIGHT_BROWSER=webkit node --import tsx scripts/diagnose-safari-failures.mjs
 * Options (environment): ADDRESS_ROUNDS (default 40), NAVIGATIONS (default 300), DIAGNOSE_PARTS (default "1,2").
 */
import { chromium, webkit } from 'playwright';
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from '../shared/owner-pricing-config';
import { skipCookieConsent, COOKIE_CONSENT_KEY } from './playwright-cookie-consent.mjs';

const base = (process.env.TEST_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const engine = process.env.PLAYWRIGHT_BROWSER || 'webkit';
const ADDRESS_ROUNDS = Number(process.env.ADDRESS_ROUNDS || 40);
const NAVIGATIONS = Number(process.env.NAVIGATIONS || 300);
const PARTS = (process.env.DIAGNOSE_PARTS || '1,2').split(',');
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };

// The same thirteen pages the check opens one after another in one tab.
const PAGES_WITHOUT_BUTTONS = [
  '/events/', '/belfast-grand-central-station-taxi/', '/belfast-cruise-terminal-transfers/', '/long-distance-transfers/',
  '/transfers/belfast-to-derry/', '/transfers/belfast-to-dublin-city/', '/transfers/dublin-to-belfast/',
  '/transfers/belfast-dublin-christmas-taxi/', '/transfers/belfast-to-cork/', '/transfers/cork-to-belfast/',
  '/transfers/hen-party-transport-belfast/', '/transfers/stag-party-transport-belfast/', '/transfers/private-group-transfers-belfast/',
];
// The pages on which the address step has stalled (the check's Derry service-area and no-pre-fill scenarios).
const ADDRESS_PAGES = ['/', '/locations/newry-airport-taxis/', '/transfers/belfast-to-dublin-airport/', '/transfers/dublin-airport-to-belfast/'];
const ADDRESS = '1 Example Street, Enniskillen, BT74 1AA, UK';
const START = '1 Example Street';

const settings = defaultOwnerPricingSettings();
settings.night = { ...settings.night, enabled: true, surchargeRate: 0.1 };
const pricingConfig = toPublicOwnerPricingConfig(settings);

const say = (...parts) => console.log(parts.join(' '));

/** Same browser context and the same answers for outside requests as the check; also notes each address lookup. */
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
  const seen = { lookups: [], refused: new Set(), started: Date.now() };
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === new URL(base).origin) return route.continue();
    const json = (body) => route.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
    if (url.pathname.includes('/route/v1/driving')) {
      return json({ code: 'Ok', routes: [{ distance: 26000, duration: 1800, geometry: { coordinates: [[-6.0444, 54.5162], [-6.2158, 54.6575]], type: 'LineString' } }] });
    }
    if (url.pathname.endsWith('/addresses')) {
      seen.lookups.push(Date.now() - seen.started);
      if (url.searchParams.has('id')) return json({ placeId: 'test-fictional-address', address: ADDRESS, formattedAddress: ADDRESS, lat: 54.3438, lng: -7.6315, countryCode: 'GB', postalCode: 'BT74 1AA' });
      const [mainText, ...rest] = ADDRESS.split(', ');
      return json({ suggestions: [{ id: 'test-fictional-address', label: ADDRESS, mainText, secondaryText: rest.join(', ') }] });
    }
    if (url.pathname === '/pricing/public') return json({ ok: true, config: pricingConfig });
    if (url.pathname === '/quote/availability') return json({ blocked: false, available: true, alternativeTimes: [] });
    seen.refused.add(url.host);
    return route.abort();
  });
  return { context, seen };
}

const hydrated = () => {
  const button = document.querySelector('#quote [data-get-fixed-price]');
  return Boolean(button && Object.keys(button).some((key) => key.startsWith('__reactProps$')));
};

/** The check's own open(): returns whether the first try to open the page failed and was repeated. */
async function open(page, pagePath) {
  await page.mouse.move(0, 0);
  let retried = false;
  const go = () => page.goto(base + pagePath, { waitUntil: 'load' });
  await go().catch((error) => {
    if (!/WebKit encountered an internal error/.test(error.message)) throw error;
    retried = true;
    return page.waitForTimeout(500).then(go);
  });
  await page.locator('#quote-section-passengers').first().waitFor();
  await page.waitForFunction(hydrated);
  await page.evaluate(() => document.fonts.ready);
  return retried;
}

/** Runs in the page before any of its scripts: a diary of everything that could cancel an address search. */
function diary({ consentKey, earliest, fieldId, text }) {
  const log = (window.__diary = []);
  // Chrome's engine starts a stack with an "Error" line; Safari's does not. Either way the first frame is this diary's own.
  const short = (stack) => {
    const lines = (stack || '').split('\n');
    if (/^Error/.test(lines[0] || '')) lines.shift();
    return lines.slice(1, 5).map((l) => l.trim().replace(/^at /, '').replace(/\(?https?:\/\/[^/]+\/_next\/static\/chunks\//, '(').replace(/@https?:\/\/[^/]+\/_next\/static\/chunks\//, '@').slice(0, 46)).join(' < ');
  };
  const note = (window.__note = (kind, extra = '') => { if (log.length < 140) log.push(`${Math.round(performance.now())} ${kind} ${extra}`.trim()); });
  const what = (t) => {
    if (!t || !t.tagName) return String(t && t.nodeName ? t.nodeName : t);
    const where = t.closest('[role="dialog"]') ? ' in a dialog' : t.closest('header') ? ' in the header' : t.closest('form') ? ' in the form' : t.closest('footer') ? ' in the footer' : '';
    return `${t.tagName}${t.id ? '#' + t.id : ''} "${(t.innerText || t.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 28)}"${where}`;
  };
  const realSet = window.setTimeout.bind(window);
  const realClear = window.clearTimeout.bind(window);
  const debounces = new Set();
  window.setTimeout = (fn, ms, ...rest) => {
    const id = realSet(fn, ms, ...rest);
    if (ms === 220) { debounces.add(id); note('search timer set (220 ms)'); realSet(() => { if (debounces.delete(id)) note('search timer ran'); }, 221); }
    return id;
  };
  window.clearTimeout = (id) => { if (debounces.delete(id)) note('SEARCH TIMER CANCELLED by', short(new Error().stack)); return realClear(id); };
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = String(input && input.url ? input.url : input);
    if (!/\/addresses(\?|$)/.test(url)) return realFetch(input, init);
    if (init && init.signal) { try { init.signal.addEventListener('abort', () => note('LOOKUP ABORTED by', short(new Error().stack))); } catch { /* ignore */ } }
    note('lookup asked for', url.replace(/^https?:\/\/[^/]+/, '').slice(0, 60));
    return realFetch(input, init).then((r) => { note('lookup answered', String(r.status)); return r; }, (e) => { note('LOOKUP FAILED', String(e && e.name)); throw e; });
  };
  document.addEventListener('focusin', (e) => note('focus to', `${what(e.target)} | by ${short(new Error().stack)}`), true);
  const realFocus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function focus(...args) { note('focus() called on', `${what(this)} | page has focus: ${document.hasFocus()} | by ${short(new Error().stack)}`); return realFocus.apply(this, args); };
  const realBlur = HTMLElement.prototype.blur;
  HTMLElement.prototype.blur = function blur(...args) { note('blur() called on', `${what(this)} | by ${short(new Error().stack)}`); return realBlur.apply(this, args); };
  document.addEventListener('focusout', (e) => note('focus left', what(e.target)), true);
  document.addEventListener('mousedown', (e) => note('mousedown on', what(e.target)), true);
  document.addEventListener('touchstart', (e) => note('touchstart on', what(e.target)), true);
  const reactKey = (el) => Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  let firstBox = null;
  const watchBox = () => {
    const el = document.getElementById(fieldId);
    if (el && !firstBox) { firstBox = el; note('address box first seen'); }
    else if (firstBox && el !== firstBox) { note(el ? 'ADDRESS BOX REPLACED by a new element' : 'ADDRESS BOX GONE'); firstBox = el; }
    else if (firstBox && !firstBox.isConnected) note('address box detached');
  };
  new MutationObserver(watchBox).observe(document, { childList: true, subtree: true });
  window.__facts = () => {
    const el = document.getElementById(fieldId);
    const key = el && reactKey(el);
    const dialogs = [...document.querySelectorAll('[role="dialog"], dialog[open]')].filter((d) => d.getClientRects().length).map((d) => (d.getAttribute('aria-label') || d.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 50));
    const list = [...document.querySelectorAll('[role="listbox"] [role="option"]')].map((o) => o.innerText.trim().replace(/\s+/g, ' ').slice(0, 50));
    const rect = el ? el.getBoundingClientRect() : null;
    const top = rect ? document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) : null;
    return {
      boxShows: el ? el.value : '(no box)', reactHolds: key ? el[key].value : '(React does not know the box)',
      active: what(document.activeElement), pageHasFocus: document.hasFocus(), consent: (() => { try { return localStorage.getItem(consentKey); } catch (e) { return 'storage error: ' + e.name; } })(),
      dialogs, options: list, onTop: top === el ? 'the box itself' : what(top), log,
    };
  };
  if (earliest) {
    // Types at the first moment React knows the box, between its start-up time slices.
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    let done = false;
    const fire = () => {
      const el = document.getElementById(fieldId);
      if (!el || done || !reactKey(el)) return false;
      done = true;
      note('TYPING AT THE FIRST MOMENT');
      el.focus();
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      note('typed; React holds', JSON.stringify(el[reactKey(el)].value));
      return true;
    };
    const chan = new MessageChannel();
    chan.port1.onmessage = () => { if (!fire()) chan.port2.postMessage(0); };
    chan.port2.postMessage(0);
  }
}

let printedLogs = 0;
/** One go at the failing step: open the page as the check does, type the address, wait for the suggestion. */
async function addressTrial(browser, viewport, pagePath, variant, label) {
  const fieldId = pagePath === '/transfers/dublin-airport-to-belfast/' ? 'dropoff' : 'pickup';
  const { context, seen } = await newContext(browser, viewport);
  await context.addInitScript(diary, { consentKey: COOKIE_CONSENT_KEY, earliest: variant === 'earliest', fieldId, text: START });
  const page = await context.newPage();
  const started = Date.now();
  let line;
  try {
    const retried = await open(page, pagePath);
    const openMs = Date.now() - started;
    if (variant !== 'earliest') {
      await page.evaluate(() => window.__note('THE CHECK TYPES NOW', `page has focus: ${document.hasFocus()}; focus on ${document.activeElement ? document.activeElement.tagName : 'nothing'}`));
      await page.locator(`#${fieldId}`).fill(START);
    }
    const appeared = await page.getByRole('button', { name: /1 Example Street/ }).first().waitFor({ timeout: 6000 }).then(() => true, () => false);
    const facts = await page.evaluate(() => window.__facts());
    const cancels = facts.log.filter((l) => /CANCELLED|ABORTED|FAILED|REPLACED|GONE/.test(l)).length;
    const awayFocus = facts.log.filter((l) => / focus to /.test(` ${l}`) && !new RegExp(`#${fieldId}\\b`).test(l)).length;
    line = `TRIAL ${label} ${engine} ${viewport.width}px ${pagePath} ${variant}: ${appeared ? 'suggestion shown' : 'NO SUGGESTION'} | open ${openMs} ms${retried ? ' (page opened at the second try)' : ''} | lookups seen here ${seen.lookups.length} | cancels ${cancels} | focus elsewhere ${awayFocus}`;
    say(line);
    const interesting = !appeared || cancels > 0 || awayFocus > 0 || retried;
    if (interesting && printedLogs < 40) {
      printedLogs += 1;
      say(`   facts: box shows ${JSON.stringify(facts.boxShows)}; React holds ${JSON.stringify(facts.reactHolds)}; focus on ${facts.active} (page has focus: ${facts.pageHasFocus}); consent ${JSON.stringify(facts.consent)}; dialogs ${JSON.stringify(facts.dialogs)}; options ${JSON.stringify(facts.options)}; on top of the box: ${facts.onTop}; lookups at ${JSON.stringify(seen.lookups)} ms`);
      for (const entry of facts.log) say(`   | ${entry.slice(0, 250)}`);
    }
    await context.close();
    return { appeared, cancels, awayFocus, retried };
  } catch (error) {
    say(`TRIAL ${label} ${engine} ${viewport.width}px ${pagePath} ${variant}: ERROR ${String(error.message).split('\n')[0].slice(0, 160)}`);
    await context.close().catch(() => {});
    return { error: true };
  }
}

/** What the check does just before its journeys: thirteen pages one after another in one tab, then the tab is closed. */
async function burst(browser, viewport) {
  const { context } = await newContext(browser, viewport);
  const page = await context.newPage();
  let failed = 0;
  for (const pagePath of PAGES_WITHOUT_BUTTONS) {
    try { await open(page, pagePath); } catch { failed += 1; }
  }
  await context.close().catch(() => {});
  return failed;
}

async function partOne() {
  say(`\n===== PART 1: the address step (${engine}), ${ADDRESS_ROUNDS} rounds, a fresh browser each round =====`);
  const tally = {};
  const count = (key, result) => {
    const t = (tally[key] ||= { trials: 0, shown: 0, none: 0, errors: 0, cancels: 0, awayFocus: 0 });
    t.trials += 1;
    if (result.error) t.errors += 1; else if (result.appeared) t.shown += 1; else t.none += 1;
    if (result.cancels) t.cancels += 1;
    if (result.awayFocus) t.awayFocus += 1;
  };
  for (let round = 1; round <= ADDRESS_ROUNDS; round += 1) {
    const browser = await ({ chromium, webkit }[engine]).launch();
    try {
      // Odd rounds start cold; even rounds first do what the check does before its journeys.
      const after = round % 2 === 0;
      if (after) { const failed = await burst(browser, DESKTOP); if (failed) say(`round ${round}: a page in the thirteen-page run would not open`); }
      const cond = after ? 'after-13-pages' : 'cold';
      for (const pagePath of ADDRESS_PAGES) count(`1280 as-the-check ${cond}`, await addressTrial(browser, DESKTOP, pagePath, 'as-the-check', `r${round} ${cond}`));
      if (round % 3 === 0) {
        count('1280 earliest', await addressTrial(browser, DESKTOP, '/', 'earliest', `r${round}`));
        count('390 as-the-check', await addressTrial(browser, PHONE, '/', 'as-the-check', `r${round}`));
        count('390 earliest', await addressTrial(browser, PHONE, '/', 'earliest', `r${round}`));
      }
    } finally {
      await browser.close().catch(() => {});
    }
  }
  say(`\n----- PART 1 totals (${engine}) -----`);
  for (const [key, t] of Object.entries(tally)) say(`TOTAL ${key}: ${t.trials} trials, suggestion shown ${t.shown}, NO suggestion ${t.none}, errors ${t.errors}; with a cancel ${t.cancels}; with focus going elsewhere ${t.awayFocus}`);
}

/** Lets a caller wait until a tab has stopped fetching. */
function requestWatch(page) {
  const open = new Set();
  let last = Date.now();
  const touch = () => { last = Date.now(); };
  page.on('request', (r) => { open.add(r); touch(); });
  const done = (r) => { open.delete(r); touch(); };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  return {
    inFlight: () => open.size,
    sinceLast: () => Date.now() - last,
    quiet: async (quietMs = 300, limitMs = 8000) => {
      const from = Date.now();
      while (Date.now() - from < limitMs) {
        if (open.size === 0 && Date.now() - last >= quietMs) return true;
        await new Promise((r) => setTimeout(r, 40));
      }
      return false;
    },
  };
}

async function navigationArm(browser, name, total, { settle = false, commitOnly = false } = {}) {
  let { context } = await newContext(browser, DESKTOP);
  let page = await context.newPage();
  let watch = requestWatch(page);
  const pages = [...PAGES_WITHOUT_BUTTONS, '/', '/airports/', '/locations/'];
  const out = { ok: 0, internalError: 0, timeout: 0, neverInteractive: 0, other: 0, notQuiet: 0 };
  const from = Date.now();
  for (let i = 0; i < total; i += 1) {
    const target = pages[i % pages.length];
    if (settle && !(await watch.quiet())) out.notQuiet += 1;
    const inFlight = watch.inFlight();
    const sinceLast = watch.sinceLast();
    const t = Date.now();
    let stage = 'opening';
    try {
      await page.goto(base + target, { waitUntil: commitOnly ? 'commit' : 'load', timeout: 15000 });
      if (commitOnly) await page.waitForTimeout(120);
      else {
        stage = 'waiting for the page to come alive';
        await page.locator('#quote-section-passengers').first().waitFor({ timeout: 15000 });
        await page.waitForFunction(hydrated, null, { timeout: 15000 });
        await page.evaluate(() => document.fonts.ready);
      }
      out.ok += 1;
    } catch (error) {
      const message = String(error.message).split('\n')[0];
      const kind = /internal error/.test(message) ? 'internalError' : /Timeout/.test(message) ? (stage === 'opening' ? 'timeout' : 'neverInteractive') : 'other';
      out[kind] += 1;
      say(`NAV ${name} #${i + 1} ${target}: ${kind} while ${stage} after ${Date.now() - t} ms | requests in flight when leaving ${inFlight}, last request activity ${sinceLast} ms before | ${message.slice(0, 110)}`);
      // A fresh tab, so one failure does not spoil the rest of the arm.
      await context.close().catch(() => {});
      ({ context } = await newContext(browser, DESKTOP));
      page = await context.newPage();
      watch = requestWatch(page);
    }
  }
  await context.close().catch(() => {});
  say(`TOTAL NAV ${name}: ${total} page opens in ${Math.round((Date.now() - from) / 1000)} s: ok ${out.ok}, internal error ${out.internalError}, timeout opening ${out.timeout}, opened but never came alive ${out.neverInteractive}, other ${out.other}${settle ? `; still fetching after 8 s ${out.notQuiet}` : ''}`);
}

async function partTwo() {
  say(`\n===== PART 2: opening page after page in one tab (${engine}, 1280px) =====`);
  for (const [name, total, options] of [
    ['as-the-checks-do', NAVIGATIONS, {}],
    ['only-after-the-last-page-is-quiet', NAVIGATIONS, { settle: true }],
    ['as-the-checks-do-again', NAVIGATIONS, {}],
    ['leaving-at-once', Math.round(NAVIGATIONS / 2), { commitOnly: true }],
  ]) {
    const browser = await ({ chromium, webkit }[engine]).launch();
    try { await navigationArm(browser, name, total, options); } catch (error) { say(`NAV ${name}: arm stopped: ${String(error.message).split('\n')[0].slice(0, 160)}`); } finally { await browser.close().catch(() => {}); }
  }
}

say(`Safari failures: investigation run. Engine ${engine}, base ${base}, started ${new Date().toISOString()}`);
try { if (PARTS.includes('1')) await partOne(); } catch (error) { say(`PART 1 stopped: ${String(error.stack || error).slice(0, 400)}`); }
try { if (PARTS.includes('2')) await partTwo(); } catch (error) { say(`PART 2 stopped: ${String(error.stack || error).slice(0, 400)}`); }
say(`finished ${new Date().toISOString()}`);
process.exit(0);
