/**
 * The starting prices and benefits over the home page photograph, and on the airport and Belfast ⇄ Dublin pages
 * (HeroStartingPrices), as Chrome's and Safari's engines draw them.
 *
 * At phone, tablet and desktop widths: the cards lie exactly over the photograph and move nothing on the page; no
 * words are cut off, on top of each other or under the pause button; each card goes photograph, price out, price
 * home, benefit; no two cards change together; Pause holds and Play goes on; reduced motion stays on the photograph; a
 * missing price is left out; no answer, or prices gone when the visitor comes back, leaves the photograph alone; and
 * the cards go once quote results show.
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
  if (clock) await page.clock.install();
  await page.addInitScript(() => {
    window.__changes = [];
    new MutationObserver((list) => {
      for (const x of list) window.__changes.push({ card: x.target.dataset.priceCard, view: x.target.dataset.view, at: performance.now() });
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-view'] });
  });
  await page.goto(`${base}${path}`, { waitUntil: 'load' });
  return { context, page, answer };
}
const all = (page, view) => page.waitForFunction((v) => {
  const cards = [...document.querySelectorAll('[data-price-card]')];
  return cards.length > 0 && cards.every((c) => c.dataset.view === v);
}, view, { timeout: 25_000 });

/** Runs in the page: the cards against the photograph's own frame, and every word against its card. */
function drawn(strip) {
  const el = document.querySelector(strip);
  const box = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
  const plainFrame = el.dataset.frame === 'plain';
  const quote = () => document.querySelector('#quote > [data-quote-presentation="homepage"]').getBoundingClientRect().top;
  const frame = (() => {
    if (plainFrame) return { ...box(el.getBoundingClientRect()), plain: 0, withCards: 0 };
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
  const words = [...el.querySelectorAll('[data-price-card]')].map((card) => {
    const own = box(card.getBoundingClientRect());
    const texts = [];
    const walk = document.createTreeWalker(card.querySelector('[data-shown]'), NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      if (!walk.currentNode.textContent.trim() || !walk.currentNode.parentElement.offsetParent) continue;
      const range = document.createRange();
      range.selectNodeContents(walk.currentNode);
      for (const r of range.getClientRects()) if (r.width > 0) texts.push({ text: walk.currentNode.textContent, size: parseFloat(getComputedStyle(walk.currentNode.parentElement).fontSize), ...box(r) });
    }
    return { own, texts };
  });
  return { strip: box(el.getBoundingClientRect()), frame, button, words, sideways: document.documentElement.scrollWidth > innerWidth + 0.5 };
}

for (const [name, engine] of Object.entries(engines)) {
  const browser = await engine.launch();
  try {
    for (const size of [[320, 640], [360, 740], [390, 844], [430, 932], [768, 1024], [820, 1180], [1199, 800], [1200, 800], [1440, 900]]) {
      const at = `${name} ${size[0]}px`;
      const { context, page } = await open(browser, size);
      for (const view of ['to', 'from', 'benefit-1']) {
        await all(page, view);
        await page.waitForTimeout(700);
        const seen = await page.evaluate(drawn, STRIP);
        for (const side of ['left', 'top', 'right', 'bottom']) assert.ok(Math.abs(seen.strip[side] - seen.frame[side]) <= 1, `${at}: the cards lie over the photograph (${side} ${seen.strip[side]} vs ${seen.frame[side]})`);
        if (size[0] < 1200) assert.ok(Math.abs(seen.frame.plain - seen.frame.withCards) <= 0.5, `${at}: the quote card does not move`);
        assert.equal(seen.sideways, false, `${at}: no sideways scrolling`);
        for (const { own, texts } of seen.words) {
          assert.ok(texts.length >= (view.startsWith('benefit') ? 1 : 4), `${at}: route, From, price and note, or a benefit`);
          for (const t of texts) {
            assert.ok(t.left >= own.left && t.right <= own.right && t.top >= own.top - 0.5 && t.bottom <= own.bottom + 0.5, `${at}: "${t.text}" is inside its card`);
            assert.ok(t.size >= 9.9, `${at}: "${t.text}" is ${t.size}px`);
            const b = seen.button;
            assert.ok(t.right <= b.left || t.left >= b.right || t.bottom <= b.top || t.top >= b.bottom, `${at}: the pause button is clear of "${t.text}"`);
          }
        }
        await page.screenshot({ path: `${shots}/starting-prices-${name}-${size[0]}-${view}.png` });
      }
      await context.close();
    }

    // The other pages: one journey each, over their own photograph or in a plain frame.
    for (const [path, frame, first] of [
      ['/airports/belfast-international/', 'photo', 'to'], ['/airports/belfast-city/', 'photo', 'to'], ['/airports/dublin/', 'photo', 'to'], ['/airports/city-of-derry/', 'photo', 'to'],
      ['/transfers/belfast-to-dublin-airport/', 'photo', 'to'], ['/transfers/dublin-airport-to-belfast/', 'photo', 'from'],
      ['/transfers/dublin-to-belfast/', 'photo', 'from'], ['/transfers/belfast-to-dublin-city/', 'plain', 'to'],
      ['/transfers/belfast-to-belfast-international/', 'plain', 'to'], ['/transfers/belfast-to-belfast-city/', 'plain', 'to'], ['/transfers/belfast-to-city-of-derry/', 'plain', 'to'],
    ]) for (const size of [[320, 640], [390, 844], [820, 1180], [1200, 800], [1440, 900]]) {
      const at = `${name} ${path} ${size[0]}px`;
      const { context, page } = await open(browser, size, { path });
      assert.equal(await page.locator(STRIP).getAttribute('data-frame', { timeout: 8000 }), frame, at);
      for (const view of [first, 'benefit-1']) {
        await all(page, view);
        await page.waitForTimeout(700);
        const seen = await page.evaluate(drawn, STRIP);
        for (const side of ['left', 'top', 'right', 'bottom']) assert.ok(Math.abs(seen.strip[side] - seen.frame[side]) <= 1, `${at}: over the photograph (${side} ${seen.strip[side]} vs ${seen.frame[side]})`);
        assert.ok(seen.strip.right - seen.strip.left > 250 && seen.strip.bottom - seen.strip.top > 80, `${at}: the frame has its size`);
        if (size[0] < 1200) assert.ok(Math.abs(seen.frame.plain - seen.frame.withCards) <= 0.5, `${at}: the quote card does not move`);
        assert.equal(seen.sideways, false, `${at}: no sideways scrolling`);
        for (const { own, texts } of seen.words) for (const t of texts) {
          assert.ok(t.left >= own.left && t.right <= own.right && t.top >= own.top - 0.5 && t.bottom <= own.bottom + 0.5, `${at}: "${t.text}" is inside its card`);
          const b = seen.button;
          assert.ok(t.right <= b.left || t.left >= b.right || t.bottom <= b.top || t.top >= b.bottom, `${at}: the pause button is clear of "${t.text}"`);
        }
        if (size[0] === 390 || size[0] === 1440) await page.screenshot({ path: `${shots}/starting-prices-${name}-${size[0]}${path.replace(/\//g, '_')}${view}.png` });
      }
      await context.close();
    }
    // Another town's page never shows prices measured from Belfast.
    {
      const { context, page } = await open(browser, [390, 844], { path: '/transfers/lisburn-to-dublin-airport/' });
      await page.waitForTimeout(1500);
      assert.equal(await page.locator(STRIP).count(), 0, `${name}: no Belfast prices on another town's page`);
      await context.close();
    }
    // A page with no photograph still has its benefits when there are no prices.
    {
      const { context, page } = await open(browser, [390, 844], { path: '/transfers/belfast-to-belfast-city/', fares: null });
      await all(page, 'benefit-1');
      assert.equal(await page.locator(`${STRIP} li`).count(), 0);
      await context.close();
    }

    {
      const { context, page } = await open(browser, [390, 844]);
      await all(page, 'from');
      await page.waitForFunction(() => window.__changes.filter((c) => c.view === 'photo').length === 3, null, { timeout: 25_000 });
      const changes = await page.evaluate(() => window.__changes);
      for (const card of ['BFS', 'DUB', 'BHD']) {
        const own = changes.filter((c) => c.card === card);
        assert.deepEqual(own.slice(0, 4).map((c) => c.view), ['to', 'from', 'benefit-1', 'photo'], `${name}: ${card} goes out, home, benefit, photograph`);
        assert.ok(Math.abs(own[1].at - own[0].at - 4600) < 700, `${name}: about four seconds a view`);
      }
      const times = changes.map((c) => c.at).sort((a, b) => a - b);
      assert.ok(times.every((t, i) => !i || t - times[i - 1] > 300), `${name}: no two cards change together`);
      assert.equal(await page.locator(`${STRIP} li`).count(), 6, `${name}: every price is there to be read out`);
      await page.getByRole('button', { name: 'Pause the changing prices' }).click();
      const held = await page.evaluate(() => window.__changes.length);
      await page.waitForTimeout(5500);
      assert.equal(await page.evaluate(() => window.__changes.length), held, `${name}: Pause holds`);
      await page.getByRole('button', { name: 'Play the changing prices' }).click();
      await page.waitForFunction((n) => window.__changes.length > n, held, { timeout: 8000 });
      await page.evaluate(() => document.querySelector('#quote').insertAdjacentHTML('beforeend', '<div data-quote-results></div>'));
      assert.equal(await page.locator(STRIP).isVisible(), false, `${name}: gone once a quote shows`);
      await context.close();
    }

    {
      const { context, page } = await open(browser, [390, 844], { reducedMotion: 'reduce' });
      await page.waitForSelector(STRIP, { state: 'attached' });
      await page.waitForTimeout(6000);
      assert.equal(await page.evaluate(() => window.__changes.length), 0, `${name}: reduced motion stays on the photograph`);
      await page.getByRole('button', { name: 'Play the changing prices' }).click();
      await all(page, 'to');
      await context.close();
    }

    {
      const { context, page } = await open(browser, [390, 844], { fares: { ...FARES, DUB: { toAirportGbp: 333, fromAirportGbp: null }, BHD: { toAirportGbp: null, fromAirportGbp: null } } });
      await page.waitForFunction(() => window.__changes.length >= 8, null, { timeout: 25_000 });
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
    console.log(`OK  ${name}: starting prices over the photograph`);
  } finally {
    await browser.close();
  }
}
