/**
 * The moving benefits above the quote tools (HeroBenefits), as Chrome's and Safari's engines draw them. Owner, 31 Dec
 * 2026: no prices in the animations, and one above every quote tool except concerts and events (#1436).
 *
 * Every page of the built site: one bar where there is a quote tool to start a quote on, above it and in view, and none
 * anywhere else. The list is written to test-results/hero-benefits-pages.json.
 *
 * One page of each kind, at phone, tablet and desktop widths: the benefits lie exactly over the page's photograph, or in
 * a bar of the home page's shape where there is none; they move nothing on the page; no words are cut off or under the
 * pause button. First the journey in four pictures (owner, 1 Jan 2027), then the benefits: photograph, the four, photograph,
 * three benefits, photograph (or one slide after another), until every one has had its turn. Each fills the whole frame and
 * its words are swapped whole for the next, never moving, while its picture drops in from the top. The journey's drawings move only while they show. Never a price, a pound sign or a discount, and the server is never asked for one. Pause holds; reduced motion
 * stays put and never slides; all gone once quote results show, and back as they were, with no error from the browser.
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
import { isDeepStrictEqual } from 'node:util';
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
  // What the browser reports as uncaught. A "ResizeObserver loop" is told to Playwright by Safari's engine only, so the
  // page listens for it itself as well.
  const uncaught = [];
  page.on('pageerror', (error) => uncaught.push(error.message));
  await page.addInitScript(() => {
    window.__errors = [];
    window.addEventListener('error', (event) => window.__errors.push(String(event.message)));
    window.__changes = [];
    new MutationObserver((list) => {
      for (const x of list) window.__changes.push({ id: x.target.dataset.benefit, slide: x.target.dataset.slide, at: performance.now() });
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-slide'] });
  });
  await page.goto(`${base}${path}`, { waitUntil: 'load' });
  return { context, page, pictures, asked, googled, uncaught };
}
/** In the page: the words of any slide that reach outside it. (A line's box may overhang by a pixel; its letters do not.) */
const cutOff = () => [...document.querySelectorAll('[data-hero-benefits] [data-benefit]')].flatMap((slide) => {
  const own = slide.getBoundingClientRect(), found = [];
  const walk = document.createTreeWalker(slide.querySelector('[data-words]'), NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const range = document.createRange();
    range.selectNodeContents(walk.currentNode);
    if ([...range.getClientRects()].some((rect) => rect.left < own.left || rect.right > own.right || rect.top < own.top - 1 || rect.bottom > own.bottom + 1)) found.push(walk.currentNode.textContent);
  }
  return found;
});
/**
 * Waits in the page until the bar has stopped changing: the window is the width asked for, its letters are loaded (a
 * change of window size makes the browser load them again, and the bar is fitted once more when they arrive) and it has
 * looked the same for eight frames.
 */
const settled = (page, width) => page.evaluate((wide) => new Promise((done) => {
  const bar = document.querySelector('[data-hero-benefits]');
  const look = () => { const box = bar.getBoundingClientRect(); return [box.width, box.height, bar.style.height, bar.querySelectorAll('[data-plain]').length, getComputedStyle(bar).display].join('|'); };
  let last = look(), alike = 0, frames = 0;
  const frame = () => {
    const now = look();
    alike = now === last && innerWidth === wide && document.fonts.status === 'loaded' ? alike + 1 : 0;
    last = now;
    if (alike >= 8 || (frames += 1) > 300) done();
    else requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}), width);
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
      for (const r of range.getClientRects()) if (r.width > 0) texts.push({ text: walk.currentNode.textContent, scene: Boolean(walk.currentNode.parentElement.closest('[data-scene]')), lines: range.getClientRects().length, size: parseFloat(getComputedStyle(walk.currentNode.parentElement).fontSize), ...box(r) });
    }
    const scene = card.querySelector('[data-scene]');
    const drawing = scene ? box(scene.getBoundingClientRect()) : null;
    // A word of the journey's drawing stays inside it; its heading and line stay clear of it.
    const astray = drawing ? texts.filter((t) => { const inside = t.scene; return inside ? t.left < drawing.left || t.right > drawing.right || t.top < drawing.top || t.bottom > drawing.bottom : drawing.right > drawing.left && t.left < drawing.right; }).map((t) => t.text) : [];
    return { own, texts, astray };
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
  const [{ own, texts, astray }] = seen.words;
  assert.deepEqual(astray, [], `${at}: the drawing and the words keep to their own halves`);
  assert.ok(texts.length >= 2, `${at}: a benefit and its line`);
  for (const t of texts) {
    assert.ok(t.left >= own.left && t.right <= own.right && t.top >= own.top + 1 && t.bottom <= own.bottom - 1, `${at}: "${t.text}" is inside its frame (${JSON.stringify(t)} in ${JSON.stringify(own)})`);
    assert.ok(t.size >= 9.9, `${at}: "${t.text}" is ${t.size}px`);
    const b = seen.button;
    assert.ok(t.right <= b.left || t.left >= b.right || t.bottom <= b.top || t.top >= b.bottom, `${at}: the pause button is clear of "${t.text}"`);
  }
}
/** The journey, in order: first on every page. */
const STORY = ['story-book', 'story-driver', 'story-follow', 'story-arrive'];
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
          const bare = photo === 'none';
          const everything = [...STORY, ...all];
          const rounds = bare ? [everything.length] : [STORY.length, ...Array.from({ length: Math.ceil(all.length / 3) }, (_, i) => Math.min(3, all.length - i * 3))];
          for (const [round, inARow] of rounds.entries()) {
            for (let n = 0; n < inARow; n += 1) {
              const id = bare && n === 0 ? await showing(page) : await next(page);
              assert.ok(everything.includes(id), `${at}: ${id} belongs on this page`);
              if (round === 0 && n < STORY.length) assert.equal(id, STORY[n], `${at}: the journey first, in order`);
              found.add(id);
              fits(await page.evaluate(drawn, STRIP), `${at} ${id}`, size);
              if ((home || [...STORY, 'fixed', 'prebooked', 'reviews'].includes(id)) && [320, 390, 820, 1440].includes(size[0])) await page.screenshot({ path: `${shots}/benefits-${name}-${size[0]}${path.replace(/\//g, '_')}${id}.png` });
            }
            if (photo !== 'none') assert.equal(await next(page), 'photo', `${at}: the photograph after the journey and after every three benefits`);
          }
          assert.deepEqual([...found].sort(), [...everything].sort(), `${at}: every slide has its turn`);
          assert.equal(await page.locator(`${STRIP} [data-scene] :is(a, button, img, video, iframe)`).count(), 0, `${at}: the drawings are drawings: nothing to press or download`);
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
      for (let n = 0; n < 13; n += 1) ids.push(await next(page));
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
      for (let n = 0; n < all.length + STORY.length + 4; n += 1) {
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
    // Every word of every slide on show, on phones of every width, zoomed in, on their side, and with only the text made
    // larger (owner, 1 Jan 2027: "The sentences on the animation cut off").
    const sizes = [[200, 640], [240, 640], [280, 640], [300, 640], [320, 640], [360, 740], [375, 667], [390, 844], [430, 932], [844, 390], [820, 1180], [1280, 650], [1440, 900]];
    await sideBySide(CLOSELY.flatMap((path) => sizes.map(([width, height]) => async () => {
      const { context, page } = await openStill(browser, [width, height], path);
      const faults = await page.evaluate(async () => {
        const bar = document.querySelector('[data-hero-benefits]'), found = [];
        const lines = [...bar.querySelectorAll('[data-words] > span')], size = (el) => parseFloat(getComputedStyle(el).fontSize);
        const plain = lines.map(size), full = lines.map((el) => size(el) / Number(getComputedStyle(el).getPropertyValue('--fit') || 1));
        const width = bar.getBoundingClientRect().width;
        for (const by of [1, 1.3, 1.5, 2]) {
          if (by !== 1) lines.forEach((el, i) => el.style.setProperty('font-size', `calc(${full[i] * by}px * var(--fit, 1))`));
          window.dispatchEvent(new Event('resize'));
          // The words are as large as was asked for. (Under 320px, one long word alone can be wider than the bar.)
          lines.forEach((el, i) => { if (size(el) < (innerWidth >= 320 ? Math.max(11.5, full[i] * by - 0.1) : plain[i] * 0.95)) found.push(`text ${by * 100}%: "${el.textContent}" only ${size(el)}px, from ${plain[i]}px`); });
          // The bar grows for them, never over the quote tool, and not at all at ordinary sizes.
          const box = bar.getBoundingClientRect(), tool = document.querySelector('[data-quote-presentation]').getBoundingClientRect();
          if (Math.abs(box.width - width) > 0.5 || box.left < 0 || box.right > innerWidth) found.push(`text ${by * 100}%: the bar went from ${width}px to ${box.width}px wide`);
          if (by === 1 && innerWidth >= 320 && bar.style.height) found.push(`grew to ${bar.style.height} at the ordinary size`);
          if (box.right > tool.left && box.left < tool.right && box.bottom > tool.top + 0.5 && box.top < tool.bottom) found.push(`text ${by * 100}%: the bar lies over the quote tool`);
          const pause = bar.querySelector('button').getBoundingClientRect();
          for (const slide of bar.querySelectorAll('[data-benefit]')) {
            const own = slide.getBoundingClientRect(), picture = slide.querySelector('[data-scene]')?.getBoundingClientRect();
            const walk = document.createTreeWalker(slide.querySelector('[data-words]'), NodeFilter.SHOW_TEXT);
            while (walk.nextNode()) {
              const range = document.createRange();
              range.selectNodeContents(walk.currentNode);
              // (A line's box is taller than its letters, so a pixel of it over the edge cuts nothing.)
              for (const r of range.getClientRects()) if (r.left < own.left || r.right > own.right || r.top < own.top - 1 || r.bottom > own.bottom + 1 || (picture?.width && r.left < picture.right) || (r.right > pause.left && r.left < pause.right && r.bottom > pause.top && r.top < pause.bottom)) found.push(`text ${by * 100}%: "${walk.currentNode.textContent}" cut off or covered`);
            }
          }
        }
        return [...new Set(found)];
      });
      assert.deepEqual(faults, [], `${name} ${path} ${width}x${height}: every word on show and readable`);
      await context.close();
    })), 6);
    // A quote shows and the bar steps aside; back at the form it is exactly as it was. It is never fitted while it cannot
    // be measured, and fitting it never sets off the browser's "ResizeObserver loop" error: not when it comes back, and
    // not when a phone with larger text is turned on its side. (What follows a change is waited for, up to six seconds:
    // how soon a browser passes on a new window size, and draws the next frame, is not the page's to decide.)
    for (const path of ['/', '/airports/dublin/', '/locations/']) for (const larger of [1, 2]) {
      const at = `${name} ${path}, text ${larger * 100}%`;
      const { context, page, uncaught } = await open(browser, [390, 844], { path, reducedMotion: 'reduce' });
      await page.waitForSelector(`${STRIP} button`, { state: 'attached', timeout: 10_000 });
      const fitted = () => page.evaluate(() => {
        const bar = document.querySelector('[data-hero-benefits]'), box = bar.getBoundingClientRect();
        return { shown: getComputedStyle(bar).display !== 'none', width: Math.round(box.width), height: Math.round(box.height), own: bar.style.height, plain: bar.querySelectorAll('[data-plain]').length, fit: [...bar.querySelectorAll('[data-benefit]')].map((slide) => slide.style.getPropertyValue('--fit')).join(' ').trim() };
      });
      const eventually = async (read, right, what) => {
        let seen;
        for (let tries = 0; tries < 60; tries += 1) {
          seen = await read();
          if (right(seen)) return seen;
          await page.waitForTimeout(100);
        }
        return assert.fail(`${at}: ${what} (${JSON.stringify(seen)})`);
      };
      const wholeWords = (when) => eventually(() => page.evaluate(cutOff), (cut) => cut.length === 0, `every word on show ${when}`);
      if (larger !== 1) await page.evaluate((by) => {
        const lines = [...document.querySelectorAll('[data-hero-benefits] [data-words] > span')];
        const sizes = lines.map((el) => parseFloat(getComputedStyle(el).fontSize) / Number(getComputedStyle(el).getPropertyValue('--fit') || 1));
        lines.forEach((el, i) => el.style.setProperty('font-size', `calc(${sizes[i] * by}px * var(--fit, 1))`));
        window.dispatchEvent(new Event('resize'));
      }, larger);
      await settled(page, 390);
      const before = await fitted();
      assert.ok(before.shown && (larger === 1 ? !before.own && !before.plain : before.own && before.plain), `${at}: fitted to begin with (${JSON.stringify(before)})`);
      await wholeWords('to begin with');
      await page.evaluate(() => document.querySelector('#quote').insertAdjacentHTML('beforeend', '<div data-quote-results></div>'));
      await eventually(fitted, (now) => !now.shown, 'gone while a quote shows');
      await settled(page, 390);
      await page.waitForTimeout(300);
      const away = await fitted();
      assert.deepEqual([away.shown, away.own, away.plain, away.fit], [false, before.own, before.plain, before.fit], `${at}: left as it was while it cannot be measured`);
      await page.evaluate(() => document.querySelector('#quote > [data-quote-results]:last-child').remove());
      await eventually(fitted, (now) => isDeepStrictEqual(now, before), 'back exactly as it was');
      await wholeWords('when it is back');
      await page.setViewportSize({ width: 844, height: 390 });
      await eventually(fitted, (now) => now.shown && now.width > before.width, 'wider on its side');
      await settled(page, 844);
      await wholeWords('on its side');
      await page.setViewportSize({ width: 390, height: 844 });
      await eventually(fitted, (now) => isDeepStrictEqual(now, before), 'upright again, as it was');
      await settled(page, 390);
      await page.waitForTimeout(200);
      assert.deepEqual(await fitted(), before, `${at}: and it stays so`);
      assert.deepEqual([...uncaught, ...(await page.evaluate(() => window.__errors))].filter((message) => /ResizeObserver/.test(message)), [], `${at}: no "ResizeObserver loop" from the browser`);
      await context.close();
    }
    // The journey's drawings play while they show, hold while paused, and are finished pictures with less movement.
    {
      const state = (page, id) => page.evaluate((which) => document.querySelector(`[data-scene="${which}"]`).getAnimations({ subtree: true }).map((a) => a.playState), id);
      const { context, page } = await open(browser, [390, 844], { path: '/locations/' });
      await page.waitForSelector('[data-benefit="story-driver"][data-slide="in"]', { state: 'attached', timeout: 15_000 });
      await page.waitForTimeout(900);
      assert.ok((await state(page, 'story-driver')).includes('running'), `${name}: the drawing moves while it shows`);
      assert.deepEqual(await state(page, 'story-follow'), [], `${name}: and not before its turn`);
      await page.getByRole('button', { name: 'Pause the changing benefits' }).click();
      await page.waitForTimeout(200);
      assert.ok(!(await state(page, 'story-driver')).includes('running'), `${name}: Pause holds the drawing too`);
      await context.close();
      const still = await open(browser, [390, 844], { path: '/locations/', reducedMotion: 'reduce' });
      await still.page.waitForSelector(`${STRIP} button`, { state: 'attached' });
      assert.deepEqual(await state(still.page, 'story-book'), [], `${name}: less movement, no movement`);
      assert.equal(await still.page.evaluate(() => getComputedStyle(document.querySelector('[data-scene="story-book"] [class*=tick]')).opacity), '1', `${name}: the finished picture`);
      await still.context.close();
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
            window.__frames.push([...strip.querySelectorAll('[data-slide]')].filter((el) => getComputedStyle(el).visibility === 'visible').map((el) => {
              const r = el.querySelector('[data-words]').getBoundingClientRect(), picture = el.querySelector('[data-picture], [class*=icon]').getBoundingClientRect();
              return { id: el.dataset.benefit, slide: el.dataset.slide, side: r.left, top: r.top, whole: r.top >= s.top && r.bottom <= s.bottom && r.left >= s.left && r.right <= s.right, picture: picture.top, opacity: Number(getComputedStyle(el).opacity) * Number(getComputedStyle(el.querySelector('[data-words]')).opacity) };
            }));
          }
          requestAnimationFrame(look);
        };
        look();
      });
      await page.waitForFunction(() => window.__changes.filter((c) => c.slide === 'in').length >= 4, null, { timeout: 30_000 });
      const { frames, changes } = await page.evaluate(() => ({ frames: window.__frames, changes: window.__changes }));
      // From the first slide on: one whole message in every frame, standing still, and never two or none.
      const begun = frames.slice(frames.findIndex((f) => f.some((x) => x.opacity === 1)));
      for (const f of begun) assert.ok(f.length === 1 && f[0].whole && f[0].opacity === 1, `${name}: one whole message in every frame (${JSON.stringify(f)})`);
      const ins = changes.filter((c) => c.slide === 'in');
      assert.ok(ins[1].at - ins[0].at > 4300 && ins[1].at - ins[0].at < 5400, `${name}: about four and a half seconds to each (${ins[1].at - ins[0].at})`);
      const shown = frames.flat().filter((x) => x.id === ins[1].id && x.slide === 'in');
      assert.ok(shown.every((x) => Math.abs(x.side - shown[0].side) < 0.5 && Math.abs(x.top - shown[0].top) < 0.5), `${name}: its words never move`);
      assert.ok(shown[0].picture < shown.at(-1).picture - 3 && shown.every((x, i) => !i || x.picture >= shown[i - 1].picture - 0.5), `${name}: its picture drops in from the top`);
      // The journey's drawings: moving while they show, still while paused.
      await page.waitForFunction(() => document.querySelector('[data-benefit="story-follow"][data-slide="in"], [data-benefit="story-arrive"][data-slide="in"]') || window.__changes.length > 12, null, { timeout: 60_000 });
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
        return { apart: Math.abs(panel.getBoundingClientRect().left - strip.getBoundingClientRect().left), moves: [...strip.querySelectorAll('[data-slide]')].flatMap((el) => el.getAnimations({ subtree: true })).filter((a) => Number(a.effect.getComputedTiming().endTime) > 1).map((a) => a.animationName || a.transitionProperty) };
      });
      // (The site's reduced-motion rule leaves a change of a hundredth of a millisecond on everything: that is not movement.)
      assert.ok(still.apart <= 0.5 && !still.moves.length, `${name}: with reduced motion a benefit is simply there, no slide (${still.moves})`);
      await context.close();
    }
    console.log(`OK  ${name}: benefits and no prices over the photograph, or in a bar, on the home page and ${PAGES.length - 1} others`);
  } finally {
    await browser.close();
  }
}
