/**
 * Integrated preview for issue #1390: the two journey rows inside the real home page quote card.
 *
 *   npm run dev                      (in another terminal; any local build of the site works)
 *   TEST_BASE_URL=http://localhost:3000 npx tsx scripts/preview-website-return-legs.mjs --screenshots docs/quote-clarity-1390
 *
 * PLAYWRIGHT_BROWSER=webkit runs it in the Safari engine (the "Homepage booking review" checks run
 * both). PLAYWRIGHT_CHANNEL=chrome or CHROME_PATH uses an installed Chrome in place of Playwright's
 * own Chromium.
 *
 * Opens the real page in a browser, asks for a return quote and looks at the price breakdown on a
 * phone, a tablet and a desktop. Every request that leaves the local site is answered here or
 * refused: the quote reply comes from the real calculator with the default settings, so the
 * figures are the ones the quote service would send for the same fictional journey. Nothing is
 * sent to a live service, and no customer data is used.
 *
 * It checks, at each width, that the outbound and return rows are on screen, that they add up to
 * the "Amount payable" beside them to the penny, that nothing overflows sideways or is cut off,
 * that every line is readable in the colour the browser actually paints (Safari paints
 * -webkit-text-fill-color over `color`), and that a one-way quote shows no rows.
 */
import { chooseVehicle } from './playwright-choose-vehicle.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium, webkit } from 'playwright';
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from '../shared/owner-pricing-config';
import { calculateQuote } from '../src/lib/quote';
import { skipCookieConsent } from './playwright-cookie-consent.mjs';
import { setQuoteCount } from './playwright-quote-count.mjs';

const base = process.env.TEST_BASE_URL || 'http://localhost:3000';
const engine = process.env.PLAYWRIGHT_BROWSER || 'chromium';
const shotsAt = process.argv.indexOf('--screenshots');
const output = shotsAt > -1 ? process.argv[shotsAt + 1] : null;
if (output) await fs.mkdir(output, { recursive: true });

const ROUTE = { distanceKm: 28.4, durationMinutes: 32 };
const pence = (text) => Math.round(Number(String(text).replace(/[£,]/g, '')) * 100);
/** The next Wednesday and the Saturday after it, at least five days out: a weekday out and a weekend night back. */
const outbound = (() => { const at = new Date(Date.now() + 5 * 86400000); while (at.getUTCDay() !== 3) at.setUTCDate(at.getUTCDate() + 1); return at; })();
const outboundDate = outbound.toISOString().slice(0, 10);
const returnDate = new Date(outbound.getTime() + 3 * 86400000).toISOString().slice(0, 10);

assert.ok(engine === 'chromium' || engine === 'webkit', `PLAYWRIGHT_BROWSER must be chromium or webkit, not "${engine}"`);
const launch = engine === 'webkit'
  ? () => webkit.launch()
  : () => chromium.launch(
      process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH }
        : process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL }
          : {},
    );
const browser = await launch();
const results = [];
try {
  for (const [width, size] of [[390, 'phone-390'], [820, 'tablet-820'], [1440, 'desktop-1440']]) {
    for (const returning of [true, false]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce', deviceScaleFactor: width === 390 ? 2 : 1 });
      await skipCookieConsent(context);
      const settings = defaultOwnerPricingSettings();
      await context.addInitScript((value) => localStorage.setItem('matni:preview-pricing-settings', JSON.stringify(value)), settings);
      const replies = [];
      await context.route('**/*', async (route) => {
        const req = route.request(), url = new URL(req.url());
        if (url.origin === new URL(base).origin) return route.continue();
        const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
        if (url.pathname.includes('/route/v1/driving')) {
          return json({ code: 'Ok', routes: [{ distance: ROUTE.distanceKm * 1000, duration: ROUTE.durationMinutes * 60, geometry: { coordinates: [[-5.9302, 54.5964], [-6.2158, 54.6575]], type: 'LineString' } }] });
        }
        if (url.pathname === '/pricing/public') return json({ config: toPublicOwnerPricingConfig(settings) });
        if (url.pathname === '/quote/availability') return json({ blocked: false, available: true, alternativeTimes: [] });
        if (url.pathname === '/quote/calculate') {
          const body = req.postDataJSON();
          // The same calculator the quote service runs, with the default settings.
          const quote = calculateQuote(
            body.pickupAddress, 'BFS', body.vehicleType, body.returnJourney === true,
            { outboundDate: body.outboundDate, outboundTime: body.outboundTime, returnDate: body.returnDate, returnTime: body.returnTime },
            ROUTE, false,
          );
          if (!quote) return json({ ok: false, reason: 'vehicle_unavailable', message: 'Not available in this preview' }, 409);
          const reply = { ok: true, ...quote, amountLabel: `£${quote.amount}`, vehicleType: body.vehicleType, returnJourney: body.returnJourney === true, ...ROUTE };
          replies.push(reply);
          return json(reply);
        }
        // Anything else (maps, analytics, fonts, payments, messaging) is refused.
        return route.abort();
      });
      const page = await context.newPage();
      // The development build's own badge is not part of the site.
      await page.addInitScript(() => {
        const hide = () => { const style = document.createElement('style'); style.textContent = 'nextjs-portal{display:none!important}'; document.head?.appendChild(style); };
        if (document.head) hide(); else document.addEventListener('DOMContentLoaded', hide);
      });
      await page.goto(`${base}/?previewJourney=bfs`);
      await page.waitForFunction(() => document.getElementById('pickup')?.value.includes('City Hall'));
      await page.evaluate(() => document.fonts.ready);
      if (returning) await page.getByRole('button', { name: /Return.*5%/i }).click();
      await setQuoteCount(page, 'passengers', 2);
      await setQuoteCount(page, 'suitcases', 0);
      await page.locator('#date').fill(outboundDate);
      await page.locator('#time').fill('12:00');
      if (returning) {
        await page.locator('#returnDate').fill(returnDate);
        await page.locator('#returnTime').fill('22:30');
      }
      await page.getByRole('button', { name: /Get My Fixed Price/ }).last().click(); await chooseVehicle(page);
      await page.getByRole('button', { name: /BOOK THIS TRANSFER.*£|Continue (?:with|to booking)/i }).waitFor();
      await page.waitForTimeout(1200);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false, `${width}px: nothing overflows sideways`);

      if (!returning) {
        assert.equal(await page.locator('[data-return-journey-amounts]').count(), 0, `${width}px: a one-way quote shows no journey rows`);
        results.push({ width, journey: 'one-way', rows: 0 });
        await context.close();
        continue;
      }

      const box = page.locator(width < 768 ? '[data-homepage-return-breakdown]' : '[data-homepage-return-breakdown-desktop]');
      await box.waitFor();
      const rows = box.locator('[data-return-journey-amounts]');
      await rows.waitFor();
      await rows.scrollIntoViewIfNeeded();
      const shown = await box.evaluate((el) => ({
        payable: el.querySelector('[data-breakdown-amount-payable] dd')?.textContent ?? '',
        outbound: el.querySelector('[data-return-journey-amount="outbound"] dd')?.textContent ?? '',
        back: el.querySelector('[data-return-journey-amount="return"] dd')?.textContent ?? '',
        text: el.querySelector('[data-return-journey-amounts]')?.textContent ?? '',
        rowsVisible: (() => { const r = el.querySelector('[data-return-journey-amounts]')?.getBoundingClientRect(); return Boolean(r && r.width > 0 && r.height > 0); })(),
        // No row is cut off or pushed outside its box.
        clipped: [...el.querySelectorAll('[data-return-journey-amounts] dd, [data-return-journey-amounts] dt')].some((node) => node.scrollWidth > node.clientWidth + 1),
        insideBox: (() => { const outer = el.getBoundingClientRect(); const inner = el.querySelector('[data-return-journey-amounts]')?.getBoundingClientRect(); return Boolean(inner && inner.left >= outer.left - 1 && inner.right <= outer.right + 1 && inner.bottom <= outer.bottom + 1); })(),
      }));
      assert.ok(shown.rowsVisible, `${width}px: the two journey rows are on screen`);
      assert.equal(pence(shown.outbound) + pence(shown.back), pence(shown.payable), `${width}px: ${shown.outbound} + ${shown.back} is the amount payable ${shown.payable}`);
      assert.match(shown.text, new RegExp(`Together ${shown.payable.replace('.', '\\.')}, the amount payable\\.`), `${width}px`);
      assert.equal(shown.clipped, false, `${width}px: no amount or label is cut off`);
      assert.ok(shown.insideBox, `${width}px: the rows sit inside the breakdown box`);
      // The reply the page was given is where the amounts come from: each journey's own fare.
      const reply = replies.findLast((entry) => entry.returnJourney);
      assert.ok(reply && reply.outboundOneWayBeforeAccessGbp !== reply.returnOneWayBeforeAccessGbp, 'the two journeys are priced differently in this example');
      assert.notEqual(pence(shown.outbound), pence(shown.back), `${width}px: not half of the total each`);
      // Every line of the rows is readable in the colour the browser paints, on the background it
      // is painted on. Colours are read back through a canvas, so rgb(), color(srgb ...) and oklab()
      // values all compare the same way in Chromium and in the Safari engine.
      const contrast = await box.evaluate((el) => {
        const canvas = document.createElement('canvas');
        canvas.width = 1; canvas.height = 1;
        const ink = canvas.getContext('2d', { willReadFrequently: true });
        const rgba = (value) => {
          ink.clearRect(0, 0, 1, 1);
          ink.fillStyle = '#000';
          ink.fillStyle = value;
          ink.fillRect(0, 0, 1, 1);
          const [r, g, b, a] = ink.getImageData(0, 0, 1, 1).data;
          return [r, g, b, a / 255];
        };
        const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3]));
        const luminance = ([r, g, b]) => { const f = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
        // The backgrounds behind a line, nearest first, down to the first solid one (or the white page).
        const backgroundOf = (node) => {
          const layers = [];
          for (let at = node; at; at = at.parentElement) {
            const colour = rgba(getComputedStyle(at).backgroundColor);
            if (colour[3] > 0) layers.push(colour);
            if (colour[3] >= 0.99) break;
          }
          return layers.reverse().reduce((under, layer) => over(layer, under), [255, 255, 255]);
        };
        return [...el.querySelectorAll('[data-return-journey-amounts] p, [data-return-journey-amounts] dt, [data-return-journey-amounts] dd')].map((node) => {
          const style = getComputedStyle(node);
          // Text is painted in -webkit-text-fill-color when one is set, whatever `color` says.
          const fill = rgba(style.webkitTextFillColor || style.color);
          const background = backgroundOf(node);
          const a = luminance(over(fill, background)), b = luminance(background);
          return {
            text: node.textContent.trim().slice(0, 40),
            ratio: Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 10) / 10,
          };
        });
      });
      assert.ok(contrast.length >= 5, `${width}px: the heading, both rows and the total line were measured (${contrast.length} lines)`);
      for (const line of contrast) assert.ok(line.ratio >= 4.5, `${width}px: "${line.text}" has a contrast of ${line.ratio}:1 against its box (4.5:1 needed)`);
      if (output) {
        // Flat interface pictures compress well with a colour palette; without sharp the full PNG is kept.
        const save = async (name, shot) => {
          const small = await import('sharp').then(({ default: sharp }) => sharp(shot).png({ palette: true, quality: 90, effort: 9 }).toBuffer()).catch(() => shot);
          await fs.writeFile(path.join(output, name), small);
          console.log(`saved ${path.join(output, name)} (${Math.round(small.length / 1024)} KB)`);
        };
        await save(`4-website-quote-card-${size}.png`, await page.screenshot({ type: 'png' }));
        await save(`4-website-quote-breakdown-${size}.png`, await box.screenshot({ type: 'png' }));
      }
      results.push({ width, journey: 'return', payable: shown.payable, outbound: shown.outbound, return: shown.back, weakestContrast: Math.min(...contrast.map((line) => line.ratio)) });
      await context.close();
    }
  }
} finally {
  await browser.close();
}
console.table(results);
console.log(`\nWebsite journey rows: checked in ${engine} at 390, 820 and 1440 pixels.`);
