/**
 * INVESTIGATION ONLY. Not a check, not for main, never to be merged.
 * (Owner, 26 Dec 2026: "investigate the Safari failures separately without weakening any tests".)
 *
 * Second run. The first run (26 Dec 2026, 08:10 UK) showed:
 *   - the address step: 199 of 199 tries got their suggestion, but twice the search set by the typing
 *     was cancelled 3 ms later by the address box's own start-up effect, and the suggestion only came
 *     because a focus event that React had kept back was replayed afterwards;
 *   - opening pages: 6 of 600 opens failed when the next page was opened the way the checks do it, and
 *     0 of 300 when the test first waited for the page it was leaving to stop fetching.
 * This run asks three things:
 *   A. With the checks' own steps and timing, how often is the search cancelled: on the site as it is,
 *      and on a copy whose address box does not cancel a search when it starts up (candidate change)?
 *   B. If the typing arrives after the form has gone live but before its start-up effects have run,
 *      does the suggestion go missing? On both copies.
 *   C. A larger count for opening pages: as the checks do, waiting for quiet first, and going to a
 *      blank page first.
 *   G. With nothing typed: how long after the form goes live do its start-up effects run, and has the
 *      checks' "page is ready" test already said yes by then?
 * It asserts nothing and always exits 0. Every request that is not for the local servers is answered
 * here or refused, so nothing live is contacted and no booking, payment or message can be made.
 * The address is a made-up one.
 *
 *   BASE_A=http://127.0.0.1:3000 BASE_B=http://127.0.0.1:3001 PLAYWRIGHT_BROWSER=webkit \
 *     node --import tsx scripts/diagnose-safari-failures.mjs
 * Options (environment): DIAGNOSE_PARTS (default "A,B,G,C"), ROUNDS_A (default 60), TRIALS_B (default 20),
 * LOADS_G (default 60), CYCLES_C (default 4), BLOCK_C (default 100).
 */
import { chromium, webkit } from 'playwright';
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from '../shared/owner-pricing-config';
import { skipCookieConsent, COOKIE_CONSENT_KEY } from './playwright-cookie-consent.mjs';

const clean = (value) => (value || '').replace(/\/$/, '');
const baseA = clean(process.env.BASE_A || process.env.TEST_BASE_URL || 'http://127.0.0.1:3000');
const baseB = clean(process.env.BASE_B);
const engine = process.env.PLAYWRIGHT_BROWSER || 'webkit';
const PARTS = (process.env.DIAGNOSE_PARTS || 'A,B,G,C').split(',');
const ROUNDS_A = Number(process.env.ROUNDS_A || 60);
const TRIALS_B = Number(process.env.TRIALS_B || 20);
const LOADS_G = Number(process.env.LOADS_G || 60);
const CYCLES_C = Number(process.env.CYCLES_C || 4);
const BLOCK_C = Number(process.env.BLOCK_C || 100);
const DESKTOP = { width: 1280, height: 900 };
const COPIES = [['as it is', baseA], ...(baseB ? [['candidate change', baseB]] : [])];

// The same thirteen pages the check opens one after another in one tab.
const PAGES_WITHOUT_BUTTONS = [
  '/events/', '/belfast-grand-central-station-taxi/', '/belfast-cruise-terminal-transfers/', '/long-distance-transfers/',
  '/transfers/belfast-to-derry/', '/transfers/belfast-to-dublin-city/', '/transfers/dublin-to-belfast/',
  '/transfers/belfast-dublin-christmas-taxi/', '/transfers/belfast-to-cork/', '/transfers/cork-to-belfast/',
  '/transfers/hen-party-transport-belfast/', '/transfers/stag-party-transport-belfast/', '/transfers/private-group-transfers-belfast/',
];
const ADDRESS = '1 Example Street, Enniskillen, BT74 1AA, UK';
const START = '1 Example Street';

const settings = defaultOwnerPricingSettings();
settings.night = { ...settings.night, enabled: true, surchargeRate: 0.1 };
const pricingConfig = toPublicOwnerPricingConfig(settings);

const say = (...parts) => console.log(parts.join(' '));
const firstLine = (error) => String(error && error.message ? error.message : error).split('\n')[0];

/** Same browser context and the same answers for outside requests as the check; also counts each address lookup. */
async function newContext(browser, base) {
  const context = await browser.newContext({
    viewport: DESKTOP,
    isMobile: false,
    hasTouch: false,
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
    locale: 'en-GB',
    timezoneId: 'Europe/London',
  });
  await skipCookieConsent(context);
  const seen = { lookups: 0, refused: new Set() };
  const origin = new URL(base).origin;
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin) return route.continue();
    const json = (body) => route.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
    if (url.pathname.includes('/route/v1/driving')) {
      return json({ code: 'Ok', routes: [{ distance: 26000, duration: 1800, geometry: { coordinates: [[-6.0444, 54.5162], [-6.2158, 54.6575]], type: 'LineString' } }] });
    }
    if (url.pathname.endsWith('/addresses')) {
      seen.lookups += 1;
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
async function open(page, base, pagePath) {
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
function diary({ consentKey, fieldId }) {
  const log = (window.__diary = []);
  const clock = performance.now.bind(performance);
  // Chrome's engine starts a stack with an "Error" line; Safari's does not. Either way the first frame is this diary's own.
  const short = (stack) => {
    const lines = (stack || '').split('\n');
    if (/^Error/.test(lines[0] || '')) lines.shift();
    return lines.slice(1, 5).map((l) => l.trim().replace(/^at /, '').replace(/\(?https?:\/\/[^/]+\/_next\/static\/chunks\//, '(').replace(/@https?:\/\/[^/]+\/_next\/static\/chunks\//, '@').slice(0, 46)).join(' < ');
  };
  const note = (window.__note = (kind, extra = '') => { if (log.length < 160) log.push(`${Math.round(clock())} ${kind} ${extra}`.trim()); });
  const what = (t) => {
    if (!t || !t.tagName) return String(t && t.nodeName ? t.nodeName : t);
    const where = t.closest('[role="dialog"]') ? ' in a dialog' : t.closest('header') ? ' in the header' : t.closest('form') ? ' in the form' : t.closest('footer') ? ' in the footer' : '';
    return `${t.tagName}${t.id ? '#' + t.id : ''} "${(t.innerText || t.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 28)}"${where}`;
  };
  const realSet = window.setTimeout.bind(window);
  const realClear = window.clearTimeout.bind(window);
  const debounces = new Set();
  window.setTimeout = (fn, ms, ...rest) => {
    if (ms !== 220) return realSet(fn, ms, ...rest);
    const id = realSet((...args) => { debounces.delete(id); note('search timer ran'); return fn(...args); }, ms, ...rest);
    debounces.add(id);
    note('search timer set (220 ms)');
    return id;
  };
  window.clearTimeout = (id) => { if (debounces.delete(id)) note('SEARCH TIMER CANCELLED by', short(new Error().stack)); return realClear(id); };
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = String(input && input.url ? input.url : input);
    if (!/\/addresses(\?|$)/.test(url)) return realFetch(input, init);
    note('lookup asked for', url.replace(/^https?:\/\/[^/]+/, '').slice(0, 60));
    return realFetch(input, init).then((r) => { note('lookup answered', String(r.status)); return r; }, (e) => { note('LOOKUP FAILED', String(e && e.name)); throw e; });
  };
  document.addEventListener('focusin', (e) => note('focus to', `${what(e.target)} | by ${short(new Error().stack)}`), true);
  document.addEventListener('focusout', (e) => note('focus left', what(e.target)), true);
  document.addEventListener('mousedown', (e) => note('mousedown on', what(e.target)), true);
  document.addEventListener('input', (e) => note('typing reaches the page', what(e.target)), true);
  const reactKey = (el) => Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  let firstBox = null;
  const watchBox = () => {
    const el = document.getElementById(fieldId);
    if (el && !firstBox) { firstBox = el; note('address box first seen'); }
    else if (firstBox && el !== firstBox) { note(el ? 'ADDRESS BOX REPLACED by a new element' : 'ADDRESS BOX GONE'); firstBox = el; }
  };
  new MutationObserver(watchBox).observe(document, { childList: true, subtree: true });
  window.__facts = () => {
    const el = document.getElementById(fieldId);
    const key = el && reactKey(el);
    const list = [...document.querySelectorAll('[role="listbox"] [role="option"]')].map((o) => o.innerText.trim().replace(/\s+/g, ' ').slice(0, 50));
    return {
      boxShows: el ? el.value : '(no box)', reactHolds: key ? el[key].value : '(React does not know the box)',
      active: what(document.activeElement), pageHasFocus: document.hasFocus(),
      consent: (() => { try { return localStorage.getItem(consentKey); } catch (e) { return 'storage error: ' + e.name; } })(),
      options: list, log,
    };
  };
}

/**
 * Runs in the page before any of its scripts (part B only). When React makes the address box live, it tells the
 * test to type at once and keeps React's own "carry on" messages back until that typing has been handled, so the
 * typing is handled before the start-up effects of the form have run. This is an order a busy browser can
 * produce by itself; here it is produced on purpose.
 */
function typeBeforeStartUpEffects({ fieldId }) {
  const reactKey = (el) => el && Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const race = (window.__race = { holding: false, held: [], commits: 0, armed: true });
  const realNow = performance.now.bind(performance);
  let skew = 0;
  performance.now = () => realNow() + skew;
  const RealChannel = window.MessageChannel;
  window.MessageChannel = function MessageChannel() {
    const channel = new RealChannel();
    for (const port of [channel.port1, channel.port2]) {
      const post = port.postMessage.bind(port);
      port.postMessage = (...args) => { if (race.holding) race.held.push(() => post(...args)); else post(...args); };
    }
    return channel;
  };
  race.release = (why) => {
    if (!race.holding) return;
    race.holding = false;
    window.__note('React is let carry on', why);
    for (const send of race.held.splice(0)) send();
  };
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
      race.commits += 1;
      const live = Boolean(reactKey(document.getElementById(fieldId)));
      window.__note(`React commit ${race.commits}`, live ? '(the address box is live)' : '');
      if (!live || !race.armed) return;
      race.armed = false;
      skew += 50; // React's work loop now takes its time slice as used up and hands back to the browser
      race.holding = true; // ...and its message to itself to carry on is kept back
      window.__note('HELD: the start-up effects of this commit have not run yet; the test is told to type now');
      setTimeout(() => race.release('(no typing arrived within 3 s)'), 3000);
      window.__boxIsLive();
    },
    onPostCommitFiberRoot() { window.__note('the effects of a commit have run'); },
  };
  Object.defineProperty(window, '__REACT_DEVTOOLS_GLOBAL_HOOK__', { value: hook, configurable: true, writable: true });
  // Let React carry on once the typing has been handled (a later task than the typing itself).
  document.addEventListener('input', () => setTimeout(() => race.release('(the typing has been handled)'), 0), true);
}

const cancelsIn = (log) => log.filter((l) => /SEARCH TIMER CANCELLED/.test(l)).length;
const replaysIn = (log) => log.filter((l) => /focus to .*dispatchEvent/.test(l)).length;

function printDiary(facts) {
  say(`   facts: box shows ${JSON.stringify(facts.boxShows)}; React holds ${JSON.stringify(facts.reactHolds)}; focus on ${facts.active} (page has focus: ${facts.pageHasFocus}); consent ${JSON.stringify(facts.consent)}; options ${JSON.stringify(facts.options)}`);
  for (const entry of facts.log) say(`   | ${entry.slice(0, 250)}`);
}

let printedA = 0;
/** One go at the failing step with the check's own steps and timing. */
async function naturalTrial(browser, copy, base, label) {
  const { context, seen } = await newContext(browser, base);
  await context.addInitScript(diary, { consentKey: COOKIE_CONSENT_KEY, fieldId: 'pickup' });
  const page = await context.newPage();
  const started = Date.now();
  try {
    const retried = await open(page, base, '/');
    const openMs = Date.now() - started;
    await page.evaluate(() => window.__note('THE CHECK TYPES NOW'));
    await page.locator('#pickup').fill(START);
    const appeared = await page.getByRole('button', { name: /1 Example Street/ }).first().waitFor({ timeout: 6000 }).then(() => true, () => false);
    const facts = await page.evaluate(() => window.__facts());
    const cancels = cancelsIn(facts.log);
    const replays = replaysIn(facts.log);
    say(`TRIAL-A ${label} [${copy}]: ${appeared ? 'suggestion shown' : 'NO SUGGESTION'} | open ${openMs} ms${retried ? ' (second try)' : ''} | lookups ${seen.lookups} | search cancelled ${cancels} | focus replayed by React ${replays}`);
    if ((!appeared || cancels > 0) && printedA < 30) { printedA += 1; printDiary(facts); }
    await context.close();
    return { appeared, cancels, replays };
  } catch (error) {
    say(`TRIAL-A ${label} [${copy}]: ERROR ${firstLine(error).slice(0, 160)}`);
    await context.close().catch(() => {});
    return { error: true };
  }
}

/** What the check does just before its journeys: thirteen pages one after another in one tab, then the tab is closed. */
async function burst(browser, base) {
  const { context } = await newContext(browser, base);
  const page = await context.newPage();
  let failed = 0;
  for (const pagePath of PAGES_WITHOUT_BUTTONS) {
    try { await open(page, base, pagePath); } catch { failed += 1; }
  }
  await context.close().catch(() => {});
  return failed;
}

function tallyLine(name, t) {
  return `TOTAL ${name}: ${t.trials} tries, suggestion shown ${t.shown}, NO suggestion ${t.none}, errors ${t.errors}; search cancelled in ${t.cancelled}; of those brought back by a replayed focus ${t.rescued}`;
}
function count(tally, key, result) {
  const t = (tally[key] ||= { trials: 0, shown: 0, none: 0, errors: 0, cancelled: 0, rescued: 0 });
  t.trials += 1;
  if (result.error) t.errors += 1; else if (result.appeared) t.shown += 1; else t.none += 1;
  if (result.cancels) t.cancelled += 1;
  if (result.cancels && result.appeared && result.replays) t.rescued += 1;
}

async function partA() {
  say(`\n===== PART A: the address step with the check's own timing (${engine}, homepage, 1280px), ${ROUNDS_A} rounds, a fresh browser each round =====`);
  const tally = {};
  for (let round = 1; round <= ROUNDS_A; round += 1) {
    const browser = await ({ chromium, webkit }[engine]).launch();
    try {
      // Odd rounds start cold; even rounds first do what the check does before its journeys.
      const after = round % 2 === 0;
      if (after) { const failed = await burst(browser, baseA); if (failed) say(`round ${round}: ${failed} page(s) in the thirteen-page run would not open`); }
      const cond = after ? 'after 13 pages' : 'cold';
      // Two tries on each copy per round; which copy goes first alternates.
      const order = round % 4 < 2 ? COPIES : [...COPIES].reverse();
      for (let go = 1; go <= 2; go += 1) {
        for (const [copy, base] of order) count(tally, `${copy}, ${cond}`, await naturalTrial(browser, copy, base, `r${round}.${go} ${cond}`));
      }
    } finally {
      await browser.close().catch(() => {});
    }
  }
  say(`\n----- PART A totals (${engine}) -----`);
  for (const [key, t] of Object.entries(tally)) say(tallyLine(`A ${key}`, t));
}

/** One go with the typing made to arrive before the form's start-up effects. */
async function forcedTrial(browser, copy, base, label, printIt) {
  const { context, seen } = await newContext(browser, base);
  await context.addInitScript(diary, { consentKey: COOKIE_CONSENT_KEY, fieldId: 'pickup' });
  await context.addInitScript(typeBeforeStartUpEffects, { fieldId: 'pickup' });
  const page = await context.newPage();
  let typing = null;
  await page.exposeBinding('__boxIsLive', () => {
    typing = page.locator('#pickup').fill(START).then(() => 'typed', (error) => `typing failed: ${firstLine(error).slice(0, 100)}`);
  });
  try {
    await page.goto(base + '/', { waitUntil: 'load' });
    const from = Date.now();
    while (!typing && Date.now() - from < 10000) await page.waitForTimeout(25);
    const typed = typing ? await typing : 'the form never went live';
    const appeared = await page.getByRole('button', { name: /1 Example Street/ }).first().waitFor({ timeout: 4000 }).then(() => true, () => false);
    const facts = await page.evaluate(() => window.__facts());
    const cancels = cancelsIn(facts.log);
    const replays = replaysIn(facts.log);
    const order = (() => {
      const at = (pattern) => facts.log.findIndex((l) => pattern.test(l));
      const heldAt = at(/HELD/);
      const typedAt = at(/typing reaches the page/);
      const effectsAfter = facts.log.findIndex((l, i) => i > heldAt && /the effects of a commit have run/.test(l));
      if (heldAt < 0) return 'the form was never seen going live';
      if (typedAt < 0) return 'no typing seen';
      if (effectsAfter < 0) return 'the start-up effects were never seen to run';
      return effectsAfter > typedAt ? 'typing was handled BEFORE the start-up effects' : 'typing was handled after the start-up effects';
    })();
    // Does one more keystroke bring the suggestion? (What a customer typing letter by letter would do next.)
    let recovered = '';
    if (!appeared) {
      await page.locator('#pickup').press('End');
      await page.keyboard.type('s');
      const second = await page.getByRole('button', { name: /1 Example Street/ }).first().waitFor({ timeout: 4000 }).then(() => true, () => false);
      recovered = ` | after one more keystroke: ${second ? 'suggestion shown' : 'still nothing'}`;
    }
    say(`TRIAL-B ${label} [${copy}]: ${appeared ? 'suggestion shown' : 'NO SUGGESTION'} | ${typed} | ${order} | lookups ${seen.lookups} | search cancelled ${cancels} | focus replayed by React ${replays}${recovered}`);
    if (printIt) printDiary(facts);
    await context.close();
    return { appeared, cancels, replays };
  } catch (error) {
    say(`TRIAL-B ${label} [${copy}]: ERROR ${firstLine(error).slice(0, 160)}`);
    await context.close().catch(() => {});
    return { error: true };
  }
}

async function partB() {
  say(`\n===== PART B: typing made to arrive before the form's start-up effects (${engine}, homepage, 1280px), ${TRIALS_B} tries per copy =====`);
  const tally = {};
  const browser = await ({ chromium, webkit }[engine]).launch();
  try {
    for (let i = 1; i <= TRIALS_B; i += 1) {
      for (const [copy, base] of COPIES) count(tally, copy, await forcedTrial(browser, copy, base, `#${i}`, i <= 2));
    }
  } finally {
    await browser.close().catch(() => {});
  }
  say(`\n----- PART B totals (${engine}) -----`);
  for (const [key, t] of Object.entries(tally)) say(tallyLine(`B ${key}`, t));
}

/**
 * Runs in the page before any of its scripts (part G only). Nothing is typed and nothing is held back: it only
 * notes when React makes the address box live, when the start-up effects of that commit have run, and when the
 * checks' own "page is ready" test would first say yes.
 */
function measureStartUp({ fieldId }) {
  const reactKey = (el) => el && Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const clock = performance.now.bind(performance);
  const m = (window.__startUp = { commits: 0, liveAt: null, effectsAt: null, readyAt: null });
  const hook = {
    renderers: new Map(),
    supportsFiber: true,
    isDisabled: false,
    inject(renderer) { const id = hook.renderers.size + 1; hook.renderers.set(id, renderer); return id; },
    checkDCE() {},
    onScheduleFiberRoot() {},
    onCommitFiberUnmount() {},
    setStrictMode() {},
    onCommitFiberRoot() { m.commits += 1; if (m.liveAt === null && reactKey(document.getElementById(fieldId))) m.liveAt = clock(); },
    onPostCommitFiberRoot() { if (m.liveAt !== null && m.effectsAt === null) m.effectsAt = clock(); },
  };
  Object.defineProperty(window, '__REACT_DEVTOOLS_GLOBAL_HOOK__', { value: hook, configurable: true, writable: true });
  // The checks' test is asked once per animation frame, so the same is done here.
  const look = () => {
    const button = document.querySelector('#quote [data-get-fixed-price]');
    if (button && reactKey(button)) { m.readyAt = clock(); return; }
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
}

async function partG() {
  for (const [copy, base] of COPIES.slice(0, 1)) {
    say(`\n===== PART G: when do the form's start-up effects run? (${engine}, homepage, 1280px, [${copy}]), ${LOADS_G} page loads, nothing typed =====`);
    const gaps = [];
    const leads = [];
    let readyFirst = 0;
    let missing = 0;
    const browser = await ({ chromium, webkit }[engine]).launch();
    try {
      for (let i = 1; i <= LOADS_G; i += 1) {
        const { context } = await newContext(browser, base);
        await context.addInitScript(measureStartUp, { fieldId: 'pickup' });
        const page = await context.newPage();
        try {
          await page.goto(base + '/', { waitUntil: 'load' });
          await page.waitForFunction(() => window.__startUp && window.__startUp.effectsAt !== null && window.__startUp.readyAt !== null, null, { timeout: 10000 });
          const m = await page.evaluate(() => window.__startUp);
          const gap = m.effectsAt - m.liveAt;
          const lead = m.liveAt - m.readyAt; // above zero: the "ready" test said yes before the form went live
          gaps.push(gap);
          leads.push(lead);
          if (lead > 0) readyFirst += 1;
          say(`START-UP #${i}: "ready" test first yes at ${Math.round(m.readyAt)} ms; address box live at ${Math.round(m.liveAt)} ms; its start-up effects ran at ${Math.round(m.effectsAt)} ms (${gap.toFixed(1)} ms later)`);
        } catch (error) {
          missing += 1;
          say(`START-UP #${i}: not measured: ${firstLine(error).slice(0, 120)}`);
        }
        await context.close().catch(() => {});
      }
    } finally {
      await browser.close().catch(() => {});
    }
    const sorted = [...gaps].sort((a, b) => a - b);
    const at = (q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))].toFixed(1) : 'n/a');
    say(`TOTAL G: ${gaps.length} loads measured (${missing} not): from "address box live" to "its start-up effects have run": least ${at(0)} ms, middle ${at(0.5)} ms, nine in ten under ${at(0.9)} ms, most ${sorted.length ? sorted[sorted.length - 1].toFixed(1) : 'n/a'} ms; 10 ms or more in ${gaps.filter((g) => g >= 10).length}, 25 ms or more in ${gaps.filter((g) => g >= 25).length}, 50 ms or more in ${gaps.filter((g) => g >= 50).length}; the "ready" test said yes before the box was live in ${readyFirst}, and before its start-up effects had run in ${gaps.filter((g, i) => leads[i] + g > 0).length}`);
  }
}

/** Lets a caller wait until a tab has stopped fetching. */
function requestWatch(page) {
  const inFlight = new Set();
  let last = Date.now();
  const touch = () => { last = Date.now(); };
  page.on('request', (r) => { inFlight.add(r); touch(); });
  const done = (r) => { inFlight.delete(r); touch(); };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  return {
    inFlight: () => inFlight.size,
    sinceLast: () => Date.now() - last,
    quiet: async (quietMs = 300, limitMs = 8000) => {
      const from = Date.now();
      while (Date.now() - from < limitMs) {
        if (inFlight.size === 0 && Date.now() - last >= quietMs) return true;
        await new Promise((r) => setTimeout(r, 40));
      }
      return false;
    },
  };
}

const arms = {};
const armOf = (name) => (arms[name] ||= { opens: 0, ok: 0, internalError: 0, timeout: 0, neverAlive: 0, other: 0, leftBusy: 0, failedBusy: 0, retryOk: 0, retryFailed: 0, blankFailed: 0, notQuiet: 0, waitMs: 0, waitMax: 0, ms: 0 });

async function navigationBlock(name, blockNumber, total) {
  const out = armOf(name);
  const pages = [...PAGES_WITHOUT_BUTTONS, '/', '/airports/', '/locations/'];
  const browser = await ({ chromium, webkit }[engine]).launch();
  const fresh = async () => {
    const { context } = await newContext(browser, baseA);
    const page = await context.newPage();
    return { context, page, watch: requestWatch(page) };
  };
  let tab = await fresh();
  const alive = async (page) => {
    await page.locator('#quote-section-passengers').first().waitFor({ timeout: 15000 });
    await page.waitForFunction(hydrated, null, { timeout: 15000 });
    await page.evaluate(() => document.fonts.ready);
  };
  const from = Date.now();
  const startAt = out.opens;
  try {
    for (let i = 0; i < total; i += 1) {
      const target = pages[(startAt + i) % pages.length];
      if (name === 'quiet first') {
        const waitFrom = Date.now();
        if (!(await tab.watch.quiet())) out.notQuiet += 1;
        const waited = Date.now() - waitFrom;
        out.waitMs += waited;
        out.waitMax = Math.max(out.waitMax, waited);
      }
      const busy = tab.watch.inFlight();
      const sinceLast = tab.watch.sinceLast();
      if (busy > 0) out.leftBusy += 1;
      const t = Date.now();
      let stage = 'going to the blank page';
      try {
        if (name === 'blank first') await tab.page.goto('about:blank', { timeout: 15000 });
        stage = 'opening';
        await tab.page.goto(baseA + target, { waitUntil: 'load', timeout: 15000 });
        stage = 'waiting for the page to come alive';
        await alive(tab.page);
        out.ok += 1;
      } catch (error) {
        const message = firstLine(error);
        const kind = stage === 'going to the blank page' ? 'blankFailed' : /internal error/.test(message) ? 'internalError' : /Timeout/.test(message) ? (stage === 'opening' ? 'timeout' : 'neverAlive') : 'other';
        out[kind] += 1;
        if (busy > 0) out.failedBusy += 1;
        let retry = '';
        if (kind === 'internalError') {
          // The check's own second try: half a second later, the same page again.
          const second = await tab.page.waitForTimeout(500).then(() => tab.page.goto(baseA + target, { waitUntil: 'load', timeout: 15000 })).then(() => alive(tab.page)).then(() => true, () => false);
          if (second) out.retryOk += 1; else out.retryFailed += 1;
          retry = ` | second try: ${second ? 'opened' : 'FAILED'}`;
        }
        say(`NAV ${name} block ${blockNumber} #${i + 1} ${target}: ${kind} while ${stage} after ${Date.now() - t} ms | requests in flight when leaving ${busy}, last request activity ${sinceLast} ms before${retry} | ${message.slice(0, 100)}`);
        // A fresh tab, so one failure does not spoil the rest of the block.
        await tab.context.close().catch(() => {});
        tab = await fresh();
      }
    }
  } finally {
    out.opens += total;
    out.ms += Date.now() - from;
    await browser.close().catch(() => {});
  }
}

async function partC() {
  say(`\n===== PART C: opening page after page in one tab (${engine}, 1280px), blocks of ${BLOCK_C}, ${CYCLES_C} cycles =====`);
  for (let cycle = 1; cycle <= CYCLES_C; cycle += 1) {
    for (const name of ['as the checks do', 'quiet first', 'as the checks do', 'quiet first', 'blank first']) {
      try { await navigationBlock(name, cycle, BLOCK_C); } catch (error) { say(`NAV ${name} block ${cycle}: stopped: ${firstLine(error).slice(0, 160)}`); }
    }
    say(`(cycle ${cycle} of ${CYCLES_C} done at ${new Date().toISOString()})`);
  }
  say(`\n----- PART C totals (${engine}) -----`);
  for (const [name, o] of Object.entries(arms)) {
    const failed = o.internalError + o.timeout + o.neverAlive + o.other + o.blankFailed;
    say(`TOTAL NAV ${name}: ${o.opens} opens in ${Math.round(o.ms / 1000)} s: opened ${o.ok}, FAILED ${failed} (internal error ${o.internalError}, timeout opening ${o.timeout}, opened but never came alive ${o.neverAlive}, blank page failed ${o.blankFailed}, other ${o.other}); left while still fetching ${o.leftBusy} times, ${o.failedBusy} of the failures among them; second tries after an internal error: opened ${o.retryOk}, failed ${o.retryFailed}${name === 'quiet first' ? `; waiting for quiet took ${Math.round(o.waitMs / Math.max(1, o.opens))} ms on average, ${o.waitMax} ms at most, still fetching after 8 s ${o.notQuiet} times` : ''}`);
  }
}

say(`Safari failures: investigation, second run. Engine ${engine}; site as it is at ${baseA}${baseB ? `; copy with the candidate change at ${baseB}` : ''}; started ${new Date().toISOString()}`);
if (PARTS.includes('A')) await partA().catch((error) => say(`PART A stopped: ${String(error.stack || error).slice(0, 400)}`));
if (PARTS.includes('B')) await partB().catch((error) => say(`PART B stopped: ${String(error.stack || error).slice(0, 400)}`));
if (PARTS.includes('G')) await partG().catch((error) => say(`PART G stopped: ${String(error.stack || error).slice(0, 400)}`));
if (PARTS.includes('C')) await partC().catch((error) => say(`PART C stopped: ${String(error.stack || error).slice(0, 400)}`));
say(`finished ${new Date().toISOString()}`);
process.exit(0);
