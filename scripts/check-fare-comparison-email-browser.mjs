/**
 * The fare comparison box in the "Quote saved" email, in a browser (issue #1416).
 *
 *   node --import tsx scripts/check-fare-comparison-email-browser.mjs
 *
 * Pictures blocked, as many mail apps do, at phone, tablet and desktop reading widths, and with larger text. This
 * shows the HTML holds together in Chrome's and Safari's engines. It is not proof of how Outlook or Gmail draw it.
 *   PLAYWRIGHT_BROWSER=webkit   the Safari engine.   SHOTS=<folder>   keeps the pictures.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium, webkit } from 'playwright';
import { renderBrandedEmail } from '../shared/branded-email-template';
import { installLineReader } from './lib/line-reader.mjs';

const engine = process.env.PLAYWRIGHT_BROWSER || 'chromium';
const SHOTS = process.env.SHOTS || 'test-results/email-readability/fare-comparison';
fs.mkdirSync(SHOTS, { recursive: true });
const dublin = { label: 'Illustrative NI metered fare', range: '£360–£377', basis: 'New Year’s Day tariff · 0–30 min waiting', notes: ['NI tariff illustration only, not a cross-border fare.', 'Excludes tolls and airport charges.'] };
const box = (more = {}) => ({ title: 'Fixed fare vs metered fare', fixedFareLabel: '£283', comparison: dublin, details: [], points: ['24/7 service · guaranteed collection once confirmed', 'Driver’s contact details normally 24 hours before pickup', 'No extra charge for traffic'], ...more });
const irish = { label: 'Illustrative Irish metered fare', range: '£287–£307', euro: '€345–€368', basis: 'Premium rate · 0–30 min waiting', notes: ['Irish rates, whole route: illustration, not a cross-border fare.', 'Excludes booking and passenger fees, tolls and airport charges.', 'Pounds at ECB rate, 30 Dec.'] };
const cases = {
  'irish-only': box({ comparison: irish }),
  'irish-and-ni': box({ comparison: { ...dublin, also: irish } }),
  'irish-return': box({ fixedFareLabel: '£1,234.50', comparison: { ...dublin, label: `${dublin.label}, both journeys`, range: '£1,204–£1,268', also: { ...irish, label: `${irish.label}, both journeys`, range: '£1,005–£1,058', euro: '€1,204–€1,268', basis: 'Standard to Premium rate out, Special rate back · 0–30 min waiting each way' } } }),
  'one-way': box(),
  return: box({ fixedFareLabel: '£513', comparison: { ...dublin, label: `${dublin.label}, both journeys`, range: '£590–£615', basis: 'Rate 1 out and Rate 4 back · 0–30 min waiting each way' }, details: ['Outbound £243.13; return £269.87.'] }),
  'long-amounts': box({ fixedFareLabel: '£1,234.50', comparison: { ...dublin, range: '£1,204–£1,268' } }),
  'out-of-area': box({ fixedFareLabel: '£95.50', comparison: { label: 'Estimated NI metered fare', range: '£100–£117', basis: 'Rate 1 to Rate 4, as your journey is close to a change of rate · 0–30 min waiting', notes: ['Excludes tolls and airport charges.', 'Includes the meter’s £1 for each passenger after the fourth.'] }, details: ['Our service is based in Belfast. For pickups outside the Belfast area, your fixed quote takes into account any necessary travel to reach you.'] }),
  'no-figure': box({ title: 'Book with confidence', comparison: null }),
};

/** Runs in the page: anything cut, split, too small, hard to read or outside the box. */
function look({ title, scale }) {
  const heading = [...document.querySelectorAll('div')].find((el) => !el.children.length && el.textContent === title);
  const box = heading.closest('table');
  if (scale !== 1) for (const el of box.querySelectorAll('div, td')) el.style.fontSize = `${parseFloat(getComputedStyle(el).fontSize) * scale}px`;
  const outer = box.getBoundingClientRect(), faults = [], tiles = [];
  if (outer.right > innerWidth + 1 || box.scrollWidth > Math.ceil(outer.width) + 1) faults.push('wider than the screen');
  const luminance = (value) => {
    const [r, g, b] = value.match(/[\d.]+/g).slice(0, 3).map((c) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const el of box.querySelectorAll('div, td')) {
    const words = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 1) ? el.textContent.trim() : '';
    if (!words) continue;
    const cs = getComputedStyle(el), r = el.getBoundingClientRect();
    if (el.scrollWidth > el.clientWidth + 1 || r.right > outer.right + 1) faults.push(`cut: ${words}`);
    if (parseFloat(cs.fontSize) < 12.9) faults.push(`small: ${words}`);
    let back = el;
    while (back && /rgba\(0, 0, 0, 0\)|transparent/.test(getComputedStyle(back).backgroundColor)) back = back.parentElement;
    const [a, b] = [luminance(cs.color), luminance(getComputedStyle(back).backgroundColor)].sort((x, y) => y - x);
    if ((a + 0.05) / (b + 0.05) < 4.5) faults.push(`hard to read: ${words}`);
    for (const word of window.__lines.words(el)) if (/[£€]/.test(word.text) && word.broken) faults.push(`split: ${word.text}`);
    if (/^[£€]/.test(words) && cs.whiteSpace === 'nowrap' && cs.fontWeight === '800') { const t = el.closest('td').getBoundingClientRect(); tiles.push({ left: t.left, right: t.right, top: t.top, bottom: t.bottom }); }
  }
  if (tiles.length === 2) {
    const beside = Math.abs(tiles[0].top - tiles[1].top) < 2;
    if ((beside ? tiles[1].left - tiles[0].right : tiles[1].top - tiles[0].bottom) < 4) faults.push('the two prices touch');
    return { faults, tiles: 2, beside, height: outer.height };
  }
  for (const [i, a] of tiles.entries()) for (const b of tiles.slice(i + 1)) if (a.left < b.right + 4 && b.left < a.right + 4 && a.top < b.bottom + 4 && b.top < a.bottom + 4) faults.push('two prices touch');
  return { faults, tiles: tiles.length, height: outer.height };
}

const browser = await { chromium, webkit }[engine].launch({ executablePath: engine === 'chromium' ? process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined : undefined });
let seenCount = 0;
try {
  for (const [name, fareComparison] of Object.entries(cases)) {
    const { html } = renderBrandedEmail({ subject: 'Test', eyebrow: 'Saved quote', headline: 'Hi Alex, your quote is saved', paragraphs: ['Thanks for requesting a quote.'], button: { label: 'Book now at £283', url: 'https://www.myairporttaxini.co.uk/book-quote/' }, fareComparison });
    for (const [width, scale] of [[320, 1], [375, 1], [390, 1], [430, 1], [600, 1], [768, 1], [1024, 1], [390, 1.3], [1024, 1.3]]) for (const colorScheme of width === 390 ? ['light', 'dark'] : ['light']) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme });
      await page.route('**/*', (route) => route.abort());
      await page.setContent(html);
      await page.evaluate(installLineReader);
      const at = `${engine} ${name} ${width}px${scale === 1 ? '' : ` text x${scale}`} ${colorScheme}`;
      const seen = await page.evaluate(look, { title: fareComparison.title, scale });
      if (scale === 1 && [320, 390, 768].includes(width)) await page.screenshot({ path: `${SHOTS}/${engine}-${name}-${width}-${colorScheme}.png`, fullPage: true });
      assert.deepEqual(seen.faults, [], at);
      assert.equal(seen.tiles, fareComparison.comparison ? (fareComparison.comparison.also ? 3 : 2) : 0, at);
      if (fareComparison.comparison && !fareComparison.comparison.also && (width >= 600 || (scale === 1 && ['one-way', 'return'].includes(name)))) assert.ok(seen.beside, `${at}: side by side`);
      seenCount += 1;
      await page.close();
    }
    console.log(`PASS ${engine} ${name}`);
  }
} finally {
  await browser.close();
}
console.log(`Fare comparison email: ${seenCount} renderings checked (${engine}).`);
