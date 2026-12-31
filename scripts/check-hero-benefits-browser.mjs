/**
 * The benefits over the framed photograph (HeroBenefits), on the home page and the eleven airport and Belfast ⇄ Dublin
 * pages, as Chrome's and Safari's engines draw them. Owner, 31 Dec 2026: no prices in the animations.
 *
 * At phone, tablet and desktop widths: every page shows the home page's photograph and downloads one picture for it; the
 * benefits lie exactly over it and move nothing on the page; no words are cut off or under the pause button. Photograph,
 * three benefits, photograph, the next three, until every one has had its turn. Each fills the whole frame, comes in from
 * the right and leaves to the left as the next arrives, with no gap between them. Never a price, a pound sign or a
 * discount, and the server is never asked for one. Pause holds; reduced motion stays on the photograph and never slides;
 * all gone once quote results show.
 *
 * Outside requests are refused.
 *   TEST_BASE_URL=http://127.0.0.1:3000 node --import tsx scripts/check-hero-benefits-browser.mjs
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
const STRIP = '[data-hero-benefits]';

async function open(browser, size, { reducedMotion = 'no-preference', clock = false, path = '/' } = {}) {
  const phone = size[0] < 1200;
  const context = await browser.newContext({ viewport: { width: size[0], height: size[1] }, isMobile: phone, hasTouch: phone, reducedMotion });
  await skipCookieConsent(context);
  await routeWithSchedulePricing(context, base);
  const asked = [];
  await context.route('**/pricing/starting-fares', (route) => { asked.push(route.request().url()); return route.abort(); });
  const page = await context.newPage();
  const pictures = new Set();
  page.on('request', (q) => /images\/hero\//.test(q.url()) && pictures.add(q.url()));
  if (clock) await page.clock.install();
  await page.addInitScript(() => {
    window.__changes = [];
    new MutationObserver((list) => {
      for (const x of list) window.__changes.push({ id: x.target.dataset.benefit, slide: x.target.dataset.slide, at: performance.now() });
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-slide'] });
  });
  await page.goto(`${base}${path}`, { waitUntil: 'load' });
  return { context, page, pictures, asked };
}
/** What shows now: a benefit's name, or "photo". */
const showing = (page) => page.evaluate(() => document.querySelector('[data-hero-benefits] [data-slide="in"]')?.dataset.benefit ?? 'photo');
/**
 * For the layout: a page whose own clock is stopped, so only `next` moves it, and whose changes are instant (reduced
 * motion, then Play), so nothing waits for a slide. The slide itself is watched in real time further down.
 */
async function openStill(browser, size, path) {
  const opened = await open(browser, size, { path, clock: true, reducedMotion: 'reduce' });
  await opened.page.waitForSelector(STRIP, { state: 'attached', timeout: 10_000 });
  await opened.page.clock.pauseAt(await opened.page.evaluate(() => Date.now()) + 3000);
  await opened.page.evaluate(() => document.querySelector('[data-hero-benefits] button').click());
  assert.equal(await showing(opened.page), 'photo');
  return opened;
}
/** Moves a page opened with `clock: true` on to the next thing to show. */
async function next(page) {
  const before = await showing(page);
  for (let i = 0; i < 24; i += 1) {
    await page.clock.runFor(300);
    await page.waitForTimeout(15);
    const now = await showing(page);
    if (now !== before) { await page.waitForTimeout(40); return now; }
  }
  throw new Error(`nothing followed ${before}`);
}

/** Runs in the page: the benefits against the photograph's own frame, and every word against its panel. */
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
  const words = (over ? [over] : []).map((card) => {
    const own = box(card.getBoundingClientRect());
    const texts = [];
    const walk = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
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

/** Everything that must hold of a benefit standing still. */
function fits(seen, at, size) {
  for (const side of ['left', 'top', 'right', 'bottom']) {
    assert.ok(Math.abs(seen.strip[side] - seen.frame[side]) <= 1, `${at}: lies over the photograph (${side} ${seen.strip[side]} vs ${seen.frame[side]})`);
    assert.ok(Math.abs(seen.over[side] - seen.strip[side]) <= 0.5, `${at}: fills the whole frame (${side} ${seen.over[side]} vs ${seen.strip[side]})`);
  }
  assert.ok(Math.abs((seen.strip.right - seen.strip.left) / (seen.strip.bottom - seen.strip.top) - 32 / 9) < 0.05, `${at}: the home page's frame shape`);
  if (size[0] < 1200) assert.ok(Math.abs(seen.frame.plain - seen.frame.withCards) <= 0.5, `${at}: the quote card does not move`);
  assert.equal(seen.sideways, false, `${at}: no sideways scrolling`);
  assert.equal(seen.words.length, 1);
  const [{ own, texts }] = seen.words;
  assert.ok(texts.length >= 2, `${at}: a benefit and its line`);
  for (const t of texts) {
    assert.ok(t.left >= own.left && t.right <= own.right && t.top >= own.top + 1 && t.bottom <= own.bottom - 1, `${at}: "${t.text}" is inside its frame (${JSON.stringify(t)} in ${JSON.stringify(own)})`);
    assert.ok(t.size >= 9.9, `${at}: "${t.text}" is ${t.size}px`);
    const b = seen.button;
    assert.ok(t.right <= b.left || t.left >= b.right || t.bottom <= b.top || t.top >= b.bottom, `${at}: the pause button is clear of "${t.text}"`);
  }
}
const ANY = ['cancel', 'door', 'driver', 'early', 'fixed', 'flight', 'guaranteed', 'tracking', 'waiting'];
const TO = ANY.filter((id) => !['flight', 'waiting'].includes(id));
const FROM = ['cancel', 'driver', 'fixed', 'flight', 'guaranteed', 'tracking', 'waiting'];
/** Each page, and every benefit it may show: flight monitoring and airport waiting only where a journey can start at an airport. */
const PAGES = [
  ['/', ANY], ['/airports/belfast-international/', ANY], ['/airports/belfast-city/', ANY], ['/airports/dublin/', ANY], ['/airports/city-of-derry/', ANY],
  ['/transfers/belfast-to-belfast-international/', TO], ['/transfers/belfast-to-belfast-city/', TO], ['/transfers/belfast-to-dublin-airport/', TO], ['/transfers/belfast-to-city-of-derry/', TO],
  ['/transfers/dublin-airport-to-belfast/', FROM], ['/transfers/dublin-to-belfast/', TO], ['/transfers/belfast-to-dublin-city/', TO],
];

for (const [name, engine] of Object.entries(engines)) {
  const browser = await engine.launch({ executablePath: name === 'chromium' ? process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined : undefined });
  try {
    const still = [];
    for (const [path, all] of PAGES) {
      const home = path === '/';
      for (const size of home ? [[320, 640], [360, 740], [390, 844], [430, 932], [768, 1024], [820, 1180], [1199, 800], [1200, 800], [1440, 900]] : [[320, 640], [390, 844], [820, 1180], [1200, 800], [1440, 900]]) {
        still.push(async () => {
          const at = `${name} ${path} ${size[0]}px`;
          const { context, page, pictures, asked } = await openStill(browser, size, path);
          const picture = await page.evaluate(() => innerWidth < 1200
            ? getComputedStyle(document.querySelector('.homepage-hero-layout'), '::before').backgroundImage
            : document.querySelector('.homepage-hero-media img').currentSrc);
          assert.match(picture, /desktop-three-airports-dusk-/, `${at}: the home page's photograph`);
          const below = await page.evaluate(() => [...document.querySelectorAll('main img')].filter((img) => !img.closest('.homepage-hero')).map((img) => img.currentSrc));
          const heroes = [...pictures].filter((file) => !below.includes(file));
          if (!home) assert.ok(heroes.every((file) => /desktop-three-airports-dusk-/.test(file)) && heroes.length === 1, `${at}: one photograph downloaded (${heroes.join(', ')})`);
          // Round after round until every benefit has shown: three, then the photograph.
          const found = new Set();
          for (let round = 0; round < Math.ceil(all.length / 3); round += 1) {
            for (let n = 0; n < 3; n += 1) {
              const id = await next(page);
              assert.ok(all.includes(id), `${at}: ${id} belongs on this page`);
              found.add(id);
              fits(await page.evaluate(drawn, STRIP), `${at} ${id}`, size);
              if (round === 0 && [390, 820, 1440].includes(size[0])) await page.screenshot({ path: `${shots}/benefits-${name}-${size[0]}${path.replace(/\//g, '_')}${n + 1}.png` });
            }
            assert.equal(await next(page), 'photo', `${at}: the photograph after three benefits`);
          }
          assert.deepEqual([...found].sort(), all, `${at}: every benefit has its turn`);
          assert.doesNotMatch(await page.locator(STRIP).textContent(), /£|\bfrom \d|%|\boffer|discount/i, `${at}: no price and no discount`);
          assert.equal(await page.locator('[data-starting-prices], [data-price-card]').count(), 0, `${at}: no price cards`);
          assert.deepEqual(asked, [], `${at}: no prices asked for`);
          await context.close();
        });
      }
    }
    await sideBySide(still);
    // Another town's page keeps its own picture, with nothing over it.
    {
      const { context, page } = await open(browser, [390, 844], { path: '/transfers/lisburn-to-dublin-airport/' });
      await page.waitForTimeout(1500);
      assert.equal(await page.locator(STRIP).count(), 0, `${name}: nothing on another town's page`);
      await context.close();
    }
    // In real time: the pace, the direction, and never a gap between one benefit and the next.
    {
      const { context, page } = await open(browser, [390, 844]);
      await page.waitForSelector(`${STRIP} [data-slide="in"]`, { state: 'attached', timeout: 10_000 });
      await page.evaluate(() => {
        window.__frames = [];
        const look = () => {
          const strip = document.querySelector('[data-hero-benefits]');
          if (strip) {
            const s = strip.getBoundingClientRect();
            window.__frames.push([...strip.querySelectorAll('[data-slide]')].filter((el) => getComputedStyle(el).visibility === 'visible').map((el) => ({ id: el.dataset.benefit, left: el.getBoundingClientRect().left - s.left, width: s.width })));
          }
          requestAnimationFrame(look);
        };
        look();
      });
      await page.waitForFunction(() => window.__changes.filter((c) => c.slide === 'in').length >= 4, null, { timeout: 30_000 });
      const { frames, changes } = await page.evaluate(() => ({ frames: window.__frames, changes: window.__changes }));
      const moving = frames.filter((f) => f.length === 2);
      assert.ok(moving.length > 4, `${name}: one leaves as the next arrives`);
      for (const f of moving) {
        const [a, b] = f.sort((x, y) => x.left - y.left);
        assert.ok(b.left - (a.left + a.width) <= 1.5, `${name}: no gap between them (${JSON.stringify(f)})`);
      }
      const ins = changes.filter((c) => c.slide === 'in');
      assert.ok(ins[1].at - ins[0].at > 4300 && ins[1].at - ins[0].at < 5400, `${name}: about four seconds to read a benefit (${ins[1].at - ins[0].at})`);
      const path = frames.flat().filter((p) => p.id === ins[1].id).map((p) => Math.round(p.left));
      assert.ok(path[0] > 0 && path.includes(0) && path.at(-1) < 0 && path.every((x, i) => !i || x <= path[i - 1]), `${name}: in from the right, out to the left, one way only`);
      await page.getByRole('button', { name: 'Pause the changing benefits' }).click();
      const held = await page.evaluate(() => window.__changes.length);
      await page.waitForTimeout(6500);
      assert.equal(await page.evaluate(() => window.__changes.length), held, `${name}: Pause holds`);
      await page.getByRole('button', { name: 'Play the changing benefits' }).click();
      await page.waitForFunction((n) => window.__changes.length > n, held, { timeout: 8000 });
      await page.evaluate(() => document.querySelector('#quote').insertAdjacentHTML('beforeend', '<div data-quote-results></div>'));
      assert.equal(await page.locator(STRIP).isVisible(), false, `${name}: gone once a quote shows`);
      await context.close();
    }
    for (const path of ['/', '/airports/dublin/']) {
      const { context, page } = await open(browser, [390, 844], { reducedMotion: 'reduce', path });
      await page.waitForSelector(STRIP, { state: 'attached' });
      await page.waitForTimeout(6000);
      assert.equal(await page.evaluate(() => window.__changes.length), 0, `${name}: reduced motion stays on the photograph`);
      await page.getByRole('button', { name: 'Play the changing benefits' }).click();
      await page.waitForSelector(`${STRIP} [data-slide="in"]`, { state: 'attached', timeout: 12_000 });
      const still = await page.evaluate(() => {
        const strip = document.querySelector('[data-hero-benefits]'), panel = strip.querySelector('[data-slide="in"]');
        return { apart: Math.abs(panel.getBoundingClientRect().left - strip.getBoundingClientRect().left), moves: [...strip.querySelectorAll('[data-slide]')].some((el) => getComputedStyle(el).transitionDuration.split(',').some((t) => parseFloat(t) > 0.001)) };
      });
      assert.ok(still.apart <= 0.5 && !still.moves, `${name}: with reduced motion a benefit is simply there, no slide`);
      await context.close();
    }
    console.log(`OK  ${name}: benefits and no prices over the photograph, home page and ${PAGES.length - 1} others`);
  } finally {
    await browser.close();
  }
}
