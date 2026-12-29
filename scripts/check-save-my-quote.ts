/** Isolated storage/email integration. Every network request is mocked. */
import assert from 'node:assert/strict';
import { handleCreateSavedQuote, handleGetSavedQuote, buildAuthoritativeSavedQuotePricing, processSavedQuoteReminders } from '../workers/addresses/src/saved-quote-handlers';
import { getBookingSettings, updateSaveQuoteSettings, updateDepositCashSettings } from '../workers/addresses/src/booking-settings-store';
import { DEFAULT_SAVE_QUOTE_SETTINGS, parseSaveQuoteSettings } from '../shared/save-quote-settings';
import { defaultOwnerPricingSettings } from '../shared/owner-pricing-config';
import { SAVED_QUOTE_TTL_SECONDS, normalizeSavedQuoteToken, savedQuoteTokenKey, isSavedQuoteExpired } from '../shared/saved-quote';
import { quickQuoteKey } from '../shared/quick-quote';
import { savedQuoteWhatsAppUrl } from '../src/lib/saved-quote-share';
import { SALOON_VEHICLE, ESTATE_VEHICLE } from '../src/lib/vehicle-selection';
import worker from '../workers/addresses/src/index';

const futureDate=(days:number)=>new Date(Date.now()+days*86400000).toISOString().slice(0,10);

async function main() {
 const data = new Map<string,string>(); const ttls = new Map<string,number>();
 const store = {
  async get(k:string,type?:string) { const v=data.get(k); return v==null?null:type==='json'?JSON.parse(v):v; },
  async put(k:string,v:string,opts?:{expirationTtl?:number}) { data.set(k,v); ttls.set(k,opts?.expirationTtl || 0); },
  async delete(k:string) { data.delete(k); },
  async list() { return {keys:[],list_complete:true}; },
 } as unknown as KVNamespace;
 const origin='https://www.myairporttaxini.co.uk';
 const env={TRACKING_STORE:store, GOOGLE_PLACES_API_KEY:'mock-google',RESEND_API_KEY:'mock-resend', SITE_ORIGIN:origin};
 const pricing=defaultOwnerPricingSettings();
 data.set('owner:pricing-settings',JSON.stringify(pricing));
 const journey={pickupLabel:'Belfast City Hall, Belfast BT1 5GS, UK', dropoffLabel:'Belfast International Airport', pickupPlaceId:'test-city-hall',dropoffPlaceId:'airport-bfs', pickupLat:0,pickupLng:0,dropoffLat:0,dropoffLng:0, airportCode:'BFS',isAirportTrip:true,isFromAirport:false, tripDate:futureDate(30),tripTime:'12:00',returnJourney:true,returnDate:futureDate(34),returnTime:'12:00',passengers:2,suitcases:1,vehicle:ESTATE_VEHICLE,tripLabel:'Airport transfer'};
 let sends=0; let mail:Record<string,unknown>={}; let failEmail=false;
 let ownerSends=0; let ownerMail:Record<string,unknown>={};
 const originalFetch=globalThis.fetch;
 globalThis.fetch=async (input,init) => {
  const req=new Request(input,init), u=new URL(req.url);
  if(u.hostname==='places.googleapis.com')return Response.json({id:'test-city-hall',formattedAddress:journey.pickupLabel,location:{latitude:54.5966472,longitude:-5.9300677},addressComponents:[{longText:'United Kingdom',shortText:'GB',types:['country']}]});
  if(u.pathname.includes('/route/v1/driving/')) { assert.ok(!u.pathname.includes('/0,0'),'client coordinates are not trusted'); return Response.json({code:'Ok',routes:[{distance:25830,duration:1506}]}); }
  if(u.hostname==='api.mailchannels.net') return Response.json({message:'mock failure'},{status:500});
  if(u.hostname==='api.resend.com'){const body=await req.json() as Record<string,unknown>; if(JSON.stringify(body.to).includes('bookings@myairporttaxini.co.uk')){ownerSends++;ownerMail=body;return Response.json({id:'mock-owner-email'});} sends++;mail=body;return failEmail?Response.json({message:'mock failure'},{status:500}):Response.json({id:'mock-email'});}
  throw new Error(`Unexpected network request: ${u.hostname}${u.pathname}`);
 };
 let ip=0;
 const create=(body:unknown,addr=String(++ip))=>handleCreateSavedQuote(new Request(origin+'/saved-quotes',{method:'POST',headers:{'Content-Type':'application/json','CF-Connecting-IP':addr},body:JSON.stringify(body)}),env,origin);
 try {
  assert.equal(SAVED_QUOTE_TTL_SECONDS,604800);
  assert.deepEqual((await getBookingSettings(store)).saveQuote,DEFAULT_SAVE_QUOTE_SETTINGS);
  assert.throws(()=>parseSaveQuoteSettings({...DEFAULT_SAVE_QUOTE_SETTINGS,validityDays:8}));
  await updateSaveQuoteSettings(store,{...DEFAULT_SAVE_QUOTE_SETTINGS,popupDelaySeconds:30,validityDays:3});
  await updateDepositCashSettings(store,{enabled:true,percent:20,minimumGbp:15});
  assert.equal((await getBookingSettings(store)).saveQuote.popupDelaySeconds,30,'unrelated setting updates preserve Save My Quote');
  await updateSaveQuoteSettings(store,DEFAULT_SAVE_QUOTE_SETTINGS);
  const res=await create({channel:'email',customerEmail:'save@example.invalid',journey:{...journey,eventTransfer:true},pricing:{totalAmount:1}});
  assert.equal(res.status,200,await res.clone().text());
  const saved=await res.json() as any;
  assert.ok(saved.amount>1); assert.equal(saved.quote.journey.vehicle,ESTATE_VEHICLE);
  assert.equal(saved.emailSent,true);assert.equal(sends,1);
  assert.equal(ownerSends,1,'owner is told about the saved quote');
  assert.match(String(ownerMail.subject),/^Quote saved — £/);
  assert.ok(String(ownerMail.text).includes('save@example.invalid'),'owner email shows the customer email');
  assert.equal(saved.quote.journey.outboundAirportAccessChoice,'free','missing access choice stays free after saving');
  assert.equal(saved.quote.journey.returnAirportAccessChoice,'free');
  assert.equal(mail.subject,'Your Airport Transfer Quote — My Airport Taxi NI');
  // A dated journey gets a held fixed-price Quick Quote: the email books at exactly that price.
  assert.equal(saved.priceHeld,true,'dated journey holds its price');
  assert.equal(saved.heldPrice.amount,saved.amount,'held price is the price shown');
  assert.equal(saved.heldPrice.amountLabel,`£${saved.amount.toFixed(saved.amount%1===0?0:2)}`,'Quick Quote amount label');
  assert.match(saved.heldPrice.bookingUrl,/\/book-quote\/\?id=/);
  assert.ok(Math.abs(Date.parse(saved.heldPrice.heldUntil)-Date.parse(saved.expiresAt))<60000,'held until the saved quote expiry (7 days)');
  const qq=JSON.parse(data.get(quickQuoteKey(saved.heldPrice.quickQuoteId))!);
  assert.equal(saved.quote.journey.eventTransfer,true);
  assert.equal(qq.journey.eventTransfer,true,'held links retain the event purpose without matching the destination');
  assert.equal(qq.quotedAmount,saved.amount);assert.equal(qq.expiresAt,saved.heldPrice.heldUntil);assert.equal(qq.createdByOwner,false);
  for(const value of [`Book now at ${saved.heldPrice.amountLabel}`,saved.heldPrice.bookingUrl,`is held until ${saved.heldPrice.heldUntilLabel}`,saved.quoteUrl,'Vehicle:','Passengers:','Suitcases:']) assert.ok(String(mail.text).includes(value),value);
  assert.ok(String(mail.html).includes(saved.heldPrice.bookingUrl.replace(/&/g,'&amp;')),'HTML Book now button uses the held link');
  assert.doesNotMatch(String(mail.text),/recalculated/i);
  assert.doesNotMatch(String(mail.text)+String(mail.html),/surcharge/i);
  // Charge / saving lines appear only when they apply (no "£0.00" lines).
  assert.doesNotMatch(String(mail.text),/(Airport charges|Return saving) included: £0\.00/);
  assert.equal((Date.parse(saved.expiresAt)-Date.parse(saved.quote.createdAt))/86400000,7);
  assert.ok(ttls.get(savedQuoteTokenKey(saved.token))! <= 604800);
  assert.match(saved.quoteUrl, /\/quote\/#t=[a-f0-9]{48}$/);
  assert.equal(normalizeSavedQuoteToken(saved.token+'!'),'');
  assert.ok(!saved.quoteUrl.includes('save@'));
  assert.ok(![...data.keys()].some(k=>k.includes('save@example.invalid')));
  for(const mobile of [true,false]) {
    const link=new URL(savedQuoteWhatsAppUrl(saved,mobile));
    assert.equal(link.hostname,mobile?'wa.me':'web.whatsapp.com');
    assert.equal(link.searchParams.has('phone'),false,'customer chooses recipient');
    assert.ok(link.searchParams.get('text')?.includes(saved.reference));
    assert.ok(link.searchParams.get('text')?.includes(saved.heldPrice.bookingUrl),'WhatsApp share uses the held booking link');
    assert.match(link.searchParams.get('text')!,/each for your group of 2/);
    assert.doesNotMatch(link.searchParams.get('text')!,/recalculated|surcharge/i);
  }
  const lookup=await handleGetSavedQuote(new Request(origin+'/saved-quotes/by-token?t='+saved.token),env,origin);
  assert.equal(lookup.status,200);assert.equal(lookup.headers.get('Cache-Control'),'no-store');
  const looked=(await lookup.json() as any).quote;
  assert.deepEqual(looked.journey,saved.quote.journey);
  assert.equal(looked.heldPrice.bookingUrl,saved.heldPrice.bookingUrl,'lookup returns the held link');
  const before=await buildAuthoritativeSavedQuotePricing({journey,googlePlacesApiKey:'mock-google',pricing});assert.ok(before.ok);
  const changed=structuredClone(pricing);changed.estate.upliftGbp+=10;
  const after=await buildAuthoritativeSavedQuotePricing({journey,googlePlacesApiKey:'mock-google',pricing:changed});assert.ok(after.ok);
  assert.ok(after.pricing.totalAmount>before.pricing.totalAmount,'same schedule recalculates changed pricing');
  const saloon=await buildAuthoritativeSavedQuotePricing({journey:{...journey,vehicle:SALOON_VEHICLE},googlePlacesApiKey:'mock-google',pricing});assert.ok(saloon.ok);
  assert.ok(saloon.pricing.totalAmount<before.pricing.totalAmount,'selected Estate retained');
  const inbound={...journey, pickupLabel:journey.dropoffLabel,dropoffLabel:journey.pickupLabel,pickupPlaceId:journey.dropoffPlaceId,dropoffPlaceId:journey.pickupPlaceId,isFromAirport:true,returnJourney:false};
  const pickupFare=await buildAuthoritativeSavedQuotePricing({journey:inbound,googlePlacesApiKey:'mock-google',pricing});assert.ok(pickupFare.ok);
  const meetFare=await buildAuthoritativeSavedQuotePricing({journey:{...inbound,optionalMeetGreetSelected:true},googlePlacesApiKey:'mock-google',pricing});assert.ok(meetFare.ok);
  assert.equal(meetFare.pricing.totalAmount-pickupFare.pricing.totalAmount,pricing.meetGreet.bfsGbp,'saved Meet & Greet uses configured charge exactly once');
  // No date/time: no held price; the email asks for the date and time instead.
  const undatedRes=await create({channel:'email',customerEmail:'undated@example.invalid',journey:{...journey,tripDate:'',tripTime:'',returnDate:'',returnTime:''}});
  assert.equal(undatedRes.status,200,await undatedRes.clone().text());
  const undated=await undatedRes.json() as any;
  assert.equal(undated.priceHeld,false);assert.equal(undated.heldPrice,undefined);
  assert.ok(String(mail.text).includes('Add your date and time to see your fixed price.'));
  assert.doesNotMatch(String(mail.text),/held until|book-quote|surcharge/i);
  data.set('owner:pricing-settings',JSON.stringify(changed));
  // The website quote tool caches owner pricing for a few seconds; step past it like production does.
  const realNow=Date.now;Date.now=()=>realNow()+120000;
  const requote=await worker.fetch(new Request(origin+'/saved-quotes/requote',{method:'POST',headers:{'Content-Type':'application/json',Origin:origin},body:JSON.stringify({token:saved.token})}),env as never);
  Date.now=realNow;
  assert.equal(requote.status,200,await requote.clone().text());
  assert.equal((await requote.json() as any).amount,after.pricing.totalAmount);
  assert.equal(JSON.parse(data.get(savedQuoteTokenKey(saved.token))!).pricing.totalAmount,saved.amount,'original snapshot unchanged');
  const whatsapp=await create({channel:'whatsapp',journey});assert.equal(whatsapp.status,200);assert.equal(sends,2,'WhatsApp does not send email');
  const regularQuote=await whatsapp.json() as any;
  assert.equal(regularQuote.quote.customerEmail,'');
  assert.doesNotMatch(new URL(savedQuoteWhatsAppUrl(regularQuote,true)).searchParams.get('text')!,/each for your group of 2/);
  const cron=await processSavedQuoteReminders(env);assert.equal(cron.firstReminders+cron.finalReminders,0);assert.equal(sends,2);
  failEmail=true;
  const failed=await create({channel:'email',customerEmail:'failure@example.invalid',journey});assert.equal(failed.status,200);
  const failure=await failed.json() as any;assert.equal(failure.emailSent,false);assert.ok(failure.quoteUrl);
  failEmail=false;
  for(let i=0;i<3;i++) assert.equal((await create({channel:'email',customerEmail:'limit@example.invalid',journey})).status,200);
  assert.equal((await create({channel:'email',customerEmail:'limit@example.invalid',journey})).status,429,'recipient limit applies across IPs');
  for(let i=0;i<10;i++) assert.equal((await create({channel:'whatsapp',journey},'fixed-ip')).status,200);
  assert.equal((await create({channel:'whatsapp',journey},'fixed-ip')).status,429);
  await updateSaveQuoteSettings(store,{...DEFAULT_SAVE_QUOTE_SETTINGS,whatsappEnabled:false});
  assert.equal((await create({channel:'whatsapp',journey})).status,403);
  await updateSaveQuoteSettings(store,{...DEFAULT_SAVE_QUOTE_SETTINGS,enabled:false});
  assert.equal((await create({channel:'email',customerEmail:'x@example.invalid',journey})).status,403);
  const record=JSON.parse(data.get(savedQuoteTokenKey(saved.token))!);
  assert.equal(isSavedQuoteExpired(record,new Date(record.expiresAt)),true);
  record.expiresAt=new Date(Date.now()-1000).toISOString();data.set(savedQuoteTokenKey(saved.token),JSON.stringify(record));
  const expired=await handleGetSavedQuote(new Request(origin+'/saved-quotes/by-token?t='+saved.token),env,origin);
  assert.equal(expired.status,409);assert.equal((await expired.json() as any).quote,undefined,'expired links reveal no journey');
  const invalid=await handleGetSavedQuote(new Request(origin+'/saved-quotes/by-token?t='+saved.token+'!'),env,origin);assert.equal(invalid.status,404);
  console.log('PASS settings persistence, selected vehicle, return fares, current repricing, mocked email delivery/failure, WhatsApp URLs, private tokens, expiry/retention, no reminders, IP and recipient abuse limits. No live email or payment sent.');
 } finally {globalThis.fetch=originalFetch;}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
