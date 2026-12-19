import { setQuoteCount } from './playwright-quote-count.mjs';
/** Isolated delayed authoritative fares: vehicle selection must not move the viewport. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium, webkit } from 'playwright';
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from '../shared/owner-pricing-config';
import { SALOON_VEHICLE, ESTATE_VEHICLE, EXECUTIVE_VEHICLE, MINIBUS_VEHICLE } from '../src/lib/vehicle-selection';
import { skipCookieConsent } from './playwright-cookie-consent.mjs';
import { bookedPercentFor } from '../shared/demand-indicator';
const base=process.env.TEST_BASE_URL || 'http://localhost:3000';
const engine=process.env.PLAYWRIGHT_BROWSER || 'chromium';
const output=`test-results/homepage-booking/${engine}`;
await fs.mkdir(output,{recursive:true});
const browser=await ({chromium,webkit}[engine]).launch();
const results=[];
// Optional diagnostic subset only; the required Homepage review uses the full matrix.
const widths=process.env.VEHICLE_STABILITY_WIDTHS?.split(',').map(Number) || [320,360,375,390,430,1280];
assert.ok(widths.every(width=>[320,360,375,390,430,1280].includes(width)));
// Slow-connection mode (owner, 12 Dec 2026): VEHICLE_STABILITY_SLOW=1 holds each new vehicle's fare for
// 4 seconds instead of 450ms and, in Chromium, throttles the page's network to a slow mobile connection.
const slow=process.env.VEHICLE_STABILITY_SLOW==='1';
const pendingMs=slow?4000:450;
try {
 for (const width of widths) for (const returning of [false,true]) {
  const context=await browser.newContext({viewport:{width,height:900},reducedMotion:'reduce'});
  await skipCookieConsent(context);
  const settings=defaultOwnerPricingSettings(); settings.minibus.publicEnabled=true;
  await context.addInitScript(settings=>localStorage.setItem('matni:preview-pricing-settings',JSON.stringify(settings)),settings);
  const allowed=new Set([SALOON_VEHICLE]), pending=new Map();
  await context.route('**/*',async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.origin===new URL(base).origin) return route.continue();
   const json=body=>route.fulfill({contentType:'application/json',body:JSON.stringify(body)});
   // Keep the mock over 40 miles so Business Class stays offered.
   if(url.pathname.includes('/route/v1/driving')) return json({code:'Ok',routes:[{distance:70000,duration:3600,geometry:{coordinates:[[-5.9302,54.5964],[-6.2158,54.6575]],type:'LineString'}}]});
   if(url.pathname==='/pricing/public') return json({config:toPublicOwnerPricingConfig(settings)});
   if(url.pathname==='/quote/availability') return json({blocked:false,available:true,alternativeTimes:[]});
   if(url.pathname==='/quote/calculate') {
    const body=req.postDataJSON(),vehicle=body.vehicleType;
    if(!allowed.has(vehicle)) await new Promise(resolve=>{const list=pending.get(vehicle)||[];list.push(resolve);pending.set(vehicle,list)});
    const fare=vehicle===SALOON_VEHICLE?60:vehicle===ESTATE_VEHICLE?70:vehicle===EXECUTIVE_VEHICLE?100:95;
    return json({ok:true,amount:fare,journeyFareGbp:fare,airportFixedCostsGbp:13,nightWeekendSurchargeGbp:0,vehicleType:vehicle,returnJourney:body.returnJourney,outboundOneWayBeforeAccessGbp:fare/2,returnOneWayBeforeAccessGbp:fare/2,distanceKm:70,durationMinutes:60});
   }
   return route.abort();
  });
  const page=await context.newPage();
  await page.goto(`${base}/?previewJourney=bfs`);
  await page.waitForFunction(()=>document.getElementById('pickup')?.value.includes('City Hall'));
  await page.evaluate(()=>document.fonts.ready);
  if(returning) await page.getByRole('button',{name:/Return.*5%/i}).click();
  await setQuoteCount(page,'passengers',2);
  await setQuoteCount(page,'suitcases',0);
  // Main and candidate both require a complete schedule before quoting. The
  // old fixture never supplied the return collection and timed out on both.
  const futureDate=days=>new Date(Date.now()+days*86400000).toISOString().slice(0,10);
  await page.locator('#date').fill(futureDate(5));
  await page.locator('#time').fill('12:00');
  if(returning) {
   await page.locator('#returnDate').fill(futureDate(7));
   await page.locator('#returnTime').fill('14:00');
  }
  await page.getByRole('button',{name:/Get My Fixed Price/}).last().click();
  await page.getByRole('button',{name:/BOOK THIS TRANSFER.*£|Continue (?:with|to booking)/i}).waitFor();
  if(returning) await page.locator(width < 768 ? '[data-homepage-return-breakdown]' : '[data-homepage-return-breakdown-desktop]').waitFor();
  await page.waitForTimeout(1200);
  // Demand indicator: at most one card, with no percentage or "booked" wording. Owner decision 19 Dec 2026
  // (replacing 9 Dec and the desktop "above the vehicles" rule): on phones, tablets and desktop it sits
  // straight under the vehicle the system picked, after "Book with confidence", before the other vehicles;
  // it must never overlap a vehicle card. A date with no demand data shows no card.
  const demand=await page.evaluate(()=>{
   const cards=[...document.querySelectorAll('[data-seasonal-booking-message]')];
   const choices=document.querySelector('[data-quote-vehicle-categories]');
   const card=cards[0]?.getBoundingClientRect(),list=choices?.getBoundingClientRect();
   const vehicles=[...document.querySelectorAll('[data-vehicle-category]')].map(el=>el.getBoundingClientRect()).filter(r=>r.height>0);
   const lastVehicleBottom=Math.max(...vehicles.map(r=>r.bottom));
   const anchor=document.querySelector('[data-vehicle-selected-benefits]');
   const anchorRect=anchor?.getBoundingClientRect();
   const anchorVehicle=anchor?.parentElement?.querySelector('[data-vehicle-category]')?.getBoundingClientRect();
   const confidence=anchor?.querySelector('[data-vehicle-confidence]')?.getBoundingClientRect();
   const overlaps=vehicles.some(r=>card&&card.height>0&&r.top<card.bottom-1&&r.bottom>card.top+1);
   const underPicked=Boolean(card&&card.height>0&&anchorRect&&anchorVehicle&&confidence&&anchor.contains(cards[0])&&card.top>=anchorVehicle.bottom-1&&card.top>=confidence.bottom-1&&!overlaps);
   return {count:cards.length,above:Boolean(card&&list&&card.height>0&&card.bottom<=list.top+1),below:Boolean(card&&card.height>0&&vehicles.length&&card.top>=lastVehicleBottom-1),underPicked,text:cards[0]?.innerText||'',sameColumn:Boolean(card&&vehicles.length&&Math.abs(card.left-(list?.width?list.left:vehicles[0].left))<=2)};
  });
  // Phones: a date with no demand data shows no card at all (the free-cancellation line is in Book with
  // confidence), so the card may be absent there; it must never appear twice.
  assert.ok(demand.count<=1,`${width}px: demand indicator must appear at most once`);
  // A date with demand data must show the card exactly once (review, 19 Dec 2026), so the check never goes quiet.
  if(bookedPercentFor(futureDate(5))!==null) assert.equal(demand.count,1,`${width}px: demand indicator must show for a date with demand data`);
  if(demand.count===1) assert.ok(demand.underPicked,`${width}px: the demand indicator sits under the picked vehicle, after Book with confidence, without overlapping a vehicle`);
  if(demand.count) assert.ok(demand.sameColumn,`${width}px: demand indicator must align with the vehicle choices`);
  if(demand.count) assert.doesNotMatch(demand.text,/\d+\s*%|percent|booked|fully|sold out/i,`${width}px: demand indicator must not show percentages or booking claims`);
  await page.locator('[data-quote-vehicle-options-heading]').scrollIntoViewIfNeeded();
  const measured=[];
  // Slow connection from the moment the quote is on screen, so every vehicle change recalculates over it.
  if(slow&&engine==='chromium') {
   const cdp=await context.newCDPSession(page);
   await cdp.send('Network.enable');
   await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:400,downloadThroughput:50*1024,uploadThroughput:20*1024});
  }
  for(const [id,vehicle] of [['estate',ESTATE_VEHICLE],['executive',EXECUTIVE_VEHICLE],['minibus',MINIBUS_VEHICLE]]) {
   // Paired main/PR677 runs: scrollIntoViewIfNeeded can leave Minibus under the
   // fixed header (360px WebKit / 375px Chromium). Playwright then scrolls
   // 830/832px to click it; document layout stays fixed on both branches.
   // Reveal the entire choice before sampling, without relaxing the 2px limit.
   const option=page.locator(`[data-vehicle-category="${id}"]`);
   // Desktop (≥1024) hides minibus when a car fits (data-vehicle-not-needed → display:none).
   if(!(await option.isVisible())) continue;
   await option.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
   assert.ok(await option.evaluate(el=>{const r=el.getBoundingClientRect(),target=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return r.top>=document.querySelector('header').getBoundingClientRect().bottom&&r.bottom<=innerHeight&&(el===target||el.contains(target));}),'vehicle choice must be fully visible and unobstructed before measuring');
   const layout=()=>page.evaluate(id=>{
    const measure=selector=>{const el=document.querySelector(selector);if(!el)return null;const r=el.getBoundingClientRect(),s=getComputedStyle(el);return {top:r.top,documentTop:r.top+scrollY,height:r.height,width:r.width,marginBottom:s.marginBottom,padding:s.padding,border:s.borderWidth,font:s.font,lineHeight:s.lineHeight};};
    return {y:scrollY,heading:measure('[data-quote-vehicle-options-heading]'),option:measure(`[data-vehicle-category="${id}"]`),art:measure('[data-quote-result-art]'),price:measure('[data-quote-result-price]'),fare:measure('[data-quote-fare-status]'),fareStatus:document.querySelector('[data-quote-fare-status]')?.getAttribute('data-quote-fare-status'),action:measure('[data-quote-result-main-action]'),documentHeight:document.documentElement.scrollHeight};
   },id);
   const before=await layout();
   // Every vehicle choice's position once the tap has been handled (the selected card's own expand/collapse
   // happens on the tap itself), to prove none moves while the new fare loads, so a second tap can never land
   // on a different vehicle than the one the customer can see.
   const cardRects=()=>page.evaluate(()=>[...document.querySelectorAll('[data-vehicle-category]')].filter(el=>el.getBoundingClientRect().height>0).map(el=>{const r=el.getBoundingClientRect();return {id:el.getAttribute('data-vehicle-category'),top:r.top,left:r.left,x:r.x+r.width/2,y:r.y+Math.min(r.height/2,24)};}));
   await page.evaluate(()=>{
    window.vehicleFrames=[];
    window.vehiclePhase='click';
    window.vehicleSampler=setInterval(()=>{const e=document.querySelector('[data-quote-vehicle-options-heading]');const top=e.getBoundingClientRect().top;const action=document.querySelector("[data-quote-result-main-action]").getBoundingClientRect();const tools=document.querySelector("[data-quote-result-actions]").getBoundingClientRect();window.vehicleFrames.push({at:performance.now(),phase:window.vehiclePhase,top,documentTop:top+scrollY,y:scrollY,action:action.top+scrollY,tools:tools.top+scrollY})},16);
   });
   await page.locator(`[data-vehicle-category="${id}"]`).click();
   const clicked=await layout();
   await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   const cardsBefore=await cardRects();
   await page.evaluate(()=>{window.vehiclePhase='pending';});
   await page.waitForTimeout(pendingMs);
   const pendingLayout=await layout();
   const cardsPending=await cardRects();
   for(const card of cardsBefore) {
    const now=cardsPending.find(c=>c.id===card.id);
    assert.ok(now&&Math.abs(now.top-card.top)<=2&&Math.abs(now.left-card.left)<=2,`${width}px ${returning?'return':'one-way'} ${id}: ${card.id} choice must stay put while the fare loads`);
    // Only points a customer can actually tap: inside the viewport and not under a fixed or sticky bar (header, progress, price).
    const hit=await page.evaluate(({x,y,cardId})=>{
     if(y<0||y>innerHeight) return 'offscreen';
     const el=document.elementFromPoint(x,y);
     if(!el) return 'offscreen';
     for(let n=el;n&&n!==document.body;n=n.parentElement) if(['fixed','sticky'].includes(getComputedStyle(n).position)&&!n.closest(`[data-vehicle-category="${cardId}"]`)) return 'covered';
     return Boolean(el.closest(`[data-vehicle-category="${cardId}"]`));
    },{x:card.x,y:card.y,cardId:card.id});
    assert.ok(hit!==false,`${width}px ${returning?'return':'one-way'} ${id}: a tap where ${card.id} was shown must still select ${card.id}`);
   }
   if(returning&&width<768) assert.equal(await page.locator('[data-homepage-return-breakdown-pending]').isVisible(),true,`${width}px return ${id}: the fare box keeps its space while the new fare loads`);
   assert.ok(['pending','updating'].includes(pendingLayout.fareStatus),'selected vehicle must await its held authoritative response');
   if(returning) assert.equal(await page.locator(width < 768 ? '[data-homepage-return-breakdown]' : '[data-homepage-return-breakdown-desktop]').count(),0,'must exercise the pending-fare layout');
   const confirmedResponse=page.waitForResponse(response=>new URL(response.url()).pathname==='/quote/calculate' && response.request().postDataJSON()?.vehicleType===vehicle && response.ok());
   allowed.add(vehicle);for(const resolve of pending.get(vehicle)||[]) resolve(); pending.delete(vehicle);
   await page.evaluate(()=>{window.vehiclePhase='response';});
   await page.getByRole('button',{name:/BOOK THIS TRANSFER.*£|Continue (?:with|to booking)/i}).waitFor();
   const genericButtonAt=await page.evaluate(()=>performance.now());
   // The generic CTA can still show a fallback price while the new response is
   // rendering. Paired 1280px WebKit runs show the same 14px pending/ready change
   // on main and PR677, but at different times (140ms vs 53ms after release).
   // Start the settled-frame check only after the selected authoritative fare
   // has rendered, keeping the continuous 2px viewport checks throughout.
   await confirmedResponse;
   await page.waitForFunction(()=>{
    const price=document.querySelector('[data-quote-fare-status="ready"]');
    const button=document.getElementById('quote-book-now-button');
    const amount=price?.textContent?.trim();
    // The customer total includes the existing airport fees/return treatment;
    // it is not just the mock's journey-fare component.
    const sticky=document.querySelector('[data-d2-sticky-price] strong');
    const displayed=sticky?.getBoundingClientRect().height ? sticky.textContent.trim() : amount;
    return /^£\d+(?:\.\d{2})?$/.test(amount || '') && displayed===amount && button && !button.disabled;
   });
   if(returning) await page.locator(width < 768 ? '[data-homepage-return-breakdown]' : '[data-homepage-return-breakdown-desktop]').waitFor();
   // WebKit can expose the new DOM text before its updated font/layout has
   // painted. Await those resources and two rendering frames, not an arbitrary
   // grace period or a widened movement tolerance.
   const fareReadyAt=await page.evaluate(async()=>{
    const price=document.querySelector('[data-quote-fare-status="ready"]');
    price.getBoundingClientRect();
    await document.fonts.ready;
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    price.getBoundingClientRect();
    return performance.now();
   });
   await page.waitForTimeout(250);
   const frames=await page.evaluate(()=>{clearInterval(window.vehicleSampler);return window.vehicleFrames});
   const ready=await layout();
   const booking=page.getByRole('button',{name:/BOOK THIS TRANSFER.*£|Continue (?:with|to booking)/i});
   // Reveal the whole action before the accessibility check, as for vehicle
   // choices above. Chromium's nearest-edge scrolling can round to an integer
   // scroll offset and leave 0.34px outside the viewport with fractional layout.
   // Sampling has stopped; keep the strict visibility and movement assertions.
   await booking.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
   const hit=await booking.evaluate(el=>{const r=el.getBoundingClientRect(),target=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {top:r.top,bottom:r.bottom,visible:r.top>=document.querySelector('header').getBoundingClientRect().bottom&&r.bottom<=innerHeight,hit:el===target||el.contains(target),disabled:el.disabled,overflow:document.documentElement.scrollWidth>innerWidth};});
   const ranges=Object.fromEntries(['top','documentTop','y','action','tools'].map(key=>[key,Math.max(...frames.map(f=>f[key]))-Math.min(...frames.map(f=>f[key]))]));
   const changes=frames.filter((f,i)=>i===0||['phase','top','documentTop','y','action','tools'].some(key=>f[key]!==frames[i-1][key]));
   const legacyWindow=frames.filter(f=>f.at>=genericButtonAt+70 && f.at<=genericButtonAt+250);
   const legacyActionRange=legacyWindow.length ? Math.max(...legacyWindow.map(f=>f.action))-Math.min(...legacyWindow.map(f=>f.action)) : null;
   const diagnostic={engine,width,returning,id,ranges,before,clicked,pendingLayout,ready,hit,changes,genericButtonAt,fareReadyAt,legacyActionRange};
   console.log('VEHICLE_STABILITY',JSON.stringify(diagnostic));
   await fs.writeFile(`${output}/${width}-${returning?'return':'one-way'}-${id}-measurements.json`,JSON.stringify({...diagnostic,frames},null,2));
   await page.screenshot({path:`${output}/${width}-${returning?'return':'one-way'}-${id}-button.png`});
   // Existing vehicle-specific image spacing and pending/ready copy legitimately
   // change card height. Keep the continuous viewport-judder checks; require the
   // action rows to stop moving once the authoritative fare has settled.
   const initial={top:before.heading.top,documentTop:before.heading.documentTop,y:before.y};
   for(const key of ['top','documentTop','y']) {
    const values=[initial[key],...frames.map(f=>f[key])];
    assert.ok(Math.max(...values)-Math.min(...values)<=2,`${width}px ${returning?'return':'one-way'} ${id}: ${key} moved`);
   }
   const settled=frames.filter(f=>f.at>=fareReadyAt);
   assert.ok(settled.length>=3,'enough settled frames to detect ongoing movement');
   assert.ok(settled.at(-1).at-settled[0].at>=180,'observe at least 180ms after the confirmed fare renders');
   for(const key of ['action','tools']) assert.ok(Math.max(...settled.map(f=>f[key]))-Math.min(...settled.map(f=>f[key]))<=2,`${width}px ${id}: settled ${key} keeps moving`);
   assert.ok(hit.visible&&hit.hit&&!hit.disabled&&!hit.overflow,'repriced booking button accessible: '+JSON.stringify(hit));
   measured.push(id);
  }
  assert.ok(measured.includes('estate') && measured.includes('executive'),'Estate and Business Class must stay measurable when offered');
  await page.screenshot({path:`${output}/${width}-${returning?'return':'one-way'}-vehicle-stability.png`});
  results.push(`${width}px ${returning?'return':'one-way'}: ${measured.join(', ')} delayed authoritative repricing keeps vehicle heading and scroll position within 2px`);
  console.log('PASS',results.at(-1));
  for(const list of pending.values()) for(const resolve of list) resolve();
  await context.close();
 }
} finally {
 await fs.writeFile(`${output}/vehicle-stability-results.json`,JSON.stringify(results,null,2));
 await browser.close();
}
