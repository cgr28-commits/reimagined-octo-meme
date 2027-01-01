/** Isolated verified-payment return screen checks. Never contacts SumUp or sends a booking/email. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium, webkit } from 'playwright';
import { skipCookieConsent } from './playwright-cookie-consent.mjs';
import { gotoWhenQuiet } from './playwright-open-when-quiet.mjs';
import { fictionalCustomer } from './fixtures/fictional-customers.ts';
const engine=process.env.PLAYWRIGHT_BROWSER || 'chromium';
const base=process.env.TEST_BASE_URL||'http://localhost:3000';
const output=`test-results/homepage-booking/${engine}`;
await fs.mkdir(output,{recursive:true});
// Airport parking and M1 tolls on the confirmation page (made-up bookings): the rows a customer reads add up
// to the booking total, a deposit is never shown as the full price, and nothing is named without evidence.
const who=fictionalCustomer(0);
const dublin={customerName:who.name,customerEmail:who.email,mobileNumber:who.mobile,pickupLabel:'Dublin Airport, Co. Dublin, Ireland',dropoffLabel:who.address,isAirportTrip:true,airportCode:'DUB',isFromAirport:true,returnJourney:false,tripLabel:'Dublin Airport to Lisburn',tripDate:'2027-02-10',tripTime:'14:20',returnDate:'',returnTime:'',flightNumber:'EI154',passengers:2,suitcases:2,vehicle:'Saloon (1–4 passengers)',termsAcceptedAt:'2026-11-20T10:00:00.000Z',originalEligibleJourneyPriceGbp:240.4,finalAmountPayableGbp:249};
const fareCases=[
 {name:'dublin-meet-greet',booking:{...dublin,meetGreetFeeGbp:15,finalAmountPayableGbp:264,airportAccessOption:'meet-greet'},result:{amountPaid:'£264.00',meetGreetFeeGbp:15},rows:['Journey fare: £240.00','Meet & Greet: £15.00','Dublin Airport pickup/parking: £5.00','M1 tolls: £4.00'],total:264},
 {name:'dublin-return',booking:{...dublin,returnJourney:true,originalEligibleJourneyPriceGbp:480,returnJourneySavingGbp:24,totalPromotionalSavingGbp:24,finalAmountPayableGbp:469},result:{amountPaid:'£469.00'},rows:['Journey fare: £480.00','Return Booking Discount: −£24.00','Dublin Airport pickup/parking: £5.00','M1 tolls: £8.00'],total:469},
 {name:'dublin-card-deposit',booking:dublin,result:{amountPaid:'£49.80',paymentMethod:'DEPOSIT_CARD_BALANCE',totalFare:249,onlineAmountPaid:49.8},rows:['Journey fare: £240.00','Dublin Airport pickup/parking: £5.00','M1 tolls: £4.00'],total:249,text:[/Deposit paid today: £49\.80/,/Balance by card: £199\.20/],not:/Amount paid: £249/},
 {name:'dublin-before-dated-charges',booking:{...dublin,termsAcceptedAt:'2026-10-20T10:00:00.000Z'},result:{amountPaid:'£249.00'},rows:['Journey fare: £240.40'],not:/M1 tolls|pickup\/parking/},
 {name:'dublin-cash-deposit',booking:dublin,result:{amountPaid:'£49.80',paymentMethod:'DEPOSIT_CASH',totalFare:249,onlineAmountPaid:49.8,cashBalanceDue:199.2},rows:['Journey fare: £240.00','M1 tolls: £4.00'],total:249,text:[/£199\.20/],not:/Amount paid: £249/},
 // The saved booking is not proof of payment: a different confirmed amount, or a deposit with no total, names nothing.
 {name:'confirmed-amount-differs',booking:dublin,result:{amountPaid:'£229.00'},rows:['Journey fare: £240.40'],text:[/Amount paid: £229\.00/],not:/M1 tolls|pickup\/parking/},
 {name:'deposit-without-total',booking:dublin,result:{amountPaid:'£49.80',paymentMethod:'DEPOSIT_CARD_BALANCE'},rows:['Journey fare: £240.40'],not:/M1 tolls|pickup\/parking/},
 {name:'belfast-to-dublin-airport',booking:{...dublin,isAirportToAirport:true,isFromAirport:false,pickupAirportCode:'BFS',dropoffAirportCode:'DUB'},result:{amountPaid:'£249.00'},rows:['Journey fare: £240.40'],not:/M1 tolls|pickup\/parking/},
];
const browser=await ({chromium,webkit}[engine]).launch();
try {
 for (const width of [390,768,1280]) {
  let state='paid',calls=0, confirmationGate, fareResult;
  const context=await browser.newContext({viewport:{width,height:900},reducedMotion:'reduce'});
  await skipCookieConsent(context);
  await context.route('**/*',async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.origin===new URL(base).origin)return route.continue();
   if(req.method()==='POST'&&url.pathname.includes('confirm')) {
    calls++;
    await confirmationGate;
    if(state==='error'||state==='pending')return route.fulfill({status:400,contentType:'application/json',body:JSON.stringify({error:state==='pending'?'Payment has not been completed':'Unable to verify payment'})});
    if(state==='fare')return route.fulfill({contentType:'application/json',body:JSON.stringify({paymentReference:who.paymentReference,customerReference:who.bookingReference,customerEmailSent:true,ownerEmailSent:true,emailSent:true,calendarLogged:true,...fareResult})});
    return route.fulfill({contentType:'application/json',body:JSON.stringify({amountPaid:state==='deposit'?'£20.00':'£100.00',paymentReference:'SUMUP-EXAMPLE',customerReference:'MAT-1234',customerEmailSent:true,ownerEmailSent:true,emailSent:true,calendarLogged:true,...(state==='deposit'?{paymentMethod:'DEPOSIT_CASH',totalFare:100,onlineAmountPaid:20,cashBalanceDue:80}:{})})});
   }
   return route.abort();
  });
  const page=await context.newPage();
  await gotoWhenQuiet(page, `${base}/booking-confirmed/`);
  await page.getByRole('heading',{name:'Checking your payment',exact:true}).waitFor();
  assert.equal(await page.locator('[data-confirmed-booking-number]').count(),0);
  assert.equal(calls,0);
  for(const test of ['paid','deposit','error','pending']) {
   state=test;
   let releaseConfirmation;
   confirmationGate=new Promise(resolve=>{releaseConfirmation=resolve;});
   await gotoWhenQuiet(page, `${base}/booking-confirmed/?payment=return&checkout_id=test-${width}-${test}`);
   await page.getByRole('heading',{name:'Confirming your payment…',exact:true}).waitFor();
   assert.equal(await page.locator('[data-confirmed-booking-number]').count(),0);
   releaseConfirmation();
   if(test==='paid'||test==='deposit') {
    await page.getByRole('heading',{name:'Thank You for Your Booking',exact:true}).waitFor();
    assert.match(await page.locator('[data-confirmed-booking-number]').innerText(),/Your booking number\s+MAT-1234/i);
    assert.ok(await page.locator('[data-confirmed-booking-number]').isVisible());
    assert.match(await page.locator('main').innerText(),/Payment reference: SUMUP-EXAMPLE/);
    if(test==='deposit')assert.match(await page.locator('main').innerText(),/80/);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await page.screenshot({path:`${output}/${width}-payment-confirmation-${test}.png`,fullPage:true});
    await page.getByRole('link',{name:'Back to home',exact:true}).click();
    await page.locator('#quote-section-passengers').waitFor();
    assert.equal(new URL(page.url()).pathname,'/');
   } else {
    await page.getByRole('heading',{name:test==='pending'?'Payment processing':'Payment check',exact:true}).waitFor();
    assert.equal(await page.locator('[data-confirmed-booking-number]').count(),0);
    assert.equal(await page.getByRole('heading',{name:'Thank You for Your Booking',exact:true}).count(),0);
   }
  }
  for(const test of fareCases) {
   state='fare';
   fareResult=test.result;
   const checkoutId=`fare-${width}-${test.name}`;
   await page.evaluate(pending=>localStorage.setItem('matni-pending-payment',JSON.stringify(pending)),{checkoutId,booking:test.booking});
   await gotoWhenQuiet(page, `${base}/booking-confirmed/?payment=return&checkout_id=${checkoutId}`);
   await page.getByRole('heading',{name:'Thank You for Your Booking',exact:true}).waitFor();
   const text=await page.locator('main').innerText();
   const rows=await page.locator('main li').allInnerTexts();
   for(const row of test.rows)assert.equal(rows.filter(line=>line===row).length,1,`${test.name}: "${row}" once, in ${JSON.stringify(rows)}`);
   if(test.total){
    const sum=rows.filter(line=>/: −?£[\d.]+$/.test(line)&&!line.startsWith('Total saved')).reduce((total,line)=>total+(line.includes('−')?-1:1)*Number(line.replace(/^.*£/,'')),0);
    assert.equal(Math.round(sum*100),test.total*100,`${test.name}: rows add up to the booking total`);
   }
   for(const pattern of test.text??[])assert.match(text,pattern,test.name);
   if(test.not)assert.doesNotMatch(text,test.not,test.name);
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`${test.name}: no sideways scroll`);
   await page.screenshot({path:`${output}/${width}-payment-confirmation-${test.name}.png`,fullPage:true});
  }
  // Narrow phone with enlarged text: the longest list still fits and nothing is cut off.
  if(width===390) {
   await page.setViewportSize({width:320,height:900});
   await page.evaluate(()=>{document.documentElement.style.fontSize='200%';});
   assert.ok(await page.evaluate(()=>[...document.querySelectorAll('main li')].every(li=>li.scrollWidth<=li.clientWidth+1&&li.getBoundingClientRect().right<=innerWidth+1)),'320px with 200% text: rows fit');
   await page.screenshot({path:`${output}/320-large-text-confirmation.png`,fullPage:true});
  }
  console.log(`PASS ${width}px: airport parking and toll rows add up; deposits and bookings without evidence are not overstated`);
  console.log(`PASS ${width}px: direct visit/loading/pending/error cannot show success; verified paid/deposit show MAT number, payment reference and correct balances; no overflow`);
  await context.close();
 }
} finally { await browser.close(); }
