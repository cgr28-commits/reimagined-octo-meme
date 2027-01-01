import { chooseVehicle } from './playwright-choose-vehicle.mjs';
import { setQuoteCount } from "./playwright-quote-count.mjs";
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium, webkit } from 'playwright';
const engine=process.env.PLAYWRIGHT_BROWSER || 'chromium';
import { calculatePointToPointQuote } from '../src/lib/quote';
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from '../shared/owner-pricing-config';
import { skipCookieConsent } from './playwright-cookie-consent.mjs';
const base=process.env.TEST_BASE_URL || 'http://localhost:3000';
await fs.mkdir(`test-results/greater-belfast-ireland/${engine}`,{recursive:true});
const browser=await ({chromium,webkit}[engine]).launch();
try {
  for (const width of [390,1280]) for (const destination of ['cork','galway','donegal','derry']) {
    const context=await browser.newContext({viewport:{width,height:900},reducedMotion:'reduce'});
    await skipCookieConsent(context);
    const writes=[];
    await context.route('**/*',async route=>{
      const req=route.request(),url=new URL(req.url());
      if(url.origin===new URL(base).origin) return route.continue();
      const json=body=>route.fulfill({contentType:'application/json',body:JSON.stringify(body)});
      if(url.pathname.includes('/route/v1/driving')) return json({code:'Ok',routes:[{distance:420000,duration:18000,geometry:{coordinates:[[-5.9302,54.5964],[-8.4656,51.8966]],type:'LineString'}}]});
      if(url.pathname==='/pricing/public') return json({config:toPublicOwnerPricingConfig(defaultOwnerPricingSettings())});
      if(url.pathname==='/quote/availability') return json({blocked:false,available:true,alternativeTimes:[]});
      if(url.pathname==='/quote/calculate') {
        const body=req.postDataJSON();
        const fare=calculatePointToPointQuote('Belfast City Hall','Irish destination',body.vehicleType,Boolean(body.returnJourney),{}, {distanceKm:420,durationMinutes:300,source:'osrm'},null);
        assert.ok(fare && fare.amount>0);
        return json({ok:true,amount:fare.amount,journeyFareGbp:fare.amount,airportFixedCostsGbp:0,nightWeekendSurchargeGbp:0,
          vehicleType:body.vehicleType,returnJourney:body.returnJourney,distanceKm:420,durationMinutes:300});
      }
      // Telemetry and anonymous quote leads are aborted below, never sent to production.
      if(req.method()==='POST' && /checkout|bookings|a2a-quotes|short-notice/.test(url.pathname)) writes.push(url.pathname);
      return route.abort();
    });
    const page=await context.newPage();
    await page.goto(`${base}/?previewJourney=bfs&previewDestination=${destination}`);
    await page.waitForFunction(()=>document.getElementById('pickup')?.value.includes('City Hall'));
    await setQuoteCount(page, 'passengers', 2);
    await setQuoteCount(page, 'suitcases', 0);
    await page.locator('#date').fill(new Date(Date.now()+7*86400000).toISOString().slice(0,10));
    await page.locator('#time').fill('12:00');
    await page.getByRole('button',{name:/Get My Fixed Price/}).last().click(); await chooseVehicle(page);
    await page.getByRole('button',{name:/BOOK THIS TRANSFER|Continue (?:with|to booking)/i}).waitFor();
    await page.locator('[data-d2-sticky-price]:visible, [data-quote-result-price]:visible').getByText(/^£[\d,]+(?:\.\d{2})?$/).first().waitFor();
    await page.locator('[data-quote-results="ready"]').scrollIntoViewIfNeeded();
    await page.screenshot({path:`test-results/greater-belfast-ireland/${engine}/${width}-${destination}.png`});
    await page.getByRole('button',{name:/BOOK THIS TRANSFER|Continue (?:with|to booking)/i}).click();
    await page.locator('#name').waitFor({state:'visible'});
    const journeySummary=await page.locator('#quote-price-summary').innerText();
    assert.match(journeySummary,/2 passengers/i);
    assert.match(journeySummary,/0 suitcases/);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.deepEqual(writes,[],'no real customer, email or payment writes');
    console.log(`PASS ${width}px Greater Belfast → ${destination}: numeric fare and booking details`);
    await context.close();
  }
} finally {await browser.close();}
