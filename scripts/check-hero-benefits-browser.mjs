/**
 * The moving benefits above the quote tools (HeroBenefits), as Chrome's and Safari's engines draw them. Owner, 31 Dec
 * 2026: no prices in the animations, and one above every quote tool except concerts and events (#1436).
 *
 * Every page of the built site: one bar where there is a quote tool to start a quote on, above it and in view, and none
 * anywhere else. The list is written to test-results/hero-benefits-pages.json.
 *
 * One page of each kind, at phone, tablet and desktop widths: the benefits lie exactly over the page's photograph, or in
 * a bar of the home page's shape where there is none; they move nothing on the page; no words are cut off or under the
 * pause button. Photograph, three benefits, photograph (or one benefit after another), until every one has had its turn.
 * Each fills the whole frame, comes in from the right and leaves to the left as the next arrives, with no gap between
 * them. Never a price, a pound sign or a discount, and the server is never asked for one. Pause holds; reduced motion
 * stays put and never slides; all gone once quote results show.
 *
 * The Google slide: the live rating and count, a lower rating with its stars part-filled, the last numbers kept by the
 * browser when Google's can't be had, and no slide at all without a rating.
 *
 * Outside requests are refused; Google's numbers are invented.
 *   TEST_BASE_URL=http://127.0.0.1:3000 node --import tsx scripts/check-hero-benefits-browser.mjs
 *   PLAYWRIGHT_BROWSER=chromium (or webkit) runs one engine; both run by default. Reads the page list from out/.
 */
import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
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

async function open(browser, size, { reducedMotion = 'no-preference', clock = false, path = '/', google = { rating: 5, count: 25 }, kept = null } = {}) {
  const phone = size[0] < 1200;
  const context = await browser.newContext({ viewport: { width: size[0], height: size[1] }, isMobile: phone, hasTouch: phone, reducedMotion });
  await skipCookieConsent(context);
  await routeWithSchedulePricing(context, base);
  const asked = [];
  await context.route('**/pricing/starting-fares', (route) => { asked.push(route.request().url()); return route.abort(); });
  const googled = [];
  await context.route('**/google-reviews/summary', (route) => {
    googled.push(route.request().url());
    return google ? route.fulfill({ json: google, headers: { 'Access-Control-Allow-Origin': '*' } }) : route.abort();
  });
  if (kept) await context.addInitScript((value) => localStorage.setItem('matni-google-review-summary', JSON.stringify(value)), kept);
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
  return { context, page, pictures, asked, googled };
}
/** What shows now: a benefit's name, or "photo". */
const showing = (page) => page.evaluate(() => document.querySelector('[data-hero-benefits] [data-slide="in"]')?.dataset.benefit ?? 'photo');
/**
 * For the layout: a page whose own clock is stopped, so only `next` moves it, and whose changes are instant (reduced
 * motion, then Play), so nothing waits for a slide. The slide itself is watched in real time further down.
 */
async function openStill(browser, size, path, more = {}) {
  const opened = await open(browser, size, { path, clock: true, reducedMotion: 'reduce', ...more });
  await opened.page.waitForSelector(`${STRIP} button`, { state: 'attached', timeout: 10_000 });
  await opened.page.clock.pauseAt(await opened.page.evaluate(() => Date.now()) + 3000);
  await opened.page.evaluate(() => document.querySelector('[data-hero-benefits] button').click());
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
    if (el.dataset.photo === 'none') return box(el.getBoundingClientRect());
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
  return { photo: el.dataset.photo, intro: document.querySelector('#homepage-booking-intro > h1').getBoundingClientRect().bottom, quote: quote(), strip: box(el.getBoundingClientRect()), frame, button, words, over: over ? box(over.getBoundingClientRect()) : null, sideways: document.documentElement.scrollWidth > innerWidth + 0.5 };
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
  const shape = seen.photo !== 'own' ? 32 / 9 : size[0] < 768 ? 5 / 2 : 3;
  assert.ok(Math.abs((seen.strip.right - seen.strip.left) / (seen.strip.bottom - seen.strip.top) - shape) < 0.05, `${at}: the frame's shape`);
  assert.ok(seen.strip.top >= seen.intro, `${at}: under the heading`);
  if (size[0] < 1200) assert.ok(seen.strip.bottom <= seen.quote - 8 && seen.quote - seen.strip.bottom < 40, `${at}: directly above the quote tool (${seen.strip.bottom} then ${seen.quote})`);
  if (size[0] < 1200 && seen.photo !== 'none') assert.ok(Math.abs(seen.frame.plain - seen.frame.withCards) <= 0.5, `${at}: the quote card does not move`);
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
const ANY = ['cancel', 'door', 'driver', 'early', 'fixed', 'flight', 'prebooked', 'reviews', 'tracking', 'waiting'];
const TO = ANY.filter((id) => !['flight', 'waiting'].includes(id));
const FROM = ANY.filter((id) => !['door', 'early'].includes(id));
const STATION = ['address', 'cancel', 'driver', 'fixed', 'meeting', 'prebooked', 'reviews', 'tracking'];
/** Pages of every kind, every benefit each may show (airport ones only where a journey can start at one), and its photograph. */
const PAGES = [
  ['/', ANY, 'airports'], ['/airports/belfast-international/', ANY, 'airports'], ['/airports/belfast-city/', ANY, 'airports'], ['/airports/dublin/', ANY, 'airports'], ['/airports/city-of-derry/', ANY, 'airports'],
  ['/transfers/belfast-to-belfast-international/', TO, 'airports'], ['/transfers/belfast-to-belfast-city/', TO, 'airports'], ['/transfers/belfast-to-dublin-airport/', TO, 'airports'], ['/transfers/belfast-to-city-of-derry/', TO, 'airports'],
  ['/transfers/dublin-airport-to-belfast/', FROM, 'airports'], ['/transfers/dublin-to-belfast/', TO, 'airports'], ['/transfers/belfast-to-dublin-city/', TO, 'airports'],
  ['/airports/', ANY, 'airports'], ['/airport-transfers-northern-ireland/', ANY, 'airports'],
  ['/locations/newry-airport-taxis/', ANY, 'own'], ['/transfers/belfast-to-derry/', TO, 'own'], ['/belfast-grand-central-station-taxi/', STATION, 'own'],
  ['/locations/', ANY, 'none'], ['/locations/armagh-airport-taxis/', ANY, 'none'], ['/transfers/lisburn-to-dublin-airport/', TO, 'none'], ['/long-distance-transfers/', TO, 'none'],
  ['/belfast-cruise-terminal-transfers/', TO, 'none'], ['/transfers/belfast-to-cork/', TO, 'none'], ['/transfers/belfast-dublin-christmas-taxi/', TO, 'none'],
  ['/transfers/7-seater-airport-transfers-belfast/', ANY, 'none'], ['/transfers/stag-party-transport-belfast/', TO, 'none'], ['/transfers/business-class-dublin-airport/', TO, 'none'],
];
/** One with each kind of frame, and the one navy page: at every width. */
const CLOSELY = ['/', '/locations/newry-airport-taxis/', '/locations/', '/transfers/business-class-dublin-airport/'];
/** Concerts and events never have one (owner, 31 Dec 2026), nor do a saved quote, a return offer or the owner's own pages. */
const NEVER = /^\/(events|quote|book|book-quote|personal-quote|quick-quote|quotation|owner|driver|admin|pay|test-booking)(\/|$)/;
/** Every page of the built site. */
const built = (await readdir('out', { recursive: true })).filter((file) => /(^|\/)index\.html$/.test(file) && !file.startsWith('_next')).map((file) => `/${file.replace(/index\.html$/, '')}`).sort();
assert.ok(built.length > 150, `pages to read: ${built.length}`);

for (const [name, engine] of Object.entries(engines)) {
  const browser = await engine.launch({ executablePath: name === 'chromium' ? process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined : undefined });
  try {
    // Every page: one bar above each quote tool, and nowhere else.
    {
      const list = { withBenefits: [], quoteToolWithout: [], noQuoteTool: [] };
      const faults = [];
      await sideBySide(built.map((path) => async () => {
        const { context, page } = await open(browser, [390, 844], { path });
        await page.waitForTimeout(500);
        // Over a photograph it is drawn once the page answers, which a busy machine can take a while to reach.
        if (!NEVER.test(path) && await page.locator('[data-quote-presentation]').count()) await page.waitForSelector(`${STRIP} button`, { state: 'attached', timeout: 15_000 }).catch(() => {});
        const seen = await page.evaluate(() => {
          const bars = [...document.querySelectorAll('[data-hero-benefits]')], tool = document.querySelector('[data-quote-presentation]');
          const r = bars[0]?.getBoundingClientRect();
          return { bars: bars.length, tool: Boolean(tool), photo: bars[0]?.dataset.photo, kind: bars[0]?.dataset.heroBenefits, above: Boolean(r && tool && r.height > 60 && r.bottom < tool.getBoundingClientRect().top), sideways: document.documentElement.scrollWidth > innerWidth + 0.5 };
        });
        const due = seen.tool && !NEVER.test(path);
        if (seen.bars !== (due ? 1 : 0)) faults.push(`${path}: ${seen.bars} bars, quote tool ${seen.tool}`);
        else if (due && (!seen.above || seen.sideways)) faults.push(`${path}: not shown above its quote tool, or scrolls sideways`);
        if (due) list.withBenefits.push({ path, photo: seen.photo, journey: seen.kind }); else (seen.tool ? list.quoteToolWithout : list.noQuoteTool).push(path);
        await context.close();
      }), 6);
      assert.deepEqual(faults, [], `${name}: ${faults.length} faults over ${built.length} pages`);
      assert.ok(list.withBenefits.length >= 149, `${name}: pages with the benefits: ${list.withBenefits.length}`);
      for (const key of Object.keys(list)) list[key].sort((a, b) => (a.path ?? a).localeCompare(b.path ?? b));
      await writeFile('test-results/hero-benefits-pages.json', `${JSON.stringify(list, null, 1)}\n`);
      console.log(`OK  ${name}: ${list.withBenefits.length} pages have the benefits above their quote tool; ${list.quoteToolWithout.length} with a quote tool and ${list.noQuoteTool.length} without one have none`);
    }
    const still = [];
    for (const [path, all, photo] of PAGES) {
      const home = path === '/';
      for (const size of CLOSELY.includes(path) ? [[320, 640], [360, 740], [390, 844], [430, 932], [768, 1024], [820, 1180], [1199, 800], [1200, 800], [1440, 900]] : [[320, 640], [390, 844], [820, 1180], [1440, 900]]) {
        still.push(async () => {
          const at = `${name} ${path} ${size[0]}px`;
          const { context, page, pictures, asked, googled } = await openStill(browser, size, path);
          assert.equal(await page.locator(STRIP).getAttribute('data-photo'), photo, `${at}: its photograph`);
          if (photo === 'airports') {
          const picture = await page.evaluate(() => innerWidth < 1200
            ? getComputedStyle(document.querySelector('.homepage-hero-layout'), '::before').backgroundImage
            : document.querySelector('.homepage-hero-media img').currentSrc);
          assert.match(picture, /desktop-three-airports-dusk-/, `${at}: the home page's photograph`);
          const below = await page.evaluate(() => [...document.querySelectorAll('main img')].filter((img) => !img.closest('.homepage-hero')).map((img) => img.currentSrc));
          const heroes = [...pictures].filter((file) => !below.includes(file));
          if (!home) assert.ok(heroes.every((file) => /desktop-three-airports-dusk-/.test(file)) && heroes.length === 1, `${at}: one photograph downloaded (${heroes.join(', ')})`);
          }
          // Until every benefit has shown: three and then the photograph, or straight on where there is none.
          const found = new Set();
          const inARow = photo === 'none' ? all.length : 3;
          for (let round = 0; round < Math.ceil(all.length / inARow); round += 1) {
            for (let n = 0; n < inARow; n += 1) {
              const id = photo === 'none' && n === 0 ? await showing(page) : await next(page);
              assert.ok(all.includes(id), `${at}: ${id} belongs on this page`);
              found.add(id);
              fits(await page.evaluate(drawn, STRIP), `${at} ${id}`, size);
              if ((home || ['fixed', 'prebooked', 'reviews'].includes(id)) && [320, 390, 820, 1440].includes(size[0])) await page.screenshot({ path: `${shots}/benefits-${name}-${size[0]}${path.replace(/\//g, '_')}${id}.png` });
            }
            if (photo !== 'none') assert.equal(await next(page), 'photo', `${at}: the photograph after three benefits`);
          }
          assert.deepEqual([...found].sort(), all, `${at}: every benefit has its turn`);
          assert.doesNotMatch(await page.locator(STRIP).textContent(), /£|\bfrom \d+\b(?! reviews)|%|\boffer|discount/i, `${at}: no price and no discount`);
          assert.equal(await page.locator('[data-starting-prices], [data-price-card]').count(), 0, `${at}: no price cards`);
          assert.deepEqual(asked, [], `${at}: no prices asked for`);
          assert.ok(googled.length <= 1, `${at}: Google's numbers asked for once (${googled.length})`);
          await context.close();
        });
      }
    }
    await sideBySide(still, 6);
    // Google's numbers: as they are, never rounded up, and never made up.
    for (const [what, more, expected] of [
      ['five', {}, ['5.0 Google rating', '25 Google reviews', 5]],
      ['lower, other count', { google: { rating: 4.6, count: 31 } }, ['4.6 Google rating', '31 Google reviews', 4.6]],
      ['no count', { google: { rating: 4.9 } }, ['4.9 Google rating', 'From our Google reviews', 4.9]],
      ['kept by the browser', { google: null, kept: { rating: 4.8, count: 24 } }, ['4.8 Google rating', '24 Google reviews', 4.8]],
      ['unavailable', { google: null }, null],
      ['not out of five', { google: { rating: 7, count: 25 } }, null],
    ]) {
      const { context, page } = await openStill(browser, [390, 844], '/locations/', more);
      const ids = [await showing(page)];
      for (let n = 0; n < 9; n += 1) ids.push(await next(page));
      const slide = await page.evaluate(() => {
        const el = document.querySelector('[data-benefit="reviews"]');
        if (!el) return null;
        const [title, text] = [...el.querySelectorAll('span > span')].filter((x) => !x.children.length).map((x) => x.textContent);
        const filled = getComputedStyle(el.querySelector('[data-stars] g:last-of-type')).clipPath;
        return [title, text, Number(el.querySelector('[data-stars]').dataset.stars), filled];
      });
      if (!expected) assert.ok(slide === null && !ids.includes('reviews'), `${name} ${what}: no Google slide (${ids.join(', ')})`);
      else {
        assert.ok(ids.includes('reviews'), `${name} ${what}: the Google slide has its turn`);
        assert.deepEqual(slide.slice(0, 3), expected, `${name} ${what}`);
        const cut = parseFloat(/inset\(0(?:px)? ([\d.]+)/.exec(slide[3])?.[1] ?? '0');
        assert.ok(Math.abs(cut - (5 - expected[2]) * 20) < 0.1, `${name} ${what}: stars filled to ${expected[2]} (${slide[3]})`);
        if (expected[2] === 4.6) { while (await showing(page) !== 'reviews') await next(page); await page.locator(STRIP).screenshot({ path: `${shots}/google-${name}-4.6.png` }); }
      }
      await context.close();
    }
    // Larger text: with the browser's text half as big again, every slide still fits its frame, and the desktop list says
    // when driver tracking applies.
    for (const [path, all] of PAGES.filter(([path]) => CLOSELY.includes(path))) for (const size of [[320, 640], [390, 844], [820, 1180], [1280, 650], [1440, 900]]) {
      const { context, page } = await openStill(browser, size, path);
      if (size[0] >= 1200) {
        const note = page.locator('[data-benefit-note]:visible');
        assert.deepEqual(await note.allTextContents(), ['When shared by your driver'], `${name} ${path} ${size[0]}px: the tracking condition is on screen`);
        const clear = await note.evaluate((el) => { const r = el.getBoundingClientRect(), p = el.closest('li').getBoundingClientRect(); return r.bottom <= p.bottom + 0.5 && r.right <= p.right + 0.5; });
        assert.ok(clear, `${name} ${path} ${size[0]}px: inside its own row`);
        await page.screenshot({ path: `${shots}/desktop-note-${name}-${size[0]}x${size[1]}${path.replace(/\//g, '_')}.png` });
      }
      await page.addStyleTag({ content: 'html{font-size:150% !important}' });
      // Larger words above can push it below a short screen, where it rightly holds still.
      await page.locator(STRIP).evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await page.waitForTimeout(150);
      if (await showing(page) === 'photo') await next(page);
      for (let n = 0; n < all.length; n += 1) {
        const id = await showing(page);
        if (id !== 'photo') {
          const seen = await page.evaluate(drawn, STRIP);
          const [{ own, texts }] = seen.words;
          for (const t of texts) assert.ok(t.left >= own.left && t.right <= own.right && t.top >= own.top && t.bottom <= own.bottom, `${name} ${path} ${size[0]}px, text at 150%: "${t.text}" fits`);
        }
        await next(page);
      }
      await context.close();
    }
    // Nothing changes while the visitor is on another tab.
    {
      const { context, page } = await open(browser, [390, 844], { path: '/locations/' });
      await page.waitForSelector(`${STRIP} button`, { state: 'attached' });
      await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
      const before = await page.evaluate(() => window.__changes.length);
      await page.waitForTimeout(6000);
      assert.equal(await page.evaluate(() => window.__changes.length), before, `${name}: still while the tab is in the background`);
      await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
      await page.waitForFunction((n) => window.__changes.length > n, before, { timeout: 8000 });
      await context.close();
    }
    // A bar with no photograph holds its place from the page's own HTML, so the quote tool never moves down.
    for (const path of ['/locations/', '/transfers/business-class-dublin-airport/']) {
      const html = await (await fetch(`${base}${path}`)).text();
      assert.match(html, /<div class="[^"]+" data-hero-benefits="[a-z-]+" data-photo="none"><\/div>/, `${path}: the empty bar is in the page`);
      assert.doesNotMatch(html, /Pre-booked for peace of mind/, `${path}: its words are not`);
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
    for (const path of ['/', '/airports/dublin/', '/locations/']) {
      const { context, page } = await open(browser, [390, 844], { reducedMotion: 'reduce', path });
      await page.waitForSelector(`${STRIP} button`, { state: 'attached' });
      await page.waitForTimeout(6000);
      assert.equal(await page.evaluate(() => window.__changes.length), 0, `${name}: reduced motion stays put`);
      await page.getByRole('button', { name: 'Play the changing benefits' }).click();
      await page.waitForFunction(() => window.__changes.some((c) => c.slide === 'in'), null, { timeout: 12_000 });
      const still = await page.evaluate(() => {
        const strip = document.querySelector('[data-hero-benefits]'), panel = strip.querySelector('[data-slide="in"]');
        return { apart: Math.abs(panel.getBoundingClientRect().left - strip.getBoundingClientRect().left), moves: [...strip.querySelectorAll('[data-slide]')].some((el) => getComputedStyle(el).transitionDuration.split(',').some((t) => parseFloat(t) > 0.001)) };
      });
      assert.ok(still.apart <= 0.5 && !still.moves, `${name}: with reduced motion a benefit is simply there, no slide`);
      await context.close();
    }
    console.log(`OK  ${name}: benefits and no prices over the photograph, or in a bar, on the home page and ${PAGES.length - 1} others`);
  } finally {
    await browser.close();
  }
}
