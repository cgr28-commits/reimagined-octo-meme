/**
 * Owner-authorised wording exceptions S1, S3a, S4, S5 (21 Dec 2026): before/after screenshots and checks
 * against static exports. Every non-static request is blocked; no live calls.
 *
 * Usage: node --import tsx scripts/check-private-transfer-wording-pages.mjs <outDir> <label>
 *   EXPECT_NEW=0 for the unchanged base build (before screenshots).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const pw = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(`${process.env.PLAYWRIGHT_MODULE}/index.mjs`).href : 'playwright');
const engine = process.env.PLAYWRIGHT_BROWSER || 'chromium';
const root = path.resolve(process.argv[2] || 'out');
const label = process.argv[3] || 'after';
const expectNew = process.env.EXPECT_NEW !== '0';
const shots = path.resolve('test-results/private-transfer-wording', engine === 'chromium' ? label : `${label}-${engine}`);
const base = 'http://localhost:3000';
await fs.mkdir(shots, { recursive: true });

const PAGES = [
  { id: 'homepage', path: '/', find: /pre-booked (private )?(airport )?transfers/i, now: /pre-booked private (airport )?transfers/i, was: /pre-booked airport transfers/i },
  { id: 'belfast-city', path: '/airports/belfast-city/', find: /Book a Belfast City Airport taxi/, now: /Every transfer is private, with the vehicle reserved exclusively for you and your travelling party\./, was: /Titanic Quarter\. It suits/ },
  { id: 'prices', path: '/airport-transfer-prices/', find: /The price for your journey comes from the quote/, now: /It covers the whole vehicle for you and your travelling party, not a price per passenger\./, was: /suitcases\. This page explains/ },
  { id: 'events', path: '/events/', find: /We.ll take you there and bring you home afterwards/, now: /bring you home afterwards, in a vehicle reserved exclusively for your group\./, was: /bring you home afterwards\. / },
];
const WIDTHS = [320, 375, 390, 430, 768, 1024, 1440];
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
const browser = await pw[engine].launch(engine === 'chromium' ? { args: ['--no-sandbox'], ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) } : {});
const results = [];
try {
  for (const pg of PAGES) for (const width of WIDTHS) {
    const mobile = width < 768;
    const context = await browser.newContext({ viewport: { width, height: mobile ? 844 : 900 }, locale: 'en-GB', reducedMotion: 'reduce', ...(mobile ? { userAgent: IPHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
    await context.route('**/*', async (route) => {
      const u = new URL(route.request().url());
      if (u.origin !== base) return route.abort();
      try {
        const file = path.resolve(root, '.' + decodeURIComponent(u.pathname) + (u.pathname.endsWith('/') ? 'index.html' : ''));
        if (!file.startsWith(root + path.sep)) throw Error('path');
        return route.fulfill({ body: await fs.readFile(file), contentType: ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.avif': 'image/avif', '.woff2': 'font/woff2', '.mp4': 'video/mp4' })[path.extname(file)] || 'application/octet-stream' });
      } catch { return route.fulfill({ status: 404, body: '' }); }
    });
    const page = await context.newPage();
    const name = `${pg.id}-${width}`;
    await page.goto(base + pg.path, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Decline all', exact: true }).click({ timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(800);
    const r = await page.evaluate(({ src }) => {
      const find = new RegExp(src.find, src.flags);
      const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
      // The innermost visible element holding the intro text.
      const all = [...document.querySelectorAll('main p, main span')].filter((el) => visible(el) && find.test(el.textContent));
      const el = all.find((e) => ![...e.children].some((c) => all.includes(c))) || null;
      if (el) el.scrollIntoView({ block: 'center' });
      const box = el?.getBoundingClientRect();
      return { overflow: document.documentElement.scrollWidth > window.innerWidth, text: el ? el.closest('p')?.textContent.replace(/\s+/g, ' ').trim() ?? el.textContent.trim() : null, clipped: box ? box.right > window.innerWidth + 1 : null, h1: document.querySelector('h1')?.textContent.replace(/\s+/g, ' ').trim(), title: document.title, description: document.querySelector('meta[name="description"]')?.content ?? null, canonical: document.querySelector('link[rel="canonical"]')?.href ?? null, jsonld: [...document.querySelectorAll('script[type="application/ld+json"]')].map((s) => s.textContent).join('\n') };
    }, { src: { find: pg.find.source, flags: pg.find.flags } });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(shots, `${name}.png`) });
    assert.ok(r.text, `${name}: intro text visible`);
    assert.equal(r.overflow, false, `${name}: horizontal overflow`);
    assert.equal(r.clipped, false, `${name}: intro clipped`);
    assert.match(r.text, expectNew ? pg.now : pg.was, `${name}: wording`);
    results.push({ name, ...r });
    console.log(`PASS ${name}: ${r.text.slice(0, 140)}`);
    await context.close();
  }
} finally { await browser.close(); }
await fs.writeFile(path.join(shots, 'report.json'), JSON.stringify(results, null, 2));
console.log(`All ${results.length} wording page checks passed (${label}, ${engine}).`);
