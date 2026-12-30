/**
 * White quote pages (#1391): what the browser draws on the other pages with the quote tool.
 *
 * Every page (all of them, from the built site): the heading is navy with its place name in green, no place name is
 * split between lines, no line is left with a stray word under it, at most three lines of heading; nothing runs
 * outside its box or off the side of the page; the page is white and the quote card navy; one photograph at most.
 *
 * No line carries on a green name and then turns navy.
 *
 * One page of each kind, at phone, tablet and desktop sizes: the white swap button with navy arrows still swaps;
 * the four airport buttons are there where the page has them and choose the airport; a chosen address stops short
 * of the swap button; a postcode's house-number prompt stays inside its box; the two-way arrow is navy; the
 * photograph sits in its frame; and the design steps aside once a price shows.
 *
 * Looks only: it presses nothing that asks for a price. Outside requests are refused; the price settings and the
 * one address lookup are invented.
 *
 *   TEST_BASE_URL=http://127.0.0.1:3000 node --import tsx scripts/check-white-quote-pages-browser.mjs
 *   PLAYWRIGHT_BROWSER=chromium (or webkit) runs one engine; both run by default. Reads the page list from out/.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, webkit } from 'playwright';
import { installLineReader } from './lib/line-reader.mjs';
import { housePrompt, housePromptOpen, whenLive } from './lib/house-prompt.mjs';
import { skipCookieConsent } from './playwright-cookie-consent.mjs';
import { routeWithSchedulePricing } from './playwright-schedule-pricing.mjs';

const base = (process.env.TEST_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const engines = process.env.PLAYWRIGHT_BROWSER ? { [process.env.PLAYWRIGHT_BROWSER]: { chromium, webkit }[process.env.PLAYWRIGHT_BROWSER] } : { chromium, webkit };
const SHOTS = 'test-results/white-quote-pages';
fs.mkdirSync(SHOTS, { recursive: true });

const NAVY = 'rgb(10, 38, 66)';
const GREEN = 'rgb(21, 146, 62)';
const CARD = 'rgb(9, 42, 70)';
const POSTCODE = 'BT99 9ZZ';
/** Names that fit one line of a heading on a phone; a longer one keeps all but its last word. */
const HEADING_NAMES = ['Belfast International', 'George Best Belfast City', 'Belfast City Airport', 'City of Derry', 'Dublin Airport', 'Dublin City', 'Belfast Cruise Terminal', 'Belfast Grand Central', 'Northern Ireland', 'Newcastle, Co. Down', 'Bangor, Co. Down'];
const INTRO_NAMES = [...HEADING_NAMES, 'Belfast International Airport', 'George Best Belfast City Airport', 'Belfast Grand Central Station', 'City of Derry Airport', 'Belfast City', 'Republic of Ireland', 'M1 tolls'];

const pages = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== '_next') walk(full); }
    else if (entry.name === 'index.html' && /<main[^>]*\sdata-white-quote/.test(fs.readFileSync(full, 'utf8')) && dir !== 'out') pages.push(`/${path.relative('out', dir)}/`);
  }
})('out');
assert.ok(pages.length >= 149, `pages to read: ${pages.length}`);

/** Runs in the page. */
function read({ headingNames, introNames }) {
  const L = window.__lines;
  const h1 = L.first('#homepage-booking-intro > h1');
  const intro = L.first('[data-d3-intro-lead]') || L.first('#homepage-booking-intro > p');
  const words = (el, names) => {
    const { words: all, lines } = L.lines(el);
    const box = L.box(el);
    return {
      lines: lines.map((line) => line.text),
      split: L.split(all, names).filter((name) => L.widthOf(el, name) <= box.width - 1),
      past: Math.max(...lines.map((line) => Math.max(line.right - box.right, box.left - line.left))),
      lone: lines.length > 1 && lines[lines.length - 1].count === 1 && lines[lines.length - 1].text.length < 9 ? lines[lines.length - 1].text : null,
      // A word with a hyphen may end a line at it ("cross-/border"), as ordinary text does.
      broken: all.filter((word) => word.broken && !word.text.includes('-')).map((word) => word.text),
    };
  };
  /** Lines that carry on a green name from the line above and then change to navy: "Airport" green, "Taxi" navy. */
  const strayGreen = () => {
    const lines = [];
    const walker = document.createTreeWalker(h1, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement.closest('.sr-only')) continue;
      const cs = getComputedStyle(node.parentElement);
      const green = (cs.webkitTextFillColor || cs.color) === 'rgb(21, 146, 62)';
      for (const found of node.nodeValue.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(node, found.index);
        range.setEnd(node, found.index + found[0].length);
        const rect = range.getClientRects()[0];
        if (!rect) continue;
        const middle = (rect.top + rect.bottom) / 2;
        const last = lines[lines.length - 1];
        if (last && Math.abs(last.middle - middle) < rect.height / 2) last.words.push({ text: found[0], green });
        else lines.push({ middle, words: [{ text: found[0], green }] });
      }
    }
    return lines.filter((line, index) => index > 0 && lines[index - 1].words.at(-1).green && line.words[0].green && line.words.some((word) => !word.green)).map((line) => line.words.map((word) => word.text).join(' '));
  };
  const color = (el) => (el ? getComputedStyle(el).webkitTextFillColor || getComputedStyle(el).color : null);
  const hero = document.querySelector('.homepage-hero');
  const card = L.first('#quote > [data-quote-presentation="homepage"]');
  const frame = getComputedStyle(hero.querySelector('.homepage-hero-layout'), '::before');
  const media = hero.querySelector('.homepage-hero-media');
  const subject = h1.querySelector('[data-hub-subject]');
  return {
    heading: words(h1, headingNames),
    intro: words(intro, introNames),
    strayGreen: strayGreen(),
    headingColor: color(h1),
    subjectColor: color(subject?.querySelector('[data-keep]') || subject),
    keepColors: [...h1.querySelectorAll('[data-keep]')].filter((el) => !el.closest('[data-hub-subject]')).map(color),
    arrow: h1.querySelector('[data-two-way-arrow]') ? getComputedStyle(h1.querySelector('[data-two-way-arrow]')).stroke : null,
    page: getComputedStyle(hero).backgroundColor,
    card: getComputedStyle(card).backgroundColor,
    photo: hero.getAttribute('data-page-photo'),
    framed: frame.content !== 'none' && frame.display !== 'none' && frame.backgroundImage.includes('url(') ? parseFloat(frame.width) : 0,
    pictured: getComputedStyle(media).display !== 'none' ? media.getBoundingClientRect().width : 0,
    column: hero.querySelector('#homepage-booking-intro > h1').getBoundingClientRect().width,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}

async function open(browser, url, width, height) {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: width < 768, hasTouch: width < 1200, locale: 'en-GB', serviceWorkers: 'block' });
  await skipCookieConsent(context);
  await routeWithSchedulePricing(context, base);
  // One made-up postcode needs a house number; every other outside request stays refused.
  await context.route((url) => url.origin !== new URL(base).origin && url.searchParams.get('q')?.replace(/\s/g, '').toUpperCase() === POSTCODE.replace(' ', ''), (route) =>
    route.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ suggestions: [], needsHouseNumber: true, postcode: POSTCODE, hint: 'Enter your house number or building name' }) }));
  const page = await context.newPage();
  const photos = new Set();
  page.on('response', (response) => { if (/\/images\/hero\/.*\.(avif|webp|jpg)/.test(response.url())) photos.add(response.url().split('/').pop()); });
  await page.goto(`${base}${url}`);
  await page.locator('#pickup').waitFor();
  if (width < 1200) await page.waitForFunction(() => document.querySelector('#quote > [data-quote-presentation="homepage"]')?.getAttribute('data-d2') === 'journey');
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(installLineReader);
  return { context, page, photos };
}

const KINDS = ['/airports/', '/airports/belfast-international/', '/locations/armagh-airport-taxis/', '/locations/newry-airport-taxis/', '/transfers/belfast-to-dublin-airport/', '/transfers/bangor-to-belfast-international/', '/transfers/dublin-to-belfast/', '/transfers/belfast-to-derry/', '/belfast-cruise-terminal-transfers/', '/belfast-grand-central-station-taxi/', '/events/', '/transfers/7-seater-airport-transfers-belfast/'];
for (const kind of KINDS) assert.ok(pages.includes(kind), `${kind} is one of the white quote pages`);

for (const [name, engine] of Object.entries(engines)) {
  const browser = await engine.launch({ headless: true, executablePath: name === 'chromium' ? process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined : undefined });
  try {
    // Every page.
    for (const [width, height] of [[390, 844], [820, 1180], [1440, 900]]) {
      const queue = [...pages];
      let withPhoto = 0;
      const faults = [];
      await Promise.all(Array.from({ length: 4 }, async () => {
        while (queue.length) {
          const url = queue.shift();
          const { context, page } = await open(browser, url, width, height);
          const seen = await page.evaluate(read, { headingNames: HEADING_NAMES, introNames: INTRO_NAMES });
          const say = (what) => faults.push(`${url}: ${what}`);
          if (seen.overflow > 0) say(`scrolls sideways by ${seen.overflow}px`);
          for (const part of ['heading', 'intro']) {
            const text = seen[part].lines.join(' / ');
            if (seen[part].split.length) say(`${part} splits ${seen[part].split.join(', ')}: ${text}`);
            if (seen[part].past > 1) say(`${part} runs ${seen[part].past.toFixed(1)}px outside its box: ${text}`);
            if (seen[part].broken.length) say(`${part} breaks a word: ${seen[part].broken.join(', ')}`);
          }
          if (seen.heading.lone) say(`heading leaves "${seen.heading.lone}" alone: ${seen.heading.lines.join(' / ')}`);
          if (seen.strayGreen.length) say(`heading changes colour part-way along a carried-on line: ${seen.strayGreen.join(', ')}`);
          if (seen.heading.lines.length > 3) say(`heading takes ${seen.heading.lines.length} lines`);
          if (seen.headingColor !== NAVY) say(`heading is ${seen.headingColor}, not navy`);
          if (seen.subjectColor && seen.subjectColor !== GREEN) say(`place name is ${seen.subjectColor}, not green`);
          if (seen.keepColors.some((color) => color !== NAVY)) say(`a name outside the green part is ${seen.keepColors.join(', ')}`);
          if (seen.arrow && seen.arrow !== NAVY) say(`two-way arrow is ${seen.arrow}: it would not show on white`);
          if (seen.page !== 'rgb(255, 255, 255)' || seen.card !== CARD) say(`page ${seen.page}, card ${seen.card}`);
          const drawn = width < 1200 ? seen.framed : seen.pictured;
          if (Boolean(seen.photo) !== drawn > 0) say(`photograph: page has "${seen.photo}", drawn ${drawn}px wide`);
          if (seen.photo) withPhoto++;
          await context.close();
        }
      }));
      assert.deepEqual(faults, [], `${name} ${width}px: ${faults.length} faults over ${pages.length} pages`);
      console.log(`PASS ${name} ${width}px: all ${pages.length} pages; ${withPhoto} with their own photograph`);
    }

    // One of each kind, closely.
    for (const [width, height] of [[320, 640], [390, 844], [820, 1180], [1200, 800], [1536, 695]]) {
      const desktop = width >= 1200;
      const swapSelector = desktop ? 'button[data-desktop-swap]' : 'button[data-d2-swap]';
      for (const url of KINDS) {
        const at = `${name} ${width}px ${url}`;
        const { context, page, photos } = await open(browser, url, width, height);
        const seen = await page.evaluate(read, { headingNames: HEADING_NAMES, introNames: INTRO_NAMES });
        assert.ok(seen.overflow <= 0, `${at}: no sideways scrolling`);
        assert.deepEqual([...seen.heading.split, ...seen.intro.split], [], `${at}: place names whole: ${seen.heading.lines.join(' / ')} | ${seen.intro.lines.join(' / ')}`);
        assert.deepEqual(seen.strayGreen, [], `${at}: no line carries on a green name and turns navy: ${seen.heading.lines.join(' / ')}`);
        assert.ok(seen.heading.past <= 1 && seen.intro.past <= 1, `${at}: words stay inside their box`);
        await page.screenshot({ path: `${SHOTS}/${name}${url.replace(/\//g, '_')}${width}.png` });

        // At most one photograph is fetched for the hero. A picture further down the page (the station photograph on the
        // Grand Central page) may use another size of the same file; it counts as the hero's only if the hero draws it.
        const below = await page.evaluate(() => [...document.querySelectorAll('main img')].filter((img) => !img.closest('.homepage-hero')).map((img) => img.currentSrc.split('/').pop()));
        const own = [...photos].filter((file) => /dusk|concept|-hero-|landmarks/.test(file) && !below.includes(file));
        assert.ok(own.length <= 1, `${at}: one hero photograph downloaded, found ${own.join(', ')}`);

        const swap = await page.evaluate((selector) => {
          const button = document.querySelector(selector);
          const cs = getComputedStyle(button);
          return { background: cs.backgroundColor, stroke: getComputedStyle(button.querySelector('svg')).stroke, label: button.getAttribute('aria-label') };
        }, swapSelector);
        assert.deepEqual(swap, { background: 'rgb(255, 255, 255)', stroke: NAVY, label: 'Swap pickup and drop-off' }, `${at}: white swap button, navy arrows`);

        // Pressing starts here: once the page answers.
        await whenLive(page);

        // The airport buttons, where the page has them.
        const picks = page.locator('[data-quick-pick]:visible');
        const count = await picks.count();
        assert.ok(count === 0 || count === 4, `${at}: four airport buttons or none (${count})`);
        if (count) {
          await page.locator('[data-quick-pick="BHD"]:visible').click();
          await page.waitForFunction(() => [...document.querySelectorAll('#pickup, #dropoff')].some((box) => /Belfast City Airport/i.test(box.value)));
          await page.evaluate(() => document.activeElement?.blur());
          const chosen = await page.evaluate((selector) => {
            const box = [...document.querySelectorAll('#pickup, #dropoff')].find((el) => /Belfast City Airport/i.test(el.value));
            const r = box.getBoundingClientRect();
            const cs = getComputedStyle(box);
            return { id: box.id, value: box.value, end: r.right - parseFloat(cs.paddingRight), swap: document.querySelector(selector).getBoundingClientRect().left };
          }, swapSelector);
          if (!desktop) assert.ok(chosen.end <= chosen.swap + 0.5, `${at}: the chosen airport ends at ${chosen.end.toFixed(1)}px, before the swap button at ${chosen.swap.toFixed(1)}px`);
          await page.locator(swapSelector).click();
          await page.waitForFunction(({ id, value }) => document.getElementById(id === 'pickup' ? 'dropoff' : 'pickup').value === value, chosen);
        }

        // Return journeys: no label sits under the box above it.
        await page.locator('button:visible', { hasText: /^Return/ }).first().click();
        await page.waitForTimeout(300);
        const close = await page.evaluate(() => {
          const drawn = (el) => el.getClientRects().length > 0 && el.getBoundingClientRect().width > 3 && getComputedStyle(el).visibility !== 'hidden';
          const boxes = [...document.querySelectorAll('#quote [data-schedule-control], #quote #pickup')].filter(drawn).map((el) => (el.id === 'pickup' ? el.parentElement : el).getBoundingClientRect());
          return [...document.querySelectorAll('#quote [data-quote-schedule] label, #quote label[for="dropoff"]')].filter(drawn).map((label) => {
            const range = document.createRange();
            range.selectNodeContents(label);
            const text = range.getBoundingClientRect();
            const above = boxes.filter((box) => box.left < text.right && box.right > text.left && box.top < text.top).map((box) => box.bottom);
            return text.width > 8 && above.length ? { label: label.textContent.trim(), gap: text.top - Math.max(...above) } : null;
          }).filter((entry) => entry && entry.gap < 2);
        });
        assert.deepEqual(close.filter((entry) => desktop || !/^Drop-off/.test(entry.label)), [], `${at}: every label clears the box above it`);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${at}: no sideways scrolling with the return fields open`);
        await context.close();

        // A postcode on its own: the house-number prompt stays inside its box.
        if ([390, 1536].includes(width)) {
          const again = await open(browser, url, width, height);
          // Typed before the page answers, the postcode is wiped and the prompt never opens (lib/house-prompt.mjs).
          const waited = await whenLive(again.page);
          if (waited) console.log(`NOTE ${at}: waited ${waited}ms after the page opened for it to answer, then typed the postcode`);
          await again.page.locator('#pickup').fill(POSTCODE);
          await housePromptOpen(again.page);
          const prompt = await again.page.evaluate(housePrompt);
          assert.ok(prompt.parts.label !== undefined, `${at}: the house-number prompt opens for a postcode on its own (the pickup box holds "${prompt.typed}")`);
          for (const [part, bottom] of Object.entries(prompt.parts)) assert.ok(bottom !== undefined && bottom <= prompt.box.bottom + 0.5, `${at}: the house-number prompt's ${part} is inside its address box (${bottom}, box ends at ${prompt.box.bottom})`);
          for (const [what, top] of Object.entries(prompt.below)) if (top !== null) assert.ok(top >= prompt.box.bottom - 0.5, `${at}: the ${what} starts under the open prompt (${top}, box ends at ${prompt.box.bottom})`);
          await again.page.screenshot({ path: `${SHOTS}/${name}${url.replace(/\//g, '_')}${width}-house.png` });

          // Once a price shows, the page's existing design is back.
          const later = await again.page.evaluate(() => {
            const mark = document.createElement('div');
            mark.setAttribute('data-quote-results', '');
            document.querySelector('.homepage-hero').appendChild(mark);
            return getComputedStyle(document.querySelector('#quote > [data-quote-presentation="homepage"]')).backgroundColor;
          });
          assert.notEqual(later, CARD, `${at}: the navy card steps aside for the results`);
          await again.context.close();
        }
        console.log(`PASS ${at}: ${seen.heading.lines.join(' / ')}${count ? '; airport buttons choose and swap' : ''}`);
      }
    }
  } finally {
    await browser.close();
  }
}
console.log(`White quote pages browser check passed (${Object.keys(engines).join(', ')}).`);
