/**
 * The starting prices and benefits over the framed photograph (HeroStartingPrices), on the home page and the eleven
 * airport and Belfast ⇄ Dublin pages, as Chrome's and Safari's engines draw them.
 *
 * At phone, tablet and desktop widths: every page shows the home page's photograph and downloads one picture for it;
 * the cards lie exactly over it and move nothing on the page; no words are cut off, broken across an amount or a name,
 * on top of each other or under the pause button. One round is photograph, price, benefit, price back, benefit. Every
 * benefit fills the whole frame, comes in from the right and leaves to the left, and a price or photograph only changes
 * under it. Pause holds; reduced motion stays on the photograph and never slides; a missing price is left out; no
 * answer, or prices gone when the visitor comes back, leaves the photograph alone; all gone once quote results show.
 *
 * Prices here are invented. Outside requests are refused.
 *   TEST_BASE_URL=http://127.0.0.1:3000 node --import tsx scripts/check-hero-starting-prices-browser.mjs
 *   PLAYWRIGHT_BROWSER=chromium (or webkit) runs one engine; both run by default.
 */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright';
import { skipCookieConsent } from './playwright-cookie-consent.mjs';
import { routeWithSchedulePricing } from './playwright-schedule-pricing.mjs';

const base = (process.env.TEST_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const engines = process.env.PLAYWRIGHT_BROWSER
  ? { [process.env.PLAYWRIGHT_BROWSER]: { chromium, webkit }[process.env.PLAYWRIGHT_BROWSER] }
  : { chromium, webkit };
const shots = 'test-results/homepage-white-canvas';
await mkdir(shots, { recursive: true });

/** Three figures on every card: the widest a price is likely to be. */
const FARES = { BFS: { toAirportGbp: 111, fromAirportGbp: 122 }, DUB: { toAirportGbp: 333, fromAirportGbp: 344 }, BHD: { toAirportGbp: 155, fromAirportGbp: 166 }, LDY: { toAirportGbp: 277, fromAirportGbp: 288 }, DUBLIN_CITY: { toAirportGbp: 377, fromAirportGbp: 388 } };
const STRIP = '[data-starting-prices]';

async function open(browser, size, { fares = FARES, reducedMotion = 'no-preference', clock = false, path = '/' } = {}) {
  const phone = size[0] < 1200;
  const context = await browser.newContext({ viewport: { width: size[0], height: size[1] }, isMobile: phone, hasTouch: phone, reducedMotion });
  await skipCookieConsent(context);
  await routeWithSchedulePricing(context, base);
  const answer = { fares, asked: 0 };
  await context.route('**/pricing/starting-fares', (route) => (answer.asked += 1) && route.fulfill({
    // The Worker's own headers.
    status: answer.fares ? 200 : 503, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' },
    body: JSON.stringify(answer.fares ? { ok: true, fares: answer.fares } : { ok: false }),
  }));
  const page = await context.newPage();
  const pictures = new Set();
  page.on('request', (q) => /images\/hero\//.test(q.url()) && pictures.add(q.url()));
  if (clock) await page.clock.install();
  await page.addInitScript(() => {
    window.__changes = [];
    new MutationObserver((list) => {
      for (const x of list) window.__changes.push({ card: x.target.dataset.priceCard ?? 'benefit', view: x.target.dataset.view ?? x.target.dataset.slide, id: x.target.dataset.benefit, at: performance.now() });
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-view', 'data-slide'] });
  });
  await page.goto(`${base}${path}`, { waitUntil: 'load' });
  return { context, page, answer, pictures };
}
/** What shows now: "photo", "to", "from", or "benefit:<name>" when one is over the cards. */
const showing = (page) => page.evaluate(() => {
  const over = document.querySelector('[data-starting-prices] [data-slide="in"]');
  if (over) return `benefit:${over.dataset.benefit}`;
  const views = [...new Set([...document.querySelectorAll('[data-price-card]')].map((c) => c.dataset.view))];
  return views.length === 1 ? views[0] : views.join('+');
});
/**
 * For the layout: a page whose own clock is stopped, so only `next` moves it, and whose changes are instant (reduced
 * motion, then Play), so nothing waits for a slide. The slide itself is watched in real time further down.
 */
async function openStill(browser, size, path) {
  const opened = await open(browser, size, { path, clock: true, reducedMotion: 'reduce' });
  await opened.page.waitForSelector(STRIP, { state: 'attached', timeout: 10_000 });
  await opened.page.clock.pauseAt(await opened.page.evaluate(() => Date.now()) + 3000);
  await opened.page.evaluate(() => document.querySelector('[data-starting-prices] button').click());
  assert.equal(await showing(opened.page), 'photo');
  return opened;
}
/** Moves a page opened with `clock: true` on to the next thing to show, and lets the change finish. */
async function next(page) {
  const before = await showing(page);
  for (let i = 0; i < 24; i += 1) {
    await page.clock.runFor(300);
    await page.waitForTimeout(15);
    const now = await showing(page);
    if (now !== before) {
      // Past the slide's own beat, so that what lies under a benefit has changed too.
      if (now.startsWith('benefit:')) await page.clock.runFor(700);
      await page.waitForTimeout(40);
      return now;
    }
  }
  throw new Error(`nothing followed ${before}`);
}

/** Runs in the page: the cards against the photograph's own frame, and every word against its card. */
function drawn(strip) {
  const el = document.querySelector(strip);
  const box = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
  const quote = () => document.querySelector('#quote > [data-quote-presentation="homepage"]').getBoundingClientRect().top;
  const frame = (() => {
    if (innerWidth >= 1200) return box(document.querySelector('.homepage-hero-media').getBoundingClientRect());
    // The phone and tablet photograph is a ::before, which has no box to ask for: put a real element in its place.
    const layout = document.querySelector('.homepage-hero-layout');
    const before = getComputedStyle(layout, '::before');
    const stand = document.createElement('div');
    stand.style.cssText = `order:3;margin:${before.margin};aspect-ratio:${before.aspectRatio};`;
    el.style.setProperty('display', 'none', 'important');
    const plain = quote();
    layout.prepend(stand);
    layout.dataset.probe = '';
    const style = document.createElement('style');
    style.textContent = `@layer brand-override{[data-mobile-d3] main > .homepage-hero .homepage-hero-layout${'[data-probe]'.repeat(12)}::before{display:none !important}}`;
    document.head.append(style);
    const found = box(stand.getBoundingClientRect());
    stand.remove(); style.remove(); delete layout.dataset.probe;
    el.style.removeProperty('display');
    return { ...found, plain, withCards: quote() };
  })();
  const button = box(el.querySelector('button').getBoundingClientRect());
  const over = el.querySelector('[data-slide="in"]');
  const words = (over ? [over] : [...el.querySelectorAll('[data-price-card]')]).map((card) => {
    const own = box(card.getBoundingClientRect());
    const texts = [];
    const walk = document.createTreeWalker(over ?? card.querySelector('[data-shown]'), NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      if (!walk.currentNode.textContent.trim() || !walk.currentNode.parentElement.offsetParent) continue;
      const range = document.createRange();
      range.selectNodeContents(walk.currentNode);
      for (const r of range.getClientRects()) if (r.width > 0) texts.push({ text: walk.currentNode.textContent, lines: range.getClientRects().length, size: parseFloat(getComputedStyle(walk.currentNode.parentElement).fontSize), ...box(r) });
    }
    return { own, texts };
  });
  return { strip: box(el.getBoundingClientRect()), frame, button, words, over: over ? box(over.getBoundingClientRect()) : null, sideways: document.documentElement.scrollWidth > innerWidth + 0.5 };
}

/** A few pages side by side: each has its own window and clock. */
async function sideBySide(jobs, at = 4) {
  const left = [...jobs];
  await Promise.all(Array.from({ length: at }, async () => { while (left.length) await left.shift()(); }));
}

/** Everything that must hold of a still view. */
function fits(seen, at, size) {
  for (const side of ['left', 'top', 'right', 'bottom']) {
    assert.ok(Math.abs(seen.strip[side] - seen.frame[side]) <= 1, `${at}: lies over the photograph (${side} ${seen.strip[side]} vs ${seen.frame[side]})`);
    if (seen.over) assert.ok(Math.abs(seen.over[side] - seen.strip[side]) <= 0.5, `${at}: the benefit fills the whole frame (${side} ${seen.over[side]} vs ${seen.strip[side]})`);
  }
  assert.ok(Math.abs((seen.strip.right - seen.strip.left) / (seen.strip.bottom - seen.strip.top) - 32 / 9) < 0.05, `${at}: the home page's frame shape`);
  if (size[0] < 1200) assert.ok(Math.abs(seen.frame.plain - seen.frame.withCards) <= 0.5, `${at}: the quote card does not move`);
  assert.equal(seen.sideways, false, `${at}: no sideways scrolling`);
  for (const { own, texts } of seen.words) {
    assert.ok(texts.length >= (seen.over ? 2 : 4), `${at}: route, From, price and note; or a benefit and its line`);
    for (const t of texts) {
      assert.ok(t.left >= own.left && t.right <= own.right && t.top >= own.top + 1 && t.bottom <= own.bottom - 1, `${at}: "${t.text}" is inside its frame (${JSON.stringify(t)} in ${JSON.stringify(own)})`);
      assert.ok(t.size >= 9.9, `${at}: "${t.text}" is ${t.size}px`);
      if (!seen.over) assert.equal(t.lines, 1, `${at}: "${t.text}" is on one line`);
      const b = seen.button;
      assert.ok(t.right <= b.left || t.left >= b.right || t.bottom <= b.top || t.top >= b.bottom, `${at}: the pause button is clear of "${t.text}"`);
    }
  }
}
const AIRPORT_PAGES = [
  ['/airports/belfast-international/', 'to'], ['/airports/belfast-city/', 'to'], ['/airports/dublin/', 'to'], ['/airports/city-of-derry/', 'to'],
  ['/transfers/belfast-to-belfast-international/', 'to'], ['/transfers/belfast-to-belfast-city/', 'to'], ['/transfers/belfast-to-dublin-airport/', 'to'], ['/transfers/belfast-to-city-of-derry/', 'to'],
  ['/transfers/dublin-airport-to-belfast/', 'from'], ['/transfers/dublin-to-belfast/', 'from'], ['/transfers/belfast-to-dublin-city/', 'to'],
];

for (const [name, engine] of Object.entries(engines)) {
  const browser = await engine.launch();
  try {
    const still = [];
    for (const [path, first] of [['/', 'to'], ...AIRPORT_PAGES]) {
      const home = path === '/';
      for (const size of home ? [[320, 640], [360, 740], [390, 844], [430, 932], [768, 1024], [820, 1180], [1199, 800], [1200, 800], [1440, 900]] : [[320, 640], [390, 844], [820, 1180], [1200, 800], [1440, 900]]) {
        still.push(async () => {
        const at = `${name} ${path} ${size[0]}px`;
        const { context, page, pictures } = await openStill(browser, size, path);
        const picture = await page.evaluate(() => innerWidth < 1200
          ? getComputedStyle(document.querySelector('.homepage-hero-layout'), '::before').backgroundImage
          : document.querySelector('.homepage-hero-media img').currentSrc);
        assert.match(picture, /desktop-three-airports-dusk-/, `${at}: the home page's photograph`);
        // Nothing but that one picture is fetched for the top of the page.
        const below = await page.evaluate(() => [...document.querySelectorAll('main img')].filter((img) => !img.closest('.homepage-hero')).map((img) => img.currentSrc));
        const heroes = [...pictures].filter((file) => !below.includes(file));
        if (!home) assert.ok(heroes.every((file) => /desktop-three-airports-dusk-/.test(file)) && heroes.length === 1, `${at}: one photograph downloaded (${heroes.join(', ')})`);
        const back = first === 'to' ? 'from' : 'to';
        const seen = [];
        for (const want of [first, 'benefit', back, 'benefit', 'photo']) {
          const now = await next(page);
          assert.equal(now.split(':')[0], want, `${at}: ${want} comes next`);
          seen.push(now);
          if (want === 'photo') continue;
          fits(await page.evaluate(drawn, STRIP), `${at} ${now}`, size);
          if ([390, 820, 1440].includes(size[0])) await page.screenshot({ path: `${shots}/starting-prices-${name}-${size[0]}${path.replace(/\//g, '_')}${seen.length}.png` });
        }
        assert.notEqual(seen[1], seen[3], `${at}: two different benefits a round`);
        await context.close();
        });
      }
    }
    // Every benefit in its list, on the smallest phone and up: whole, and flight and waiting only after a price from an airport.
    for (const path of ['/', '/airports/belfast-international/', '/transfers/belfast-to-dublin-city/']) for (const size of [[320, 640], [390, 844], [768, 1024], [1200, 800]]) {
      still.push(async () => {
      const at = `${name} ${path} ${size[0]}px`;
      const { context, page } = await openStill(browser, size, path);
      const found = new Set();
      let price = '';
      for (let i = 0; i < 6 * 5; i += 1) {
        const now = await next(page);
        if (!now.startsWith('benefit:')) { if (now !== 'photo') price = now; continue; }
        const id = now.slice(8);
        found.add(id);
        assert.ok(!['flight', 'waiting'].includes(id) || (price === 'from' && !path.includes('dublin-city')), `${at}: ${id} only for a collection from an airport`);
        fits(await page.evaluate(drawn, STRIP), `${at} ${now}`, size);
      }
      assert.deepEqual([...found].sort(), path.includes('dublin-city') ? ['cancel', 'door', 'driver', 'early', 'fixed', 'tracking'] : ['cancel', 'door', 'driver', 'early', 'fixed', 'flight', 'tracking', 'waiting'], `${at}: every benefit has its turn`);
      await context.close();
      });
    }
    await sideBySide(still);
    // Another town's page never shows prices measured from Belfast.
    {
      const { context, page } = await open(browser, [390, 844], { path: '/transfers/lisburn-to-dublin-airport/' });
      await page.waitForTimeout(1500);
      assert.equal(await page.locator(STRIP).count(), 0, `${name}: no Belfast prices on another town's page`);
      await context.close();
    }
    // No answer on an airport page: the photograph alone, as on the home page.
    {
      const { context, page } = await open(browser, [390, 844], { path: '/transfers/belfast-to-belfast-city/', fares: null });
      await page.waitForTimeout(3000);
      assert.equal(await page.locator(STRIP).count(), 0, `${name}: no answer on an airport page, photograph only`);
      await context.close();
    }

    // In real time: the order, the pace, and the direction of the slide.
    {
      const { context, page } = await open(browser, [390, 844]);
      await page.waitForSelector(`${STRIP} [data-slide="in"]`, { state: 'attached', timeout: 25_000 });
      const across = [];
      await page.evaluate(() => {
        const strip = document.querySelector('[data-starting-prices]').getBoundingClientRect();
        window.__across = [];
        const panel = document.querySelector('[data-starting-prices] [data-slide="in"]');
        const look = () => { if (getComputedStyle(panel).visibility === 'visible') window.__across.push(Math.round(panel.getBoundingClientRect().left - strip.left)); requestAnimationFrame(look); };
        look();
      });
      await page.waitForFunction(() => document.querySelectorAll('[data-starting-prices] [data-slide="in"]').length === 0, null, { timeout: 10_000 });
      await page.waitForTimeout(900);
      across.push(...await page.evaluate(() => window.__across));
      assert.ok(across.includes(0) && across.at(-1) < -200, `${name}: covers the frame, then leaves to the left (${across.at(-1)})`);
      const inAt = across.indexOf(0);
      assert.ok(across.slice(0, inAt).every((x) => x > 0) && across.slice(inAt).every((x, i, all) => x <= 0 && (!i || x <= all[i - 1])), `${name}: from the right, one way only`);
      await page.waitForFunction(() => window.__changes.filter((c) => c.view === 'photo').length === 3, null, { timeout: 25_000 });
      const changes = await page.evaluate(() => window.__changes);
      for (const card of ['BFS', 'DUB', 'BHD']) assert.deepEqual(changes.filter((c) => c.card === card).slice(0, 3).map((c) => c.view), ['to', 'from', 'photo'], `${name}: ${card} goes out, home, photograph`);
      const panels = changes.filter((c) => c.card === 'benefit' && c.view === 'in');
      const firstPrice = changes.find((c) => c.view === 'to').at;
      assert.ok(panels[0].at - firstPrice > 5500 && panels[0].at - firstPrice < 6600, `${name}: every price has its four seconds before the first benefit (${panels[0].at - firstPrice})`);
      const gone = changes.find((c) => c.card === 'benefit' && c.view === 'out').at;
      assert.ok(gone - panels[0].at > 4300 && gone - panels[0].at < 5400, `${name}: about four seconds to read a benefit (${gone - panels[0].at})`);
      for (const c of changes.filter((c) => c.card !== 'benefit' && c.view !== 'to')) assert.ok(panels.some((p) => c.at > p.at + 400 && c.at < p.at + 1500), `${name}: ${c.card} changes to ${c.view} only while a benefit covers it`);
      assert.equal(await page.locator(`${STRIP} li`).count(), 6, `${name}: every price is there to be read out`);
      await page.getByRole('button', { name: 'Pause the changing prices' }).click();
      const held = await page.evaluate(() => window.__changes.length);
      await page.waitForTimeout(6500);
      assert.equal(await page.evaluate(() => window.__changes.length), held, `${name}: Pause holds`);
      await page.getByRole('button', { name: 'Play the changing prices' }).click();
      await page.waitForFunction((n) => window.__changes.length > n, held, { timeout: 8000 });
      await page.evaluate(() => document.querySelector('#quote').insertAdjacentHTML('beforeend', '<div data-quote-results></div>'));
      assert.equal(await page.locator(STRIP).isVisible(), false, `${name}: gone once a quote shows`);
      await context.close();
    }
    // The three prices arrive one after another.
    {
      const { context, page } = await open(browser, [390, 844], { clock: true });
      await page.waitForSelector(STRIP, { state: 'attached' });
      const waits = await page.evaluate(() => [...document.querySelectorAll('[data-price-card] [class*="price"]')].map((el) => parseFloat(getComputedStyle(el).transitionDelay)));
      assert.deepEqual([...new Set(waits)], [0, 0.7, 1.4], `${name}: each card 0.7s after the last`);
      await context.close();
    }

    for (const path of ['/', '/airports/dublin/']) {
      const { context, page } = await open(browser, [390, 844], { reducedMotion: 'reduce', path });
      await page.waitForSelector(STRIP, { state: 'attached' });
      await page.waitForTimeout(6000);
      assert.equal(await page.evaluate(() => window.__changes.length), 0, `${name}: reduced motion stays on the photograph`);
      await page.getByRole('button', { name: 'Play the changing prices' }).click();
      await page.waitForSelector(`${STRIP} [data-slide="in"]`, { state: 'attached', timeout: 12_000 });
      const still = await page.evaluate(() => {
        const strip = document.querySelector('[data-starting-prices]');
        const panel = strip.querySelector('[data-slide="in"]');
        return { apart: Math.abs(panel.getBoundingClientRect().left - strip.getBoundingClientRect().left), moves: [...strip.querySelectorAll('*')].some((el) => ['', '::before', '::after'].some((part) => getComputedStyle(el, part || null).transitionDuration.split(',').some((d) => parseFloat(d) > 0.001) && getComputedStyle(el, part || null).transitionProperty !== 'none' && el.closest('[data-price-card], [data-slide]'))) };
      });
      assert.ok(still.apart <= 0.5 && !still.moves, `${name}: with reduced motion a benefit is simply there, no slide`);
      await context.close();
    }

    {
      const { context, page } = await open(browser, [390, 844], { fares: { ...FARES, DUB: { toAirportGbp: 333, fromAirportGbp: null }, BHD: { toAirportGbp: null, fromAirportGbp: null } } });
      await page.waitForFunction(() => window.__changes.some((c) => c.card === 'BFS' && c.view === 'photo'), null, { timeout: 35_000 });
      const views = await page.evaluate(() => window.__changes);
      assert.ok(!views.some((c) => c.card === 'BHD') && !views.some((c) => c.card === 'DUB' && c.view === 'from'), `${name}: a missing price has no view`);
      await context.close();
    }

    {
      const { context, page } = await open(browser, [390, 844], { fares: null });
      await page.waitForTimeout(3000);
      assert.equal(await page.locator(STRIP).count(), 0, `${name}: no answer, photograph only`);
      await context.close();
    }

    // Old prices never stay, on a page come back to and on one simply left open, whether or not there are new ones.
    for (const how of ['come back to', 'left open']) for (const next of [null, { ...FARES, DUB: { toAirportGbp: 399, fromAirportGbp: 398 } }]) {
      const at = `${name}, ${how}, ${next ? 'new prices' : 'no answer'}`;
      const { context, page, answer } = await open(browser, [390, 844], { clock: true });
      await page.waitForSelector(STRIP, { state: 'attached' });
      assert.equal(answer.asked, 1, `${at}: one request to begin with, shared with the preload`);
      answer.fares = next;
      if (how === 'left open') await page.clock.fastForward(10 * 60 * 1000 + 1000);
      else {
        await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }));
        await page.clock.fastForward(11 * 60 * 1000);
        assert.equal(answer.asked, 1, `${at}: a page in the background asks for nothing`);
        await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
      }
      if (next) await page.waitForFunction(() => /£399/.test(document.querySelector('[data-starting-prices] ul')?.textContent ?? ''), null, { timeout: 8000 });
      else await page.waitForSelector(STRIP, { state: 'detached', timeout: 8000 });
      assert.equal(answer.asked, 2, `${at}: asked once more, no oftener`);
      await context.close();
    }
    console.log(`OK  ${name}: starting prices and benefits over the photograph, home page and ${AIRPORT_PAGES.length} others`);
  } finally {
    await browser.close();
  }
}
