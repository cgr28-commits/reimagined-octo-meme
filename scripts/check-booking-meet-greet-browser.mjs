import { chooseVehicle } from './playwright-choose-vehicle.mjs';
import { setQuoteCount } from "./playwright-quote-count.mjs";
/** Static-export conversion checks. Every non-static request is intercepted; no live writes. */
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaultOwnerPricingSettings, toPublicOwnerPricingConfig } from '../shared/owner-pricing-config';
import { getServedAirport } from '../shared/served-airports';
import { publicDepositCashOffer } from '../shared/deposit-cash';
import { PAYMENT_UNCERTAIN_MESSAGE } from '../src/lib/payment-attempt-guard';
const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(`${process.env.PLAYWRIGHT_MODULE}/index.mjs`).href : 'playwright');
const engine=process.env.PLAYWRIGHT_BROWSER || 'chromium';
const output=`test-results/booking-meet-greet/${engine}`;
await fs.mkdir(output,{recursive:true});
const servers=[];
async function serve(dir) {
 const root=path.resolve(dir);
 const server=http.createServer(async(req,res)=>{
  try {
   let pathname=decodeURIComponent(new URL(req.url,'http://localhost').pathname);
   if(pathname.endsWith('/'))pathname+='index.html';
   const file=path.resolve(root,'.'+pathname);
   if(!file.startsWith(root+path.sep))throw Error('path');
   const data=await fs.readFile(file);
   res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.webp':'image/webp','.png':'image/png','.svg':'image/svg+xml','.woff2':'font/woff2'})[path.extname(file)]||'application/octet-stream');res.end(data);
  }catch{res.writeHead(404);res.end();}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));servers.push(server);
 return `http://127.0.0.1:${server.address().port}`;
}
const base=await serve('out');
const launch=engine==='chromium'&&process.env.CHROMIUM_EXECUTABLE_PATH?{executablePath:process.env.CHROMIUM_EXECUTABLE_PATH,args:['--no-sandbox','--no-zygote','--single-process','--disable-dev-shm-usage','--use-gl=disabled','--disable-gpu','--disable-software-rasterizer','--disable-webgl','--in-process-gpu','--disable-features=AudioServiceOutOfProcess,IsolateOrigins,site-per-process']}:{};
const browsers=[];
// Airports the checkout offers Meet & Greet for (collections only). Fees are configurable; BFS uses a
// non-default fee to prove the configured value is what is charged, BHD and DUB use the £15 default.
const AIRPORTS={
 BFS:{code:'BFS',query:'Belfast International',country:'GB',fee:18.25},
 BHD:{code:'BHD',query:'George Best',country:'GB',fee:15},
 DUB:{code:'DUB',query:'Dublin Airport',country:'IE',fee:15},
};
// Standard airport parking / toll costs carried inside every mocked fare. Choosing Meet & Greet must never change them.
const FIXED_COSTS=4;
async function quote(url,width,total=68,enabled=true,collection=true,fee=18.25,ap=AIRPORTS.BFS,terminalAccess=null) {
 const browser=await ({chromium,webkit}[engine]).launch(launch);browsers.push(browser);
 const context=await browser.newContext({viewport:{width,height:900},isMobile:width<768,hasTouch:width<768,reducedMotion:'reduce',locale:'en-GB',timezoneId:'Europe/London'});
 const requests=[];
 const settings={enabled,percent:20,minimumGbp:15};
 await context.route('**/*',async route=>{
  const req=route.request(),u=new URL(req.url());
  if(u.origin===url)return route.continue();
  const json=body=>route.fulfill({contentType:'application/json',body:JSON.stringify(body)});
  if(u.pathname.includes('/route/v1/driving'))return json({code:'Ok',routes:[{distance:26000,duration:1800,geometry:{coordinates:[[-5.9302,54.5964],[-6.2158,54.6575]],type:'LineString'}}]});
  if(u.pathname.endsWith('/addresses')) {
   const bfs=getServedAirport(ap.code);
   const city={placeId:'test-city-hall',formattedAddress:'Belfast City Hall, Belfast BT1 5GS, UK',placeName:'Belfast City Hall',lat:54.5964,lng:-5.9301,countryCode:'GB',postalCode:'BT1 5GS'};
   const airport=(u.searchParams.get('q')||'').includes(ap.query) || u.searchParams.get('id')===bfs.placeId;
   const place=airport?{...bfs,placeName:bfs.name,countryCode:ap.country}:city;
   if(u.searchParams.has('id'))return json({...place,address:place.formattedAddress,provider:airport?'airport':'google'});
   return json({suggestions:[{id:place.placeId,label:place.formattedAddress,mainText:place.placeName,secondaryText:'Northern Ireland'}]});
  }
  if(u.pathname==='/pricing/public'){const config=defaultOwnerPricingSettings();config.meetGreet.bfsGbp=fee;config.meetGreet.bhdGbp=fee;config.meetGreet.dubGbp=fee;if(terminalAccess)config.terminalAccess={...config.terminalAccess,...terminalAccess};return json({config:toPublicOwnerPricingConfig(config)});}
  if(u.pathname==='/quote/availability')return json({blocked:false,available:true,alternativeTimes:[]});
  if(u.pathname.endsWith('/quote/calculate')) {
   const j=req.postDataJSON();
   // Mock fare: the quoted total, of which FIXED_COSTS is standard airport parking / toll cost.
   return json({ok:true,amount:total-5,amountLabel:`£${total-5}`,vehicleType:j.vehicleType,vehicleChoice:'Saloon',premiumApplied:false,returnJourney:false,journeyFareGbp:total-5-FIXED_COSTS,airportFixedCostsGbp:FIXED_COSTS,nightWeekendSurchargeGbp:0,distanceKm:25,durationMinutes:30,depositCash:publicDepositCashOffer(total-5,settings)});
  }
  if(req.method()==='POST'&&/payments$/.test(u.pathname)) {
   requests.push(req.postDataJSON());
   return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Isolated test: payment not sent to SumUp'})});
  }
  return route.abort();
 });
 const page=await context.newPage();
 page.setDefaultTimeout(15000);
 await page.goto(`${url}/?previewJourney=bfs`);
 await page.getByRole('button',{name:'Decline all',exact:true}).click();
 await page.waitForFunction(()=>document.getElementById('pickup')?.value.includes('City Hall'));
 for(const [id,text] of (collection?[['pickup',ap.query],['dropoff','Belfast City Hall']]:[['pickup','Belfast City Hall'],['dropoff',ap.query]])) {
  const input=page.locator('#'+id); await input.fill(text);
  const listbox=await input.getAttribute('aria-controls');
  await page.locator(`[id="${listbox}"]`).getByRole('button').filter({hasText:text}).first().click();
 }
 await setQuoteCount(page, 'passengers', 2);
 await setQuoteCount(page, 'suitcases', 1);
 const date=new Date(Date.now()+7*86400000).toISOString().slice(0,10);
 await page.locator('#date').fill(date);await page.locator('#time').fill('12:00');
 await page.getByRole('button',{name:/Get My Fixed Price/}).last().click(); await chooseVehicle(page);
 await page.getByRole('button',{name:/BOOK THIS TRANSFER|Continue (?:with|to booking)/i}).waitFor();
 await page.locator('[data-vehicle-category][aria-pressed="true"]:visible').first().waitFor();
 await page.evaluate(()=>document.fonts.ready);
 return {context,page,requests};
}
const WORDING=/\b(offers?|special|deals?|promo\w*|discounts?|limited|bonus|save|sale|banner)\b/i;
const cents=n=>Math.round(n*100);
const gbp=n=>`£${cents(n)%100===0?cents(n)/100:(cents(n)/100).toFixed(2)}`;
const vehicleTotal=async(page,width)=>{
 const read=async()=>width<1200 ? Number((await page.locator('[data-d2-sticky-price] strong').first().innerText({timeout:2000})).replace(/[^\d.]/g,'')) : Number((await page.locator('[data-quote-result-card]').first().innerText({timeout:2000})).match(/Your current total\s*£([\d.]+)/)[1]);
 for(let i=0;i<20;i++){const n=await read().catch(()=>NaN);if(Number.isFinite(n)&&n>0)return n;await page.waitForTimeout(250);}
 throw Error('Could not read the vehicle-step fare');
};
const payCents=async page=>cents(Number((await page.getByRole('button',{name:/Pay £.*Confirm Booking/}).first().innerText()).match(/£([\d.]+)/)[1]));
async function toCheckout(page) {
 const next=page.getByRole('button',{name:/Continue to booking/i}).first();
 await next.evaluate(el=>el.scrollIntoView({block:'center'}));await next.click();
 await page.locator('#name').waitFor();
 const full=page.locator('form').filter({has:page.locator('#name')}).getByRole('button',{name:/Pay in Full Online/});
 if(await full.count()){await full.evaluate(el=>el.scrollIntoView({block:'center'}));await full.click();}
}
async function fillDetails(page) {
 await page.locator('#name').fill('Meet Greet Test');await page.locator('#mobile').fill('07700900123');await page.locator('#email').fill('test@example.invalid');
 for(const id of ['goingFlightNumber','collectionFlightNumber'])if(await page.locator(`#${id}`).count())await page.locator(`#${id}`).fill('BA1234');
 await page.getByRole('checkbox',{name:/I agree to the Terms/}).check();
}
const ackPrice=async page=>{const box=page.getByRole('checkbox',{name:'I confirm the updated price.'});if(await box.count())await box.check();};
const choose=async(page,yes)=>{const label=page.getByText(yes?/Yes, upgrade my arrival/:/No thanks, standard airport pickup/).first();await label.evaluate(el=>el.scrollIntoView({block:'center'}));await label.click();};

// Vehicle step: Meet & Greet is never offered here. It is a checkout-stage service, not a banner or promotion.
async function vehicleStep(width,key,collection) {
 const ap=AIRPORTS[key];
 const q=await quote(base,width,68,true,collection,ap.fee,ap),{page}=q;
 assert.equal(await page.locator('[data-results-upgrades]').count(),0,`${key} ${width}px: nothing is offered under the vehicles`);
 assert.equal(await page.getByRole('checkbox',{name:/Meet.*Greet/}).count(),0,`${key} ${width}px: no Meet & Greet control before checkout`);
 assert.equal(await page.locator('[data-meet-greet-choice]').count(),0,`${key} ${width}px: the Meet & Greet question is not part of the vehicle step`);
 const before=await vehicleTotal(page,width);
 if(key!=='DUB'||!collection)assert.equal(before,63,`${key}: standard fare shown on the vehicle step`);
 if(key==='DUB'&&collection)console.log('INFO DUB collection standard fare shown on the vehicle step: £'+before);
 return {q,page,before,ap};
}

// Final checkout step: a plain Yes / No question about an optional premium service, priced per party and added to the fare.
async function collectionCheckout(width,key) {
 const {q,page,before,ap}=await vehicleStep(width,key,true);
 await toCheckout(page);
 const block=page.locator('[data-meet-greet-choice]').first();
 await block.waitFor();
 const text=await block.innerText();
 assert.match(text,/Airport Meet & Greet/,`${key}: service name`);
 assert.ok(text.includes(gbp(ap.fee)),`${key}: shows the configured fee ${gbp(ap.fee)}`);
 assert.match(text,/party/i,`${key}: price is per party`);
 assert.doesNotMatch(text,WORDING,`${key}: Meet & Greet is a service, never worded as an offer, promotion or deal`);
 assert.equal(await page.locator('[data-results-upgrades]').count(),0,`${key}: still no banner or upgrade strip`);
 assert.equal(await page.locator('[data-meet-greet-choice] input[type=radio]:checked').count(),0,`${key}: nothing is pre-selected`);
 if(process.env.PREVIEW_DIR){await fs.mkdir(process.env.PREVIEW_DIR,{recursive:true});await block.evaluate(el=>el.scrollIntoView({block:'center'}));await page.screenshot({path:`${process.env.PREVIEW_DIR}/checkout-${key}-${width}.png`});}
 assert.equal(await payCents(page),cents(before),`${key}: the standard fare is what is payable until the customer chooses`);
 // Required answer: paying without choosing is blocked.
 await fillDetails(page);
 await page.getByRole('button',{name:/Pay £.*Confirm Booking/}).first().click({force:true});
 await page.getByText('Please choose an option to continue.').first().waitFor();
 assert.equal(q.requests.length,0,`${key}: no payment is started without an answer`);
 // Yes adds exactly the configured fee to the fare; No returns to the standard fare.
 await choose(page,true);assert.equal(await payCents(page),cents(before+ap.fee),`${key}: Yes adds ${gbp(ap.fee)} to the fare`);
 await choose(page,false);assert.equal(await payCents(page),cents(before),`${key}: No keeps the standard fare`);
 await choose(page,true);
 // The choice survives going back to the quote and returning.
 await page.getByRole('button',{name:/Back to your quote/i}).first().click();
 assert.equal(await page.locator('[data-results-upgrades]').count(),0,`${key}: back on the vehicle step there is still no offer`);
 await toCheckout(page);
 assert.equal(await page.locator('[data-meet-greet-choice] input[type=radio][value=yes]:checked, input[type=radio][name="booking-meet-greet"]:checked').count()>0,true,`${key}: choice kept`);
 assert.equal(await payCents(page),cents(before+ap.fee),`${key}: amount kept`);
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`${key} ${width}px: no horizontal scroll`);
 return {q,page,before,ap};
}

// Drop-offs: never offered, standard fare only.
async function dropoffCheckout(width,key) {
 const {q,page,before}=await vehicleStep(width,key,false);
 await toCheckout(page);
 assert.equal(await page.locator('[data-meet-greet-choice]').count(),0,`${key} drop-off: Meet & Greet is not offered`);
 assert.equal(await page.getByRole('checkbox',{name:/Meet.*Greet/}).count(),0,`${key} drop-off: no Meet & Greet control`);
 assert.doesNotMatch(await page.locator('form').filter({has:page.locator('#name')}).innerText(),/Meet\s*&\s*Greet/,`${key} drop-off: no Meet & Greet wording at checkout`);
 assert.equal(await payCents(page),cents(before),`${key} drop-off: standard fare only`);
 await q.context.close();
 console.log('PASS',width,key,'airport drop-off: Meet & Greet not offered');
}

// Submit the payment request for one choice (the isolated test blocks the real payment) and return what the browser sent.
async function submitted(key,yes) {
 const {q,page}=await collectionCheckout(390,key);
 await choose(page,yes);await ackPrice(page);
 await page.getByRole('button',{name:/Pay £.*Confirm Booking/}).first().click();
 await page.getByText(PAYMENT_UNCERTAIN_MESSAGE,{exact:true}).waitFor();
 assert.equal(q.requests.length,1);
 const request=q.requests[0];await q.context.close();return request;
}
const flat=(value,prefix='',out={})=>{
 if(value&&typeof value==='object')for(const [k,v] of Object.entries(value))flat(v,`${prefix}.${k}`,out);else out[prefix]=value;
 return out;
};
// Only the Meet & Greet choice, its charge, the amount payable and per-attempt identifiers may differ between Yes and No.
const MEET_GREET_FIELDS=/(\.acceptedFinalAmountGbp|\.amount|\.estimatedPrice|\.finalAmountPayableGbp|\.airportAccessChargeGbp|\.airportAccessOption|\.outboundAirportAccessChargeGbp|\.outboundAirportAccessOption|\.meetGreetSelected|\.meetGreetFeeGbp|\.terminalAccessChoices.*|\.terminalAccessVisits.*|\.quoteTransactionId|\.termsAcceptedAt|\.redirectUrl)$/;

try {
 for(const width of (process.env.TEST_WIDTH ? [Number(process.env.TEST_WIDTH)] : [320,390,1280])) {
  await dropoffCheckout(width,'BFS');
  const {q}=await collectionCheckout(width,'BFS');
  await q.context.close();console.log('PASS',width,'BFS airport collection: checkout question, configured fee added to the fare');
 }
 // Belfast City and Dublin collections and drop-offs, on a phone.
 for(const key of ['BHD','DUB']) {
  await dropoffCheckout(390,key);
  const {q}=await collectionCheckout(390,key);
  await q.context.close();console.log('PASS',390,key,'airport collection: checkout question, configured fee added to the fare');
 }
 // Fare integrity: Yes and No requests differ only in the Meet & Greet fields and the £ amount.
 for(const key of ['BFS','BHD','DUB']) {
  const ap=AIRPORTS[key];
  const yes=await submitted(key,true),no=await submitted(key,false);
  const fy=flat(yes),fn=flat(no);
  const differing=[...new Set([...Object.keys(fy),...Object.keys(fn)])].filter(k=>JSON.stringify(fy[k])!==JSON.stringify(fn[k]));
  const unexpected=differing.filter(k=>!MEET_GREET_FIELDS.test(k));
  assert.deepEqual(unexpected,[],`${key}: Yes and No differ only in Meet & Greet fields`);
  assert.equal(yes.acceptedFinalAmountGbp-no.acceptedFinalAmountGbp,ap.fee,`${key}: Yes costs exactly the configured fee more`);
  // Dublin pickups carry their own standard airport costs on top of the mock's, so compare Yes with No (and BFS/BHD with the mock).
  assert.equal(yes.airportFixedCostsGbp,no.airportFixedCostsGbp,`${key}: standard parking and toll costs identical with and without Meet & Greet`);
  if(key!=='DUB')assert.equal(yes.airportFixedCostsGbp,FIXED_COSTS,`${key}: standard parking and toll costs unchanged`);
  else assert.equal(yes.airportFixedCostsGbp,FIXED_COSTS+5,'DUB: the standard £5 Dublin Airport collection parking charge is retained, with no Meet & Greet parking credit');
  assert.equal(yes.journeyFareGbp,no.journeyFareGbp,`${key}: journey fare unchanged`);
  if(key==='DUB')assert.equal(yes.meetGreetSelected,true,'Dublin Meet & Greet selection is sent to the server');
  else assert.equal(yes.booking.terminalAccessChoices[`outbound:${key}:pick-up`],'meet-greet',`${key}: choice sent per pickup`);
  console.log('PASS',key,'Yes/No requests differ only by Meet & Greet; fare and parking/toll costs identical');
 }
 // Belfast International on a phone: an ambiguous payment failure blocks a second attempt, then the confirmation shows the service.
 {
  const {q,page,before,ap}=await collectionCheckout(390,'BFS');
  const expectedAmount=before+ap.fee;
  await choose(page,true);await ackPrice(page);
  await page.getByRole('button',{name:/Pay £.*Confirm Booking/}).first().click();
  await page.getByText(PAYMENT_UNCERTAIN_MESSAGE,{exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:/Pay £.*Confirm Booking/}).isDisabled(),true,'An ambiguous 503 must block another payment attempt');
  assert.equal(q.requests.length,1);assert.equal(q.requests[0].booking.terminalAccessChoices['outbound:BFS:pick-up'],'meet-greet');
  assert.equal(q.requests[0].acceptedFinalAmountGbp,expectedAmount);
      await q.context.route('**/payments/confirm',route=>route.fulfill({contentType:'application/json',body:JSON.stringify({amountPaid:`£${expectedAmount.toFixed(2)}`,paymentReference:'TEST-ONLY',customerReference:'MAT-TEST',customerEmailSent:true,ownerEmailSent:true,emailSent:true,calendarLogged:true,paymentMethod:'FULL_ONLINE',totalFare:expectedAmount,meetGreetFeeGbp:ap.fee})}));
  await page.goto(`${base}/booking-confirmed/?payment=return&checkout_id=isolated-confirmed`);
  await page.getByRole('heading',{name:'Thank You for Your Booking',exact:true}).waitFor();
  assert.match(await page.locator('main').innerText(),/Meet & Greet: £18.25/);
  await q.context.close();console.log('PASS 390 BFS payment attempt and booking confirmation show the selected Meet & Greet');
 }
 // Owner, 25 Dec 2026: "The £15 upgrade should be additional to the standard quoted fare at all three airports.
 // Existing airport access, parking and toll charges must remain applicable. The Meet & Greet price must remain
 // dashboard-configurable." With the owner switch "Always include Belfast airport access charges" on (the live
 // setting) the standard fare carries the Terminal Access charge, so Yes must add the whole Meet & Greet price
 // to that fare and the access charge must stay. Both amounts here are non-default dashboard prices.
 {
  const TERMINAL={bfsGbp:6,bhdGbp:3,alwaysIncluded:true};
  // Both Belfast airports on a phone, and Belfast International at desktop width.
  for(const [key,width] of [['BFS',390],['BHD',390],['BFS',1280]]) {
   const ap=AIRPORTS[key],terminal=key==='BFS'?TERMINAL.bfsGbp:TERMINAL.bhdGbp;
   const q=await quote(base,width,68,true,true,ap.fee,ap,TERMINAL),{page}=q;
   const before=await vehicleTotal(page,width);
   assert.equal(cents(before),cents(63+terminal),`${key} always included: the standard fare carries the ${gbp(terminal)} airport access charge`);
   await toCheckout(page);
   await page.locator('[data-meet-greet-choice]').first().waitFor();
   assert.equal(await payCents(page),cents(before),`${key} always included: the standard fare is payable until the customer chooses`);
   await fillDetails(page);
   await choose(page,true);
   assert.equal(await payCents(page),cents(before+ap.fee),`${key} always included: Yes adds the whole ${gbp(ap.fee)} to the standard fare`);
   // Both amounts are shown, each at its own price. Phones and tablets: a summary line each.
   // Desktop: one line of the booking card names both (its price breakdown totals them as airport services).
   const access=page.locator('[data-d2-pay-access]:visible'),meetGreet=page.locator('[data-d2-pay-meet-greet]:visible');
   const both=page.getByText(`Terminal Access — ${gbp(terminal)} + Meet & Greet — ${gbp(ap.fee)}`).filter({visible:true});
   if(width<1200){
    assert.equal(await access.count(),1,`${key} always included: the airport access charge keeps its own line with Meet & Greet`);
    assert.ok((await access.first().innerText()).includes(gbp(terminal)),`${key} always included: the access line shows ${gbp(terminal)}`);
    assert.equal(await meetGreet.count(),1,`${key} always included: Meet & Greet has its own line`);
    assert.ok((await meetGreet.first().innerText()).includes(gbp(ap.fee)),`${key} always included: the Meet & Greet line shows ${gbp(ap.fee)}`);
   } else {
    assert.ok(await both.count()>=1,`${key} ${width}px always included: the booking card names the access charge and Meet & Greet at their own prices`);
   }
   const note=page.locator('[data-meet-greet-access-note]:visible');
   if(await note.count())assert.match(await note.first().innerText(),/Meet & Greet is added to your price\. The airport access charge is still included\./,`${key} always included: the pickup note says the access charge stays`);
   assert.doesNotMatch(await page.locator('form').filter({has:page.locator('#name')}).innerText(),/No separate access charge/,`${key} always included: nothing says the access charge is dropped`);
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`${key} ${width}px always included: no horizontal scroll`);
   if(process.env.PREVIEW_DIR){
    await fs.mkdir(process.env.PREVIEW_DIR,{recursive:true});
    await page.locator('[data-meet-greet-choice]').first().evaluate(el=>el.scrollIntoView({block:'center'}));await page.screenshot({path:`${process.env.PREVIEW_DIR}/on-top-${key}-${width}-question.png`});
    await (width<1200?meetGreet:both).first().evaluate(el=>el.scrollIntoView({block:'center'}));await page.screenshot({path:`${process.env.PREVIEW_DIR}/on-top-${key}-${width}-summary.png`});
   }
   await choose(page,false);
   assert.equal(await payCents(page),cents(before),`${key} always included: No returns to the standard fare`);
   assert.equal(await page.locator('[data-d2-pay-meet-greet]:visible').count(),0,`${key} always included: no Meet & Greet line after No`);
   assert.equal(await both.count(),0,`${key} always included: Meet & Greet is not named in the booking card after No`);
   await choose(page,true);await ackPrice(page);
   await page.getByRole('button',{name:/Pay £.*Confirm Booking/}).first().click();
   await page.getByText(PAYMENT_UNCERTAIN_MESSAGE,{exact:true}).waitFor();
   assert.equal(q.requests.length,1);
   const request=q.requests[0];
   assert.equal(cents(request.acceptedFinalAmountGbp),cents(before+ap.fee),`${key} always included: the amount sent for payment is the standard fare plus Meet & Greet`);
   assert.equal(request.meetGreetPricing,'on-top-of-terminal-access-v1',`${key} always included: the page tells the server which rule its total follows`);
   assert.equal(request.booking.terminalAccessChoices[`outbound:${key}:pick-up`],'meet-greet',`${key} always included: choice sent per pickup`);
   assert.equal(request.airportFixedCostsGbp,FIXED_COSTS,`${key} always included: standard parking and toll costs unchanged`);
   await q.context.close();
   console.log('PASS',width,key,`always-included airport access: Meet & Greet ${gbp(ap.fee)} is added on top of the standard fare (${gbp(before)} to ${gbp(before+ap.fee)})`);
  }
 }
} finally {
 await Promise.allSettled(browsers.map(browser=>browser.close()));for(const server of servers)server.close();
}
