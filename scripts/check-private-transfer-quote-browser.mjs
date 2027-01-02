/**
 * C1 + C2 browser review: the instant quote result on phones, tablet and desktop, against the static
 * export in ./out with every service call intercepted (fictional journeys, no live calls or writes).
 *
 * Usage: node --import tsx scripts/check-private-transfer-quote-browser.mjs [outDir] [label]
 *   PLAYWRIGHT_BROWSER=webkit runs it in WebKit (Safari's engine); default chromium.
 *   EXPECT_PRIVATE_NOTE=0 runs it against a build without the new wording (before screenshots).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const pw = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(`${process.env.PLAYWRIGHT_MODULE}/index.mjs`).href : 'playwright');
const engine = process.env.PLAYWRIGHT_BROWSER || 'chromium';
const browserType = pw[engine];
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from '../shared/owner-pricing-config.ts';
import { DEFAULT_SAVE_QUOTE_SETTINGS } from '../shared/save-quote-settings.ts';
import { SALOON_VEHICLE, ESTATE_VEHICLE, MINIBUS_VEHICLE } from '../src/lib/vehicle-selection.ts';

const root = path.resolve(process.argv[2] || 'out');
const label = process.argv[3] || 'after';
const expectNote = process.env.EXPECT_PRIVATE_NOTE !== '0';
const shots = path.resolve('test-results/private-transfer-quote', engine === 'chromium' ? label : `${label}-${engine}`);
const base = 'http://localhost:3000';
await fs.mkdir(shots, { recursive: true });

const BELFAST = { pickupLabel: 'Belfast City Hall, Belfast BT1 5GS, UK', pickupPlaceName: 'Belfast City Hall', pickupCountryCode: 'GB', pickupPostalCode: 'BT1 5GS', pickupPlaceId: 'city-hall', pickupLat: 54.5966472, pickupLng: -5.9300677 };
const DUB = { dropoffLabel: 'Dublin Airport (DUB), Co. Dublin, Ireland', dropoffPlaceId: 'airport-dub', dropoffLat: 53.4264, dropoffLng: -6.2499, airportCode: 'DUB', isAirportTrip: true, isFromAirport: false, tripLabel: 'Airport transfer' };
const DUBLIN_CITY = { dropoffLabel: 'Trinity College Dublin, College Green, Dublin 2, Ireland', dropoffPlaceName: 'Trinity College Dublin', dropoffCountryCode: 'IE', dropoffPlaceId: 'trinity', dropoffLat: 53.3438, dropoffLng: -6.2546, isAirportTrip: false, isFromAirport: false, tripLabel: 'Transfer' };
const ARENA = { dropoffLabel: 'SSE Arena Belfast, Queens Quay, Belfast BT3 9QQ, UK', dropoffPlaceName: 'SSE Arena Belfast', dropoffCountryCode: 'GB', dropoffPostalCode: 'BT3 9QQ', dropoffPlaceId: 'sse-arena', dropoffLat: 54.6036, dropoffLng: -5.9165, isAirportTrip: false, isFromAirport: false, tripLabel: 'Transfer' };
const oneWay = { returnJourney: false, returnDate: '', returnTime: '' };
// Mocked road routes (approximate): city centre → Dublin Airport, → Dublin city, → SSE Arena.
const ROUTE = { dub: { km: 160, minutes: 115, to: [-6.2499, 53.4264] }, city: { km: 168, minutes: 125, to: [-6.2546, 53.3438] }, arena: { km: 2.6, minutes: 8, to: [-5.9165, 54.6036] } };

const ALL_SCENARIOS = [
  { id: 'saloon-airport-oneway', route: ROUTE.dub, amount: 255, journey: { ...BELFAST, ...DUB, ...oneWay, tripDate: '2027-03-03', tripTime: '06:00', passengers: 2, suitcases: 2, vehicle: SALOON_VEHICLE } },
  { id: 'estate-city-return', route: ROUTE.city, amount: 470, journey: { ...BELFAST, ...DUBLIN_CITY, tripDate: '2027-03-03', tripTime: '09:00', returnJourney: true, returnDate: '2027-03-05', returnTime: '17:00', passengers: 3, suitcases: 4, vehicle: ESTATE_VEHICLE } },
  { id: '7seater-airport-return', route: ROUTE.dub, amount: 610, journey: { ...BELFAST, ...DUB, tripDate: '2027-03-03', tripTime: '06:00', returnJourney: true, returnDate: '2027-03-10', returnTime: '15:00', passengers: 6, suitcases: 4, vehicle: MINIBUS_VEHICLE } },
  { id: 'event-saloon', route: ROUTE.arena, amount: 255, journey: { ...BELFAST, ...ARENA, ...oneWay, tripDate: '2027-03-03', tripTime: '18:30', passengers: 4, suitcases: 0, vehicle: SALOON_VEHICLE, eventTransfer: true }, share: '£63.75 each for your group of 4', oldShare: '£63.75 each for 4 sharing' },
  { id: 'event-uneven', route: ROUTE.arena, amount: 250, journey: { ...BELFAST, ...ARENA, ...oneWay, tripDate: '2027-03-03', tripTime: '18:30', passengers: 3, suitcases: 0, vehicle: SALOON_VEHICLE, eventTransfer: true }, share: 'About £83.33 each for your group of 3', oldShare: 'About £83.33 each for 3 sharing' },
  { id: 'festive-airport', route: ROUTE.dub, amount: 298, journey: { ...BELFAST, ...DUB, ...oneWay, tripDate: '2027-12-24', tripTime: '06:00', passengers: 2, suitcases: 2, vehicle: SALOON_VEHICLE } },
  { id: 'smart-journey', route: ROUTE.dub, amount: 255, smartJourney: true, journey: { ...BELFAST, ...DUB, ...oneWay, tripDate: '2027-03-03', tripTime: '06:00', passengers: 2, suitcases: 2, vehicle: SALOON_VEHICLE } },
];
const SCENARIOS = process.env.SCENARIOS ? ALL_SCENARIOS.filter((s) => process.env.SCENARIOS.split(',').includes(s.id)) : ALL_SCENARIOS;
// 360 is the commonest Android width; it sits between the narrow-phone layout (under 340) and the iPhone widths (#1395).
const WIDTHS = process.env.WIDTHS ? process.env.WIDTHS.split(',').map(Number) : [320, 360, 375, 390, 430, 820, 1440];
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
const pricing = defaultOwnerPricingSettings();
pricing.minibus = { ...pricing.minibus, publicEnabled: true };
const token = 'b'.repeat(48);
const browser = await browserType.launch(engine === 'chromium' ? { args: ['--no-sandbox'], ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) } : {});
const report = [];
// BASELINE_REPORT: report.json from a run against the unchanged base build (EXPECT_PRIVATE_NOTE=0).
const baseline = process.env.BASELINE_REPORT
  ? Object.fromEntries(JSON.parse(await fs.readFile(process.env.BASELINE_REPORT, 'utf8')).map((r) => [r.name, r]))
  : {};
try {
  for (const sc of SCENARIOS) {
    const amountLabel = `£${sc.amount.toFixed(2)}`;
    const quote = { reference: 'MAT-TEST-7777', token, customerName: '', customerEmail: '', status: 'saved', createdAt: '2026-12-21T09:00:00Z', expiresAt: '2026-12-28T09:00:00Z', expiresAtLabel: '28 December 2026', amount: sc.amount, amountLabel, currency: 'GBP', journey: sc.journey, bookUrl: `${base}/quote/#t=${token}` };
    for (const width of WIDTHS) {
      const mobile = width < 768;
      const context = await browser.newContext({ viewport: { width, height: mobile ? 844 : 900 }, locale: 'en-GB', timezoneId: 'Europe/London', reducedMotion: 'reduce', ...(mobile ? { userAgent: IPHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
      const errors = []; const mutations = []; let whatsappText = '';
      await context.route('**/*', async (route) => {
        const req = route.request(); const u = new URL(req.url());
        const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
        if (u.origin === base) {
          try {
            const file = path.resolve(root, '.' + u.pathname + (u.pathname.endsWith('/') ? 'index.html' : ''));
            if (!file.startsWith(root + path.sep)) throw Error('path');
            return route.fulfill({ body: await fs.readFile(file), contentType: ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' })[path.extname(file)] || 'application/octet-stream' });
          } catch { return route.fulfill({ status: 404, body: '' }); }
        }
        if (u.pathname === '/saved-quotes/settings') return json(DEFAULT_SAVE_QUOTE_SETTINGS);
        if (u.pathname === '/saved-quotes/by-token') return json({ ok: true, quote, canBook: true });
        if (u.pathname === '/saved-quotes' && req.method() === 'POST') {
          const body = req.postDataJSON();
          return json({ ok: true, token, reference: quote.reference, amount: sc.amount, amountLabel, expiresAt: quote.expiresAt, expiresAtLabel: quote.expiresAtLabel, email: body.customerEmail, emailSent: false, quoteUrl: quote.bookUrl, quote: { ...quote, ...body } });
        }
        if (u.pathname === '/pricing/public') return json({ config: toPublicOwnerPricingConfig(pricing) });
        if (u.pathname.includes('/route/v1/driving')) return json({ code: 'Ok', routes: [{ distance: sc.route.km * 1000, duration: sc.route.minutes * 60, geometry: { coordinates: [[-5.93, 54.597], sc.route.to], type: 'LineString' } }] });
        if (u.pathname === '/quote/availability') return json({ blocked: false, available: true, alternativeTimes: [] });
        if (u.pathname === '/quote/calculate') {
          const body = req.postDataJSON();
          return json({ ok: true, amount: sc.amount, journeyFareGbp: sc.amount, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0, vehicleType: body.vehicleType, returnJourney: body.returnJourney, ...(sc.smartJourney ? { quoteReceipt: 'v4-test-receipt' } : {}), diagnostics: { distanceKm: sc.route.km, routeDurationMinutes: sc.route.minutes } });
        }
        if (u.pathname === '/quote/smart-journey') {
          return sc.smartJourney
            ? json({ ok: true, offer: { token: 'sj-test', priceGbp: 205, normalFareGbp: sc.amount, savingGbp: sc.amount - 205, pickupDate: sc.journey.tripDate, pickupTime: sc.journey.tripTime, requestedTime: sc.journey.tripTime, timeChanged: false, airportCollection: false, expiresAt: '2026-12-21T09:30:00Z' } })
            : json({ ok: true, offer: null });
        }
        if (req.method() === 'POST' && /payments|bookings/.test(u.pathname)) mutations.push(u.pathname);
        return route.abort();
      });
      const page = await context.newPage(); page.setDefaultTimeout(30000);
      page.on('pageerror', (e) => errors.push(e.message));
      const name = `${sc.id}-${width}`;
      try {
        await page.goto(`${base}/quote/#t=${token}`, { waitUntil: 'domcontentloaded' });
        await page.getByRole('button', { name: 'Decline all', exact: true }).click();
        // The chosen vehicle, then its fare: in the bottom bar below 1200px and in the price panel from 1200px (#1454). The
        // base build may still have it on the card as well.
        await page.locator('[data-vehicle-category][aria-pressed="true"]').filter({ visible: true }).first().waitFor();
        await page.locator(width >= 1200 ? '[data-quote-result-price] [data-quote-fare-status="ready"]' : '[data-d2-sticky-state="price"] [data-d2-sticky-price]').filter({ visible: true }).first().waitFor();
        await page.waitForTimeout(800);
        const r = await page.evaluate(() => {
          const visible = (el) => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
          const pick = (sel) => [...document.querySelectorAll(sel)].find(visible) || null;
          const desktop = window.innerWidth >= 1200;
          const selected = pick('[data-vehicle-category][aria-pressed="true"]');
          const price = selected?.querySelector('[data-vehicle-desktop-price]');
          const label = price?.querySelector('[data-vehicle-price-label]');
          const note = desktop ? pick('[data-private-transfer-note]') : selected?.querySelector('[data-vehicle-private-note]');
          const panelPrice = desktop ? pick('[data-quote-result-price] [data-quote-fare-status]') : null;
          const ref = desktop ? panelPrice : price;
          const lh = note ? parseFloat(getComputedStyle(note).lineHeight) || 16 : 1;
          // Every visible vehicle card's capacity line ("1–4 passengers") stays on one line.
          const squeezed = [...document.querySelectorAll('[data-vehicle-option-copy]')].filter(visible).flatMap((copy) => {
            const cap = [...copy.children].find((c) => /passengers/.test(c.textContent) && !c.hasAttribute('data-vehicle-name'));
            const lh = cap ? parseFloat(getComputedStyle(cap).lineHeight) || 18 : 18;
            return cap && cap.getBoundingClientRect().height > lh * 1.5 ? [cap.textContent.trim()] : [];
          });
          // Room to spare on each card's capacity line, in px (negative means it wraps). Measured only, never asserted:
          // GitHub's test Chromium draws this text a few px wider than Chrome itself does, so this shows how close a width is.
          const spare = [...document.querySelectorAll('[data-vehicle-option-copy]')].filter(visible).flatMap((copy) => {
            const cap = [...copy.children].find((c) => /passengers/.test(c.textContent) && !c.hasAttribute('data-vehicle-name'));
            if (!cap) return [];
            const before = cap.style.whiteSpace;
            cap.style.whiteSpace = 'nowrap';
            const range = document.createRange(); range.selectNodeContents(cap);
            const room = cap.getBoundingClientRect().width - range.getBoundingClientRect().width;
            cap.style.whiteSpace = before;
            return [Math.round(room * 10) / 10];
          });
          // A bracketed name ("(Station Wagon)") is kept on one line, so it can be wider than its column. It must never
          // sit on top of the price beside it. A sliver of shared line box is not a collision: 4px of height is.
          const nameOverPrice = [...document.querySelectorAll('[data-vehicle-category]')].filter(visible).flatMap((card) => {
            const bracket = card.querySelector('[data-vehicle-name-bracket]');
            const amount = card.querySelector('[data-vehicle-desktop-price] [data-vehicle-price-amount]');
            if (!visible(bracket) || !visible(amount)) return [];
            const a = bracket.getBoundingClientRect(), b = amount.getBoundingClientRect();
            const across = Math.min(a.right, b.right) - Math.max(a.left, b.left), down = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            return across > 0.5 && down > 4 ? [`${card.querySelector('[data-vehicle-name]').textContent.trim()} over ${amount.textContent.trim()}`] : [];
          });
          const others = [...document.querySelectorAll('[data-vehicle-category]:not([aria-pressed="true"]) [data-vehicle-price-label]')].filter(visible).map((e) => e.textContent.trim());
          const sticky = pick('[data-d2-sticky]');
          const noteBox = note?.getBoundingClientRect();
          return {
            overflow: document.documentElement.scrollWidth > window.innerWidth,
            label: label?.textContent.trim() ?? null,
            otherLabels: [...new Set(others)],
            chosenCardMoney: [...document.querySelectorAll('[data-vehicle-category][aria-pressed="true"]')].filter(visible).flatMap((el) => el.innerText.match(/£\s?[\d.,]+/g) ?? []),
            cardMoney: [...document.querySelectorAll('[data-vehicle-category][aria-pressed="false"]')].filter(visible).flatMap((el) => el.innerText.match(/£\s?[\d.,]+/g) ?? []),
            total: (desktop ? pick('[data-quote-result-price]') : pick('[data-d2-sticky-price]'))?.innerText.replace(/\s+/g, ' ') ?? '',
            note: visible(note) ? note.textContent.trim() : null,
            noteLines: visible(note) ? Math.round(noteBox.height / lh) : 0,
            noteAfterPrice: visible(note) && ref ? noteBox.top >= ref.getBoundingClientRect().bottom - 1 : null,
            priceFont: ref ? parseFloat(getComputedStyle(ref.querySelector('span') || ref).fontSize) : null,
            noteFont: visible(note) ? parseFloat(getComputedStyle(note).fontSize) : null,
            privateParty: /Your own vehicle|Your party only/i.test(document.body.innerText),
            squeezed,
            spare,
            nameOverPrice,
            shares: [...document.querySelectorAll('[data-event-fare-share]')].filter(visible).map((el) => el.textContent.trim()),
            stickyHeight: sticky ? Math.round(sticky.getBoundingClientRect().height) : null,
            stickyCoversNote: sticky && visible(note) ? false : null,
            smartJourney: /instead of £/.test(document.body.innerText),
            festive: /Christmas|festive|holiday/i.test(document.body.innerText),
          };
        });
        const name2 = name;
        assert.equal(r.overflow, false, `${name2}: horizontal overflow`);
        // No new wrapping compared with the unchanged base build (some lines already wrap on main with real fonts).
        if (expectNote) assert.deepEqual(r.squeezed.filter((t) => !(baseline[name2]?.squeezed ?? []).includes(t)), [], `${name2}: a vehicle card's passenger line wraps that didn't before`);
        if (expectNote) assert.deepEqual(r.nameOverPrice, [], `${name2}: a vehicle name runs into the price beside it`);
        if (expectNote) {
          assert.equal(r.note, null, `${name2}: the private-party line is gone (#1448)`);
          assert.equal(r.privateParty, false, `${name2}: no "Your own vehicle. Your party only." anywhere`);
          assert.deepEqual([r.label, r.otherLabels, r.cardMoney], [null, [], []], `${name2}: no price label on a card, and no price on one that isn't chosen (#1454)`);
          assert.ok(r.chosenCardMoney.every((money) => r.total.includes(money)), `${name2}: the chosen card shows the summary's own total (#1482): ${r.chosenCardMoney} / ${r.total}`);
          assert.match(r.total, /£\d/, `${name2}: the chosen vehicle's fare is shown once it is chosen`);
        }
        // The baseline run only records layout for comparison: since #1290 is on main, the base build may already have the new wording.
        if (sc.share && expectNote) for (const s of r.shares) assert.equal(s, sc.share, `${name2}: event share`);
        // Screens: the chosen vehicle on phones and tablets (with the sticky bar), the journey panel on desktop.
        await page.evaluate(() => {
          const el = window.innerWidth >= 1200 ? document.querySelector('[data-vehicle-category][aria-pressed="true"]') : [...document.querySelectorAll('[data-vehicle-category][aria-pressed="true"]')].find((e) => e.getClientRects().length);
          el?.scrollIntoView({ block: window.innerWidth >= 1200 ? 'start' : 'center' });
          if (window.innerWidth >= 1200) window.scrollBy(0, -110);
        });
        await page.waitForTimeout(300);
        await page.screenshot({ path: path.join(shots, `${name}.png`) });
        if (sc.share && width === 375 && expectNote) {
          await page.getByRole('button', { name: /^(send me my quote|save my quote|email (?:my )?quote)$/i }).first().click();
          const dialog = page.getByRole('dialog', { name: 'Send Me My Quote', exact: true });
          await dialog.waitFor();
          await dialog.getByLabel('Mobile number (WhatsApp)').fill('07700900123');
          await dialog.getByRole('button', { name: 'Send to My WhatsApp', exact: true }).click();
          const shareLink = dialog.getByRole('link', { name: 'Open WhatsApp to Share' });
          await shareLink.waitFor();
          whatsappText = new URL(await shareLink.getAttribute('href')).searchParams.get('text');
          assert.ok(whatsappText.includes(sc.share), `${name}: WhatsApp share line`);
          assert.ok(whatsappText.includes(amountLabel), `${name}: WhatsApp keeps the total`);
        }
        assert.deepEqual(errors, [], `${name}: page errors`);
        assert.deepEqual(mutations, [], `${name}: no bookings or payments`);
        report.push({ name, ...r, whatsappText: whatsappText || undefined });
        console.log(`PASS ${name}: ${JSON.stringify({ squeezed: r.squeezed, spare: r.spare, label: r.label, others: r.otherLabels, note: r.note, lines: r.noteLines, shares: r.shares, sticky: r.stickyHeight, sj: r.smartJourney, festive: r.festive })}`);
      } catch (error) {
        await page.screenshot({ path: path.join(shots, `${name}-failure.png`), fullPage: true });
        throw error;
      } finally { await context.close(); }
    }
  }
} finally { await browser.close(); }
await fs.writeFile(path.join(shots, 'report.json'), JSON.stringify(report, null, 2));
console.log(`All ${report.length} quote result checks passed (${label}, ${engine}).`);
