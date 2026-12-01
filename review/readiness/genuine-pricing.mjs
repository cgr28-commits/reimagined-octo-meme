/**
 * Genuine pricing check (review only, never merged).
 * Drives the real quote tool on a static build and lets ONLY the pricing, availability,
 * address and routing calls reach the live Worker. Everything else (ad-fraud/visit events,
 * saved quotes, bookings, payments, Google tags, WhatsApp) is blocked, so no booking,
 * payment, email, WhatsApp or tracking event is created.
 * Usage: BASE=http://127.0.0.1:3000 TAG=new [MOCK=1] [CHROME=/usr/bin/google-chrome] node genuine-pricing.mjs
 */
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(`${process.env.PLAYWRIGHT_MODULE}/index.mjs`).href : 'playwright');

const base = process.env.BASE || 'http://127.0.0.1:3000';
const tag = process.env.TAG || 'new';
const mock = process.env.MOCK === '1';
const out = process.env.OUT || 'test-results/genuine-pricing';
await fs.mkdir(out, { recursive: true });

const ALLOWED = [/\/quote\/calculate$/, /\/quote\/availability$/, /\/pricing\/public$/, /\/addresses$/, /\/route\/v1\/driving\//];
const OUT_DATE = '2027-01-13', RET_DATE = '2027-01-20';
const JOURNEYS = [
  { id: 'local-bfs-oneway', path: '/airports/belfast-international/', address: ['Belfast City Hall', 'City Hall'], time: '12:00' },
  { id: 'local-bfs-return', path: '/airports/belfast-international/', address: ['Belfast City Hall', 'City Hall'], time: '12:00', ret: '15:00' },
  { id: 'local-bfs-night-oneway', path: '/airports/belfast-international/', address: ['Belfast City Hall', 'City Hall'], time: '02:30' },
  { id: 'belfast-to-dublin-airport-oneway', path: '/transfers/belfast-to-dublin-airport/', address: ['Belfast City Hall', 'City Hall'], time: '12:00' },
  { id: 'dublin-airport-to-belfast-oneway', path: '/transfers/dublin-airport-to-belfast/', address: ['Belfast City Hall', 'City Hall'], time: '12:00' },
  { id: 'belfast-to-dublin-airport-return', path: '/transfers/belfast-to-dublin-airport/', address: ['Belfast City Hall', 'City Hall'], time: '12:00', ret: '15:00' },
];

// MOCK=1 only to check this script's steps locally; the review run uses the real Worker.
async function mockRoute(route, req, url) {
  const json = (b) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(b), headers: { 'access-control-allow-origin': '*' } });
  if (url.pathname.endsWith('/addresses')) {
    if (url.searchParams.get('id')) return json({ placeId: 'ch', address: 'Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK', formattedAddress: 'Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK', displayAddress: 'Belfast City Hall', lat: 54.5966, lng: -5.9301, countryCode: 'GB', postalCode: 'BT1 5GS' });
    return json({ suggestions: [{ id: 'ch', label: 'Belfast City Hall, Belfast BT1 5GS, UK', mainText: 'Belfast City Hall', secondaryText: 'Belfast BT1 5GS' }] });
  }
  if (url.pathname.includes('/route/v1/driving')) return json({ code: 'Ok', routes: [{ distance: 26000, duration: 1500, geometry: { coordinates: [[-5.93, 54.59], [-6.21, 54.65]], type: 'LineString' } }] });
  if (url.pathname === '/pricing/public') return route.fulfill({ contentType: 'application/json', body: await fs.readFile(process.env.PRICING_JSON || '/home/claude/pricing-public.json', 'utf8') });
  if (url.pathname === '/quote/availability') return json({ blocked: false, available: true, alternativeTimes: [] });
  if (url.pathname.endsWith('/quote/calculate')) { const b = req.postDataJSON(); return json({ ok: true, amount: b.returnJourney ? 114 : 60, journeyFareGbp: 60, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0, vehicleType: b.vehicleType, returnJourney: !!b.returnJourney }); }
  return route.abort();
}

const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME, args: ['--no-sandbox'] } : {});
const results = [];
try {
  for (const j of JOURNEYS) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-GB', timezoneId: 'Europe/London', reducedMotion: 'reduce' });
    await context.addInitScript(() => { try { localStorage.setItem('matni-cookie-consent-v1', 'rejected'); } catch {} });
    const calls = []; const blocked = new Set();
    await context.route('**/*', async (route) => {
      const req = route.request(); const url = new URL(req.url());
      if (url.origin === new URL(base).origin) return route.continue();
      // Worker: read-only GETs (promo/return-discount settings, notices, reviews) plus the two
      // price calls; every other write (visit events, saved quotes, bookings, payments) is blocked.
      const workerHost = /workers\.dev$|myairporttaxini/.test(url.hostname) && url.hostname !== new URL(base).hostname;
      const okWorkerRead = workerHost && req.method() === 'GET' && !/favicon|icon\.png/.test(url.pathname);
      if (!okWorkerRead && !ALLOWED.some((re) => re.test(url.pathname))) { blocked.add(`${req.method()} ${url.host}${url.pathname}`); return route.abort(); }
      if (mock) return mockRoute(route, req, url);
      return route.continue();
    });
    context.on('response', async (res) => {
      const u = new URL(res.url());
      if (!/\/quote\/calculate$/.test(u.pathname)) return;
      try {
        const reqBody = res.request().postDataJSON();
        const body = await res.json();
        calls.push({ request: { vehicleType: reqBody.vehicleType, returnJourney: reqBody.returnJourney, passengers: reqBody.passengers, outboundDate: reqBody.outboundDate, outboundTime: reqBody.outboundTime }, response: body });
      } catch {}
    });
    const page = await context.newPage(); page.setDefaultTimeout(30000);
    const rec = { id: j.id, tag };
    try {
      await page.goto(base + j.path); await page.locator('#pickup').waitFor();
      await page.waitForTimeout(1500);
      rec.prefilled = { pickup: await page.locator('#pickup').inputValue(), dropoff: await page.locator('#dropoff').inputValue() };
      if (j.ret) await page.getByRole('button', { name: /Return/ }).first().click();
      const field = rec.prefilled.pickup ? 'dropoff' : 'pickup';
      await page.locator('#' + field).click();
      await page.locator('#' + field).pressSequentially(j.address[0], { delay: 50 });
      await page.locator('[role=option]').filter({ hasText: j.address[1] }).first().click();
      await page.waitForTimeout(1500);
      rec.addresses = { pickup: await page.locator('#pickup').inputValue(), dropoff: await page.locator('#dropoff').inputValue() };
      const sels = page.locator('#passenger-luggage-section select');
      await sels.nth(0).selectOption('2'); await sels.nth(1).selectOption('1');
      await page.locator('#date').fill(OUT_DATE, { force: true }); await page.locator('#time').fill(j.time, { force: true });
      if (j.ret) { await page.locator('#returnDate').fill(RET_DATE, { force: true }); await page.locator('#returnTime').fill(j.ret, { force: true }); }
      await page.waitForTimeout(800);
      await page.getByRole('button', { name: /Get My Fixed Price/ }).last().click();
      await page.locator('[data-quote-results="ready"]').waitFor({ state: 'attached', timeout: 45000 });
      await page.waitForTimeout(3000);
      // Every vehicle card as shown to the customer: name and price.
      rec.vehicles = await page.evaluate(() => {
        const names = ['Saloon', 'Estate', 'Business Class', '7-Seater', 'Minibus'];
        const cards = [...document.querySelectorAll('[data-quote-results="ready"] *')].filter((e) => {
          const t = e.innerText || ''; return e.children.length > 1 && /£\s?\d/.test(t) && names.some((n) => t.trim().startsWith(n) || (e.querySelector('h3,h4,p,strong') || {}).textContent?.trim() === n);
        });
        const seen = new Map();
        for (const c of cards) {
          const t = c.innerText.replace(/\s+/g, ' ').trim();
          const name = names.find((n) => t.includes(n)); const price = (t.match(/£\s?([\d,]+(?:\.\d{2})?)/) || [])[1];
          if (name && price && !seen.has(name) && t.length < 400) seen.set(name, { price, text: t.slice(0, 160) });
        }
        return Object.fromEntries(seen);
      });
      rec.resultsText = (await page.locator('[data-quote-results="ready"]').first().innerText()).replace(/\s+/g, ' ').slice(0, 2500);
      await page.screenshot({ path: `${out}/${tag}-${j.id}-results.png` });
      // Booking details: price breakdown (no payment).
      await page.getByRole('button', { name: /Continue to booking details/ }).first().click();
      await page.locator('[data-checkout-aside]').waitFor({ state: 'attached', timeout: 30000 });
      await page.waitForTimeout(1500);
      const toggle = page.locator('[data-checkout-aside]').getByText(/View price breakdown/i).first();
      if (await toggle.count()) { await toggle.click(); await page.waitForTimeout(800); }
      rec.breakdown = (await page.locator('[data-checkout-aside]').first().innerText()).replace(/\s+/g, ' ').slice(0, 2500);
      await page.screenshot({ path: `${out}/${tag}-${j.id}-details.png` });
      rec.ok = true;
    } catch (e) {
      rec.ok = false; rec.error = String(e.message || e).slice(0, 300);
      await page.screenshot({ path: `${out}/${tag}-${j.id}-error.png` }).catch(() => {});
    }
    rec.calls = calls; rec.blocked = [...blocked];
    results.push(rec);
    console.log(`${tag} ${j.id}: ${rec.ok ? 'OK' : 'FAILED ' + rec.error} | vehicles ${JSON.stringify(Object.fromEntries(Object.entries(rec.vehicles || {}).map(([k, v]) => [k, v.price])))} | calculate calls ${calls.length}`);
    await context.close();
  }
} finally {
  await browser.close();
  await fs.writeFile(`${out}/${tag}-genuine-pricing.json`, JSON.stringify(results, null, 2));
}
