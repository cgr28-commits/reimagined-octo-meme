/** Actual Worker payment lifecycle, fictional customers and simulated provider only. */
import assert from "node:assert/strict";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { SERVED_AIRPORTS } from "../shared/served-airports";

import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { SALOON_VEHICLE, MINIBUS_VEHICLE } from "../src/lib/vehicle-selection";


import { loadShortNoticeWorkerBuild } from "./fixtures/short-notice-worker-build";
import { configureStripe } from "../workers/addresses/shared/stripe-payments";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";



import { defaultSmartOpsState } from "../workers/addresses/src/smart-ops-store";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { createPersonalQuote, getPersonalQuoteByCode, tryAcquirePersonalQuoteReservation, bindPersonalQuoteReservationCheckout } from "../workers/addresses/src/personal-quote-store";
import { runShortNoticeDeadline, processExpiredShortNoticeResponseWindows } from "../workers/addresses/src/short-notice-handlers";
import { getShortNoticeByReference, saveShortNoticeBooking, configureShortNoticeDecisionCoordinator } from "../workers/addresses/src/short-notice-store";
import { savePendingCheckout, getPendingCheckout } from "../workers/addresses/src/pending-checkout-store";
import { getPaidBookingRecordByCheckoutId } from "../workers/addresses/src/paid-booking-store";
import { isolatedPaymentCoordinator, isolatedShortNoticeCoordinator } from "./fixtures/payment-coordinator";
import { checkoutHoldConfirmedUnpaid } from "../workers/addresses/src/stripe-holds";
import { sweepShortNoticeCardHolds } from "../workers/addresses/src/short-notice-card-hold";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";

const ORIGIN = "https://www.myairporttaxini.co.uk";
const OWNER = "isolated-owner-key";
const HOME = { placeId: "test-home", address: "12 Example Street, Belfast BT4 1AA, UK", lat: 54.6063, lng: -5.8711 };
const customer = fictionalCustomer(0);
type Back = { date: string; time: string };

async function main() {
  const [activation, compatibility] = await Promise.all([loadShortNoticeWorkerBuild(true),loadShortNoticeWorkerBuild(false)]);
  let currentWorker = activation;
  const worker = { fetch: (...args: Parameters<typeof activation.default.fetch>) => currentWorker.default.fetch(...args) };
  const releaseShortNoticeHoldForReference = (...args: Parameters<typeof activation.releaseShortNoticeHoldForReference>) => currentWorker.releaseShortNoticeHoldForReference(...args);
  const runShortNoticeRecoveryAlarm = (...args: Parameters<typeof activation.runShortNoticeRecoveryAlarm>) => currentWorker.runShortNoticeRecoveryAlarm(...args);
  const RealDate = Date;
  const realFetch = globalThis.fetch;
  let now = RealDate.parse("2027-01-11T12:00:00Z");
  class ClockDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(now);
      else super(...(args as [string]));
    }
    static now() {
      return now;
    }
  }
  globalThis.Date = ClockDate as DateConstructor;

  let failing: (key: string) => boolean = () => false;
  let reads = 0;
  const data = new Map<string, string>();
  const store = {
    async get(key: string, type?: string | { type?: string }) {
      reads += 1;
      if (failing(key)) throw new Error("isolated storage read failure");
      const raw = data.get(key) ?? null;
      return raw !== null && (typeof type === "string" ? type : type?.type) === "json" ? JSON.parse(raw) : raw;
    },
    async put(key: string, value: string) {
      if (failPendingWrite && key.startsWith("pending-checkout:")) throw new Error("fictional persistence outage");
      data.set(key, value);
    },
    async delete(key: string) {
      data.delete(key);
    },
    async list({ prefix = "" }: { prefix?: string } = {}) {
      return { keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
    },
  } as unknown as KVNamespace;
  const env = {
    TRACKING_STORE: store, SHORT_NOTICE_DECISION_COORDINATOR: isolatedShortNoticeCoordinator(), QUOTE_LEAD_COORDINATOR: isolatedPaymentCoordinator(), OWNER_ACCESS_KEY: OWNER, GOOGLE_PLACES_API_KEY: "mock", SUMUP_API_KEY: "mock", SUMUP_MERCHANT_CODE: "mock",
    QUOTE_RECEIPT_SECRET: "isolated-receipt-secret", PUBLIC_SITE_ORIGIN: ORIGIN, RESEND_API_KEY: "mock",
    BOOKING_TO_EMAIL: "owner@example.com", BOOKING_FROM_EMAIL: "bookings@example.com",
  } as never;

  let paymentPages = 0;
  let ownerEmails = 0, captures = 0, releases = 0;
  let providerFailure = false, failPendingWrite = false, captureUncertain = false, releaseFailure = false;
  let failCoordinatorAfterPost = false, coordinatorUnreadable = false;
  const testCoordinator = () => {
    const ns=isolatedShortNoticeCoordinator();
    return {idFromName:(name:string)=>ns.idFromName(name),get:(id:DurableObjectId)=>{
      const stub=ns.get(id);
      return {fetch:(url:string,init:RequestInit)=>coordinatorUnreadable?Promise.resolve(Response.json({error:"fictional coordinator outage"},{status:503})):stub.fetch(url,init)};
    }} as unknown as DurableObjectNamespace;
  };
  const testLedger=()=>{
    const values=new Map<string,unknown>();let queue=Promise.resolve();
    const ledger=new BookingReservations({
      storage:{list:async({prefix}:{prefix:string})=>new Map([...values].filter(([k])=>k.startsWith(prefix)).map(([k,v])=>[k,structuredClone(v)])),
        get:async(k:string)=>structuredClone(values.get(k)),
        put:async(entries:Record<string,unknown>)=>{for(const[k,v]of Object.entries(entries))values.set(k,structuredClone(v));},
        delete:async(keys:string[])=>{for(const k of keys)values.delete(k);},getAlarm:async()=>null,setAlarm:async()=>{}},
      blockConcurrencyWhile:<T>(fn:()=>Promise<T>):Promise<T>=>{const next=queue.then(fn,fn);queue=next.then(()=>{},()=>{});return next;},
    } as never,{});
    return {idFromName:(name:string)=>name,get:()=>({fetch:(url:string,init:RequestInit)=>ledger.fetch(new Request(url,init))})} as unknown as DurableObjectNamespace;
  };
  let pauseRead: { entered: () => void; wait: Promise<void> } | undefined;
  const pauseNextProviderRead = () => {
    let resume!: () => void, entered!: () => void;
    const wait = new Promise<void>(resolve => { resume = resolve; });
    const ready = new Promise<void>(resolve => { entered = resolve; });
    pauseRead = { entered, wait };
    return { ready, resume };
  };

  const sessions = new Map<string, any>();
  /** What each payment page was opened for. */
  const charged: number[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "places.googleapis.com")
      return Response.json({ id: HOME.placeId, formattedAddress: HOME.address, displayName: { text: "12 Example Street" }, types: ["street_address"], location: { latitude: HOME.lat, longitude: HOME.lng }, addressComponents: [{ longText: "12", types: ["street_number"] }, { longText: "Example Street", types: ["route"] }, { longText: "BT4 1AA", types: ["postal_code"] }, { longText: "United Kingdom", shortText: "GB", types: ["country"] }] });
    if (url.pathname.includes("/route/v1/driving/")) return Response.json({ code: "Ok", routes: [{ distance: 32000, duration: 1800 }] });
    if (url.hostname === "api.sumup.com" && request.method === "POST") {
      const body = (await request.json()) as { amount: number; checkout_reference: string };
      paymentPages += 1;
      charged.push(body.amount);
      return Response.json({ id: `isolated-${paymentPages}`, checkout_reference: body.checkout_reference, hosted_checkout_url: "https://checkout.sumup.com/isolated", status: "PENDING", amount: body.amount }, { status: 201 });
    }
    if (url.hostname === "api.stripe.com" && request.method === "POST" && url.pathname === "/v1/checkout/sessions") {
      const form = new URLSearchParams(await request.text());
      if (providerFailure) return Response.json({error:{message:"fictional provider failure"}}, {status:502});
      paymentPages += 1;
      const amount = Number(form.get("line_items[0][price_data][unit_amount]"));
      const ref = form.get("client_reference_id"), sn = form.get("metadata[short_notice_reference]");
      if (sn) {
        assert.equal(form.get("payment_intent_data[capture_method]"), "manual");
        const requestRecord=await getShortNoticeByReference(store,sn);
        if (requestRecord?.cardHoldRequired) {
          assert.equal(requestRecord.cardHoldSetupUncertain,true,"strict setup marked before provider POST");
          assert.equal(Number(form.get("expires_at"))-Math.floor(now/1000),31*60,"mandatory hold checkout is bounded to Stripe minimum");
        }
      }
      const meta = {checkout_reference:ref, short_notice_reference:sn};
      const id = `cs_test_isolated${paymentPages}`;
      const state = {id,status:"open",object:"checkout.session",expires_at:Number(form.get("expires_at")),
        client_reference_id:ref,created:Math.floor(now/1000),payment_status:"unpaid",
        client_secret:"isolated_secret_fixture",currency:"gbp",amount_total:amount,metadata:meta,
        payment_intent:{id:`pi_test_isolated${paymentPages}`,object:"payment_intent",
          status:"requires_payment_method",amount,amount_capturable:0,amount_received:0,
          currency:"gbp",capture_method:form.get("payment_intent_data[capture_method]") || "automatic",metadata:meta,created:Math.floor(now/1000)}};
      sessions.set(id,state);
      if (failCoordinatorAfterPost) coordinatorUnreadable=true;
      return Response.json(state);
    }
    if (url.hostname === "api.stripe.com") {
      const id = url.pathname.includes("/checkout/sessions/") ? url.pathname.split("/")[4] : url.pathname.split("/")[3];
      const session = sessions.get(id) ?? [...sessions.values()].find(s=>s.payment_intent.id===id);
      assert.ok(session, "fictional provider session");
      if (request.method === "GET") {
        const snapshot = structuredClone(url.pathname.includes("/payment_intents/") ? session.payment_intent : session);
        const blocked = pauseRead;
        if (blocked) { pauseRead = undefined; blocked.entered(); await blocked.wait; }
        return Response.json(snapshot);
      }
      if (url.pathname.endsWith("/expire")) { session.status="expired"; session.payment_intent.status="canceled"; releases++; return Response.json(session); }
      if (url.pathname.endsWith("/cancel")) { if (releaseFailure) return Response.json({error:{message:"fictional release failure"}},{status:502}); session.payment_intent.status="canceled"; session.payment_intent.amount_capturable=0; releases++; return Response.json(session.payment_intent); }
      if (url.pathname.endsWith("/capture")) {
        assert.equal(session.payment_intent.status,"requires_capture");
        const captureAmount=new URLSearchParams(await request.text()).get("amount_to_capture");
        const linkedRequest=session.metadata.short_notice_reference ? await getShortNoticeByReference(store,session.metadata.short_notice_reference) : null;
        if (linkedRequest?.cardHoldRequired) assert.equal(Number(captureAmount),session.amount_total);
        else if (captureAmount!==null) assert.equal(Number(captureAmount),session.amount_total);
        captures++; session.payment_intent.status="succeeded";session.payment_intent.amount_received=session.payment_intent.amount;
        session.payment_intent.amount_capturable=0;session.payment_status="paid";
        if (captureUncertain) return Response.json({error:{message:"fictional capture timeout after capture"}},{status:502});
        return Response.json(session.payment_intent);
      }
    }
    if (url.hostname === "api.resend.com") {
      ownerEmails++;
      return Response.json({ id: "mock-email" });
    }
    throw new Error(`Unexpected external call ${request.method} ${url.origin}${url.pathname}`);
  }) as typeof fetch;

  const airport = SERVED_AIRPORTS.find((a) => a.code === "BFS")!;

  /** A priced quote for that pickup, made before the block. */
  const quoteFor = async (date: string, time: string, vehicle: string, back?: Back) => {
    const res = await handleQuoteCalculateRequest(
      new Request("https://worker.test/quote/calculate", {
        method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({ pickupAddress: HOME.address, dropoffAddress: airport.formattedAddress, pickupPlaceId: HOME.placeId, dropoffPlaceId: airport.placeId, returnJourney: Boolean(back), outboundDate: date, outboundTime: time, returnDate: back?.date ?? "", returnTime: back?.time ?? "", passengers: 1, suitcases: 1, vehicleType: vehicle }),
      }), ORIGIN, env,
    );
    const quote = (await res.json()) as Record<string, never> & { amount: number; journeyFareGbp: number; airportFixedCostsGbp: number; quoteReceipt: string; preserveBfsMinimumPence: never };
    assert.equal(res.status, 200, `quote ${date} ${time}: ${JSON.stringify(quote)}`);
    return quote;
  };

  const waiting: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void waiting.push(p), passThroughOnException() {} } as never;
  const pay = async (date: string, time: string, vehicle: string, quote: Awaited<ReturnType<typeof quoteFor>>, agreed?: number, back?: Back): Promise<{ body: Record<string, any>; status: number }> => {
    const total = agreed ?? composeWebsiteFareBreakdown({ journeyFareBeforeAirportAccessGbp: quote.journeyFareGbp, airportFixedCostsGbp: quote.airportFixedCostsGbp, airportAccessChargeGbp: 0, returnJourney: Boolean(back), preserveFixedFarePence: quote.preserveBfsMinimumPence }).finalAmountPayableGbp;
    const booking = {
      estimatedPrice: `£${total.toFixed(2)}`, customerName: customer.name, customerEmail: customer.email, mobileNumber: customer.mobile, pickupLabel: HOME.address, dropoffLabel: airport.formattedAddress,
      tripLabel: "Airport drop-off", tripDate: date, tripTime: time, returnJourney: Boolean(back), returnDate: back?.date ?? "", returnTime: back?.time ?? "", returnFlightNumber: "", passengers: 1, suitcases: 1, vehicle, isAirportTrip: true, isFromAirport: false, airportCode: "BFS", termsAcceptedAt: new Date().toISOString(),
    };
    const res = await worker.fetch(
      new Request("https://worker.test/payments", {
        method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({ booking, pickupPlaceId: HOME.placeId, dropoffPlaceId: airport.placeId, quoteReceipt: quote.quoteReceipt, amount: total, acceptedFinalAmountGbp: total, journeyFareGbp: quote.journeyFareGbp, airportFixedCostsGbp: quote.airportFixedCostsGbp, description: "Isolated test", redirectUrl: `${ORIGIN}/booking-confirmed/` }),
      }), env, ctx,
    );
    await Promise.all(waiting.splice(0));
    const body = (await res.json()) as Record<string, unknown>;
    // The payment step adds the airport's drop-off charge: the customer reviews that total and carries on.
    if (body.code === "fare_mismatch" && agreed === undefined) return pay(date, time, vehicle, quote, Number(body.serverAmountGbp), back);
    return { status:res.status, body };
  };


  const DAY = "2027-01-11";
  const reset = (mode: "stripe" | "sumup") => {
    now=RealDate.parse("2027-01-11T12:00:00Z");
    currentWorker=activation;
    data.clear(); sessions.clear(); paymentPages=0; ownerEmails=0; captures=0; releases=0;
    providerFailure=false; failPendingWrite=false; captureUncertain=false; releaseFailure=false;
    failCoordinatorAfterPost=false;coordinatorUnreadable=false;
    delete (env as any).BOOKING_RESERVATIONS;delete (env as any).BOOKING_RESERVATIONS_MODE;
    Object.assign(env as object,{QUOTE_LEAD_COORDINATOR:isolatedPaymentCoordinator(), SHORT_NOTICE_DECISION_COORDINATOR:testCoordinator()});
    delete (env as any).STRIPE_SHORT_NOTICE_HOLDS;
    for (const key of ["PAYMENT_PROVIDER","STRIPE_SECRET_KEY","STRIPE_TEST_EMAILS"]) delete (env as any)[key];
    if (mode==="stripe") Object.assign(env as object,{PAYMENT_PROVIDER:"stripe-test",STRIPE_SECRET_KEY:"sk_test_isolated_fixture_only",STRIPE_TEST_EMAILS:customer.email});
    configureShortNoticeDecisionCoordinator((env as any).SHORT_NOTICE_DECISION_COORDINATOR);
    configureStripe(env);
    const pricing=defaultOwnerPricingSettings(); pricing.version=2;
    data.set("owner:pricing-settings",JSON.stringify(pricing));
    data.set("smart-ops:state",JSON.stringify(defaultSmartOpsState()));
    data.set("booking:settings",JSON.stringify({unavailablePeriods:[],minimumBookingNoticeHours:12,minimumShortNoticeLeadHours:1}));
  };
  const call = async (path:string, body?:object) => {
    const response=await worker.fetch(new Request(`https://worker.test${path}`,{method:body?"POST":"GET",
      headers:{"Content-Type":"application/json",Origin:ORIGIN,...(path.startsWith("/owner/")?{"X-Owner-Key":OWNER}:{})},...(body?{body:JSON.stringify(body)}:{})}),env,ctx);
    await Promise.all(waiting.splice(0));
    return {status:response.status, body:await response.json() as any};
  };
  const visible=async()=> (await call("/owner/short-notice")).body.bookings;
  const submit=async()=>pay(DAY,"15:00",SALOON_VEHICLE,await quoteFor(DAY,"15:00",SALOON_VEHICLE));
  const authorise=(id:string, wrong=false)=>{
    const state=sessions.get(id); assert.ok(state);
    state.status="complete"; state.payment_intent.status="requires_capture";
    state.payment_intent.amount_capturable=state.amount_total-(wrong?1:0);
  };
  const webhook=async(id:string)=>call(`/payments/webhook?checkout_id=${id}`,{});
  try {
    reset("sumup");
    const disabled=await submit();
    assert.equal(disabled.body.code,"card_hold_not_started",JSON.stringify(disabled));
    assert.equal(paymentPages,0); assert.equal(ownerEmails,0); assert.equal((await visible()).length,0);
    console.log("PASS disabled Stripe: no owner request, no page, no email");

    reset("stripe"); (env as any).STRIPE_SHORT_NOTICE_HOLDS="false";
    const off=await submit();
    assert.equal(off.body.code,"card_hold_not_started",JSON.stringify(off));
    assert.equal(paymentPages,0); assert.equal((await visible()).length,0);
    console.log("PASS hold switch off: no unsecured request");

    reset("stripe"); providerFailure=true;
    const failed=await submit();
    assert.equal(failed.body.code,"card_hold_uncertain",JSON.stringify(failed));
    assert.equal((await visible()).length,0); assert.equal(ownerEmails,0);
    console.log("PASS ambiguous provider response: no unsecured request");

    reset("stripe");
    const quote=await quoteFor(DAY,"15:00",SALOON_VEHICLE);
    const held=await pay(DAY,"15:00",SALOON_VEHICLE,quote);
    assert.equal(held.status,200,JSON.stringify(held)); assert.ok(held.body.cardHoldUrl && held.body.checkoutId);
    assert.equal((await visible()).length,0); assert.equal(ownerEmails,0);
    const same=await pay(DAY,"15:00",SALOON_VEHICLE,quote,held.body.amount);
    assert.equal(same.body.checkoutId,held.body.checkoutId,JSON.stringify(same)); assert.equal(paymentPages,1);
    assert.equal((await call("/owner/short-notice/approve",{reference:held.body.reference})).status,409);
    authorise(held.body.checkoutId); await Promise.all([webhook(held.body.checkoutId),webhook(held.body.checkoutId)]);
    assert.equal((await visible()).length,1); assert.equal(captures,0);
    const revision=await getShortNoticeByReference(store,held.body.reference);assert.ok(revision?.cardHoldRevision);
    const revisionStorageKey=`strict-short-notice-revision:${revision.reference}:${revision.cardHoldRevision}`;
    const snapshot=data.get(revisionStorageKey);assert.ok(snapshot);
    data.delete(revisionStorageKey);
    const unavailable=await call("/owner/short-notice/approve",{reference:held.body.reference});
    assert.equal(unavailable.status,503,JSON.stringify(unavailable));assert.equal(captures,0);
    data.set(revisionStorageKey,snapshot);
    assert.equal(ownerEmails,2,"two simultaneous authorisation webhooks emit one owner and one customer email");
    const approved=await call("/owner/short-notice/approve",{reference:held.body.reference});
    assert.equal(approved.body.cardHold,"captured",JSON.stringify(approved)); assert.equal(captures,1);
    assert.equal(approved.body.bookingConfirmed,true,JSON.stringify(approved));
    assert.equal((await call("/owner/short-notice/resend-payment-email",{reference:held.body.reference})).status,409);
    await call("/owner/short-notice/approve",{reference:held.body.reference});
    assert.equal(captures,1);
    console.log("PASS real payment handler: hidden until full authorisation, double click reuses exact page, approve captures once and confirms");

    for (const bad of ["partial","currency","reference"]) {
      reset("stripe");
      const mismatch=await submit(); assert.equal(mismatch.status,200,JSON.stringify(mismatch));
      authorise(mismatch.body.checkoutId,bad==="partial");
      const state=sessions.get(mismatch.body.checkoutId);
      if (bad==="currency") state.payment_intent.currency="usd";
      if (bad==="reference") state.payment_intent.metadata={...state.payment_intent.metadata,short_notice_reference:"fictional-other"};
      await webhook(mismatch.body.checkoutId);
      assert.equal((await visible()).length,0); assert.equal(releases,1); assert.equal(captures,0);
    }
    console.log("PASS partial, wrong currency and wrong reference authorisations cannot become an owner request");

    reset("stripe");
    const uncertain=await submit();assert.equal(uncertain.status,200);
    authorise(uncertain.body.checkoutId);await webhook(uncertain.body.checkoutId);
    captureUncertain=true;
    const uncertainApprove=await call("/owner/short-notice/approve",{reference:uncertain.body.reference});
    assert.equal(uncertainApprove.body.cardHold,"capture_failed",JSON.stringify(uncertainApprove));assert.equal(captures,1);
    assert.equal((await call("/owner/short-notice/decline",{reference:uncertain.body.reference})).status,409);
    assert.equal((await call("/owner/short-notice/resend-payment-email",{reference:uncertain.body.reference})).status,409);
    captureUncertain=false;
    // The exact per-reference alarm must reconcile even if the global open index
    // lost the reference to a concurrent unrelated update.
    assert.ok(data.has("short-notice:open"));
    data.delete("short-notice:open");
    assert.equal((await visible()).length,0,"simulate lost dashboard index before direct recovery alarm");
    await runShortNoticeRecoveryAlarm(env,uncertain.body.reference);
    assert.equal((await getShortNoticeByReference(store,uncertain.body.reference))?.status,"SHORT_NOTICE_PAID");assert.equal(captures,1);
    console.log("PASS captured-but-uncertain outcome is not declined or charged twice; exact capture reconciles");

    reset("stripe");
    const declined=await submit(); assert.equal(declined.status,200,JSON.stringify(declined));
    authorise(declined.body.checkoutId); await webhook(declined.body.checkoutId);
    assert.equal((await call("/owner/short-notice/decline",{reference:declined.body.reference})).status,200);
    assert.equal(releases,1); assert.equal(captures,0);
    assert.ok((await getShortNoticeByReference(store,declined.body.reference))?.cardHoldCleanupAt);
    console.log("PASS declined hold canceled and exact terminal cleanup recorded, never captured");

    reset("stripe"); failPendingWrite=true;
    const persist=await submit();
    assert.equal(persist.body.code,"card_hold_uncertain",JSON.stringify(persist));
    assert.equal(paymentPages,1);assert.equal(releases,1);assert.equal((await visible()).length,0);assert.equal(ownerEmails,0);
    console.log("PASS failed pending record closes exact unreturned session and hidden request");

    reset("stripe");
    const stale=await submit(); assert.equal(stale.status,200,JSON.stringify(stale));
    const staleRecord=await getShortNoticeByReference(store,stale.body.reference);assert.ok(staleRecord?.shortNoticeExpiresAt);
    now=Date.parse(staleRecord.shortNoticeExpiresAt)+1000;
    await runShortNoticeDeadline(env,stale.body.reference,new Date(now));
    assert.equal((await getShortNoticeByReference(store,stale.body.reference))?.status,"SHORT_NOTICE_EXPIRED");
    assert.equal(releases,1);assert.equal(captures,0);assert.equal(ownerEmails,0);
    let cleanupCalls=0;
    await processExpiredShortNoticeResponseWindows(env,new Date(now),async reference=>{
      assert.equal(reference,stale.body.reference);cleanupCalls++;
    });
    assert.equal(cleanupCalls,1,"cron recovers interrupted terminal cleanup even when provider already released");
    console.log("PASS abandoned card page expires quietly; cron finds missing terminal cleanup");

    reset("stripe");
    const code=await createPersonalQuote(store,{customerName:customer.name,agreedAmount:80,singleUse:true,expiresOn:"2099-01-01",
      pickupLabel:HOME.address,dropoffLabel:"4 Sample Avenue, Bangor BT20 3AA"});
    const personalSubmit=async(time:string, quoteCode=code.code)=>call("/payments",{personalQuoteCode:quoteCode,amount:80,
      booking:{estimatedPrice:"£80.00",customerName:customer.name,customerEmail:customer.email,mobileNumber:customer.mobile,
        pickupLabel:HOME.address,dropoffLabel:"4 Sample Avenue, Bangor BT20 3AA",tripLabel:"Private transfer",
        tripDate:DAY,tripTime:time,returnJourney:false,passengers:1,suitcases:1,vehicle:SALOON_VEHICLE,isAirportTrip:false,
        isFromAirport:false,termsAcceptedAt:new Date().toISOString()},description:"Fictional personal quote",redirectUrl:`${ORIGIN}/booking-confirmed/`});
    const personal=await personalSubmit("15:00");
    assert.equal(personal.status,200,JSON.stringify(personal));assert.ok(personal.body.cardHoldUrl,JSON.stringify(personal));
    const changed=await personalSubmit("15:30");
    assert.equal(changed.status,409,JSON.stringify(changed));assert.equal(paymentPages,1);
    authorise(personal.body.checkoutId);await webhook(personal.body.checkoutId);
    const personalApproved=await call("/owner/short-notice/approve",{reference:personal.body.reference});
    assert.equal(personalApproved.body.bookingConfirmed,true,JSON.stringify(personalApproved));
    assert.equal(captures,1);assert.ok((await getPersonalQuoteByCode(store,code.code))?.usedAt);
    console.log("PASS single-use personal quotation: changed journey is refused while hold open, confirmation consumes code once");

    reset("stripe");
    const oldCode=await createPersonalQuote(store,{customerName:customer.name,agreedAmount:80,singleUse:true,expiresOn:"2099-01-01",
      pickupLabel:HOME.address,dropoffLabel:"4 Sample Avenue, Bangor BT20 3AA"});
    const oldId="cs_test_fictionallegacy";
    const oldReference="fictional-legacy-page";
    sessions.set(oldId,{id:oldId,status:"open",object:"checkout.session",client_reference_id:oldReference,currency:"gbp",amount_total:8000,
      payment_intent:{id:"pi_test_fictionallegacy",status:"requires_payment_method",amount:8000,currency:"gbp",capture_method:"automatic",metadata:{}}});
    await savePendingCheckout(store,{checkoutId:oldId,checkoutReference:oldReference,amount:80,personalQuoteCode:oldCode.code,
      createdAt:new Date(now-40*60_000).toISOString(),booking:{customerEmail:customer.email} as never});
    const legacyConflict=await personalSubmit("15:00",oldCode.code);
    assert.equal(legacyConflict.status,409,JSON.stringify(legacyConflict));assert.equal(paymentPages,0);
    sessions.get(oldId).status="expired";sessions.get(oldId).payment_intent.status="canceled";
    sessions.get(oldId).payment_intent.amount_received=0;sessions.get(oldId).payment_intent.amount_capturable=0;
    const afterLegacy=await personalSubmit("15:00",oldCode.code);
    assert.equal(afterLegacy.status,200,JSON.stringify(afterLegacy));assert.ok(afterLegacy.body.cardHoldUrl);assert.equal(paymentPages,1);
    console.log("PASS older pending personal payment without active KV reservation blocks a second page until provider confirms expired unpaid");

    reset("stripe");
    const raced=await submit();assert.equal(raced.status,200);
    authorise(raced.body.checkoutId);
    const delayed= pauseNextProviderRead();
    const staleWebhook=webhook(raced.body.checkoutId);
    await delayed.ready;
    const deadlineRecord=await getShortNoticeByReference(store,raced.body.reference);assert.ok(deadlineRecord?.shortNoticeExpiresAt);
    now=Date.parse(deadlineRecord.shortNoticeExpiresAt)+1000;
    await runShortNoticeDeadline(env,raced.body.reference,new Date(now));
    delayed.resume();await staleWebhook;
    assert.equal((await getShortNoticeByReference(store,raced.body.reference))?.status,"SHORT_NOTICE_EXPIRED");
    assert.equal(releases,1);assert.equal(captures,0);assert.equal(ownerEmails,0);assert.equal((await visible()).length,0);
    console.log("PASS delayed authorisation webhook cannot resurrect expired request");

    reset("stripe");
    const racing=await personalSubmit("15:00",(await createPersonalQuote(store,{customerName:customer.name,agreedAmount:80,singleUse:true,expiresOn:"2099-01-01",
      pickupLabel:HOME.address,dropoffLabel:"4 Sample Avenue, Bangor BT20 3AA"})).code);
    assert.equal(racing.status,200);authorise(racing.body.checkoutId);await webhook(racing.body.checkoutId);
    const delayedApprove=pauseNextProviderRead();
    const pendingApprove=call("/owner/short-notice/approve",{reference:racing.body.reference});
    await delayedApprove.ready;
    const winningOffer=await call("/owner/short-notice/offer-alternative",{reference:racing.body.reference,offeredDate:DAY,offeredTime:"16:00"});
    assert.equal(winningOffer.status,200,JSON.stringify(winningOffer));
    delayedApprove.resume();const losingApprove=await pendingApprove;
    assert.equal(losingApprove.status,409,JSON.stringify(losingApprove));assert.equal(captures,0);assert.equal(releases,1);
    assert.equal((await getShortNoticeByReference(store,racing.body.reference))?.status,"SHORT_NOTICE_ALTERNATIVE_OFFERED");
    const [withdraw,acceptRace]=await Promise.all([
      call("/owner/short-notice/withdraw-alternative",{reference:racing.body.reference}),
      call("/short-notice/accept-alternative",{token:winningOffer.body.record.acceptToken}),
    ]);
    assert.equal([withdraw.status,acceptRace.status].filter(status=>status===200).length,1,JSON.stringify({withdraw,acceptRace}));
    const current=await getShortNoticeByReference(store,racing.body.reference);
    assert.equal(current?.status,withdraw.status===200?"SHORT_NOTICE_AWAITING_APPROVAL":"SHORT_NOTICE_APPROVED");
    assert.equal(captures,0);
    console.log("PASS offer beats slow approval without capture; withdrawal/accept race has exactly one winner");

    reset("stripe");
    const altCode=await createPersonalQuote(store,{customerName:customer.name,agreedAmount:80,singleUse:true,expiresOn:"2099-01-01",
      pickupLabel:HOME.address,dropoffLabel:"4 Sample Avenue, Bangor BT20 3AA"});
    const firstAlt=await personalSubmit("15:00",altCode.code);assert.equal(firstAlt.status,200,JSON.stringify(firstAlt));
    authorise(firstAlt.body.checkoutId);await webhook(firstAlt.body.checkoutId);
    const offer=await call("/owner/short-notice/offer-alternative",{reference:firstAlt.body.reference,offeredDate:DAY,offeredTime:"16:00"});
    assert.equal(offer.status,200,JSON.stringify(offer));assert.equal(releases,1);
    const originalCodeWhileOffered=await personalSubmit("15:30",altCode.code);
    assert.equal(originalCodeWhileOffered.status,409,JSON.stringify(originalCodeWhileOffered));assert.equal(paymentPages,1);
    const accept=await call("/short-notice/accept-alternative",{token:offer.body.record.acceptToken});
    assert.equal(accept.status,200,JSON.stringify(accept));
    const alternateToken=accept.body.record.paymentToken;
    const [firstToken,lateOriginal]=await Promise.all([
      call("/payments",{shortNoticeToken:alternateToken,description:"Fictional alternative",redirectUrl:`${ORIGIN}/booking-confirmed/`}),
      personalSubmit("15:30",altCode.code),
    ]);
    assert.equal(firstToken.status,200,JSON.stringify(firstToken));
    assert.equal(lateOriginal.status,409,JSON.stringify(lateOriginal));assert.equal(paymentPages,2,"only one new payment page for exact accepted alternative");
    assert.equal(captures,0,"original never captured");
    console.log("PASS exact accepted alternative and original single-use code share coordinator; only alternate token opens a new page");

    reset("stripe");
    const cleanupCode=await createPersonalQuote(store,{customerName:customer.name,agreedAmount:80,singleUse:true,expiresOn:"2099-01-01",
      pickupLabel:HOME.address,dropoffLabel:"4 Sample Avenue, Bangor BT20 3AA"});
    const cleanup=await personalSubmit("15:00",cleanupCode.code);assert.equal(cleanup.status,200);
    authorise(cleanup.body.checkoutId);await webhook(cleanup.body.checkoutId);
    releaseFailure=true;
    const unreleased=await call("/owner/short-notice/offer-alternative",{reference:cleanup.body.reference,offeredDate:DAY,offeredTime:"16:00"});
    assert.equal(unreleased.status,200,JSON.stringify(unreleased));assert.equal(releases,0);
    assert.equal((await call("/short-notice/accept-alternative",{token:unreleased.body.record.acceptToken})).status,409);
    releaseFailure=false;
    const offeredRecord=await getShortNoticeByReference(store,cleanup.body.reference);assert.ok(offeredRecord);
    // A fictional preserved promotion: cleanup must not call any promo DB write.
    await saveShortNoticeBooking(store,{...offeredRecord,booking:{...offeredRecord.booking,promoCode:"FICTIONALPROMO"}});
    let promoCalls=0;
    const releaseOps:any[]=[];
    const ledger={idFromName:(name:string)=>name,get:()=>({async fetch(input:string,init:RequestInit){
      releaseOps.push(JSON.parse(String(init.body)));return Response.json({ok:true});
    }})};
    const cleanupEnv={...env,BOOKING_RESERVATIONS:ledger,BOOKING_RESERVATIONS_MODE:"enforce",
      DRIVER_DB:{prepare(){promoCalls++;throw new Error("unexpected fictional promo write");}}};
    const retry=()=>processExpiredShortNoticeResponseWindows(env,new Date(now),async reference=>{await releaseShortNoticeHoldForReference(cleanupEnv as never,reference,"terminal_cleanup");});
    await retry();await retry();
    assert.equal(releases,1);assert.equal(promoCalls,0);
    assert.equal(releaseOps.length,2,"verified alternate cleanup is stamped, repeated callback does not release again");
    assert.ok(releaseOps.every(op=>op.op==="release"&&op.onlyIfUnpaid&&op.idempotencyKey.startsWith(`chk:${cleanup.body.reference}-HOLD:`)));
    assert.equal((await getShortNoticeByReference(store,cleanup.body.reference))?.status,"SHORT_NOTICE_ALTERNATIVE_OFFERED");
    console.log("PASS actual alternate release retry cancels exact original once, frees exact unpaid slots only, preserves promotional entitlement");

    reset("stripe");now=RealDate.parse("2027-01-10T12:00:00Z");
    const ordinaryCode=await createPersonalQuote(store,{customerName:customer.name,agreedAmount:80,singleUse:true,expiresOn:"2099-01-01",
      pickupLabel:HOME.address,dropoffLabel:"4 Sample Avenue, Bangor BT20 3AA"});
    const ordinaryPersonal=await personalSubmit("15:00",ordinaryCode.code);assert.equal(ordinaryPersonal.status,200,JSON.stringify(ordinaryPersonal));
    assert.ok(ordinaryPersonal.body.checkoutId&&!ordinaryPersonal.body.shortNotice);
    const ordinaryOpen=await personalSubmit("15:30",ordinaryCode.code);assert.equal(ordinaryOpen.status,409);
    sessions.get(ordinaryPersonal.body.checkoutId).status="expired";sessions.get(ordinaryPersonal.body.checkoutId).payment_intent.status="canceled";
    now+=40*60_000;
    const ordinaryRebook=await personalSubmit("15:30",ordinaryCode.code);assert.equal(ordinaryRebook.status,200,JSON.stringify(ordinaryRebook));
    assert.ok(ordinaryRebook.body.checkoutId!==ordinaryPersonal.body.checkoutId);assert.equal(paymentPages,2);
    console.log("PASS ordinary advance personal quote reopens after exact old provider page expires, not while payable");

    // Independent review: incomplete provider terminal data is not unpaid proof.
    assert.equal(checkoutHoldConfirmedUnpaid({sessionStatus:"complete",paymentIntentStatus:"canceled"}),false);
    assert.equal(checkoutHoldConfirmedUnpaid({sessionStatus:"complete",paymentIntentStatus:"canceled",receivedPence:1,capturablePence:0}),false);
    assert.equal(checkoutHoldConfirmedUnpaid({sessionStatus:"complete",paymentIntentStatus:"canceled",receivedPence:0,capturablePence:0}),true);
    assert.equal(checkoutHoldConfirmedUnpaid({sessionStatus:"expired",sessionPaymentStatus:"unpaid"}),false);
    assert.equal(checkoutHoldConfirmedUnpaid({sessionStatus:"expired",sessionPaymentStatus:"unpaid",intentAbsent:true}),true);
    assert.equal(checkoutHoldConfirmedUnpaid({sessionStatus:"expired",sessionPaymentStatus:"unpaid",paymentIntentStatus:"requires_payment_method",receivedPence:0}),false);
    assert.equal(checkoutHoldConfirmedUnpaid({sessionStatus:"expired",sessionPaymentStatus:"unpaid",paymentIntentStatus:"requires_payment_method",receivedPence:0,capturablePence:0}),true);
    console.log("PASS missing, unexpanded or partially received provider terminal fields never prove unpaid closure");

    reset("stripe");
    const outageLedger=testLedger();
    Object.assign(env as object,{BOOKING_RESERVATIONS:outageLedger,BOOKING_RESERVATIONS_MODE:"enforce"});
    failCoordinatorAfterPost=true;
    const uncertainSetup=await submit();
    assert.equal(uncertainSetup.body.code,"card_hold_uncertain",JSON.stringify(uncertainSetup));
    assert.equal(paymentPages,1);assert.equal(ownerEmails,0);assert.equal(releases,1,"known unreturned session closed at provider");
    const [protectedSlot]=(await reservationLedger(outageLedger).list(0,9e15)).reservations.filter(r=>r.live);
    assert.equal(protectedSlot.stage,"requested","unreadable canonical record must retain original slot");
    coordinatorUnreadable=false;
    const exactSession=[...sessions.values()][0], setupReference=exactSession.metadata.short_notice_reference;
    const interrupted=await getShortNoticeByReference(store,setupReference);assert.ok(interrupted?.cardHoldSetupUncertain&&!interrupted.cardHold);
    const pointerKey=`sn-card-hold:${setupReference}`;
    assert.ok(data.has(pointerKey));
    await sweepShortNoticeCardHolds(store);
    assert.ok(data.has(pointerKey),"sweep cannot erase the exact known-provider recovery pointer");
    now=Date.parse(interrupted.shortNoticeExpiresAt!)+1000;
    await runShortNoticeRecoveryAlarm(env,setupReference);
    const recoveredSetup=await getShortNoticeByReference(store,setupReference);
    assert.equal(recoveredSetup?.status,"SHORT_NOTICE_EXPIRED");assert.equal(recoveredSetup.cardHoldSetupUncertain,false);
    assert.ok(recoveredSetup.cardHoldCleanupAt);
    assert.equal((await reservationLedger(outageLedger).list(0,9e15)).reservations.find(r=>r.id===protectedSlot.id)?.stage,"released");
    assert.equal(releases,1);assert.equal(paymentPages,1);
    console.log("PASS provider success then coordinator outage retains real requested slot and pointer until exact unpaid recovery; no second page");

    reset("stripe");
    const unknownLedger=testLedger();Object.assign(env as object,{BOOKING_RESERVATIONS:unknownLedger,BOOKING_RESERVATIONS_MODE:"enforce"});
    providerFailure=true;
    const unknownSetup=await submit();assert.equal(unknownSetup.body.code,"card_hold_uncertain");
    assert.equal(paymentPages,0);
    const [unknownSlot]=(await reservationLedger(unknownLedger).list(0,9e15)).reservations.filter(r=>r.live);
    assert.equal(unknownSlot.stage,"requested");assert.ok(unknownSlot.expiresAtMs!>now+31*60_000);
    const unknownReference=[...data.keys()].find(key=>key.startsWith("short-notice:ref:"))!.slice("short-notice:ref:".length);
    const unknownRecord=await getShortNoticeByReference(store,unknownReference);
    assert.equal(unknownRecord?.status,"SHORT_NOTICE_EXPIRED");assert.equal(unknownRecord.cardHoldSetupUncertain,true);
    assert.ok(!unknownRecord.cardHoldCleanupAt);
    now+=36*60_000;await runShortNoticeRecoveryAlarm(env,unknownReference);
    assert.equal((await reservationLedger(unknownLedger).list(0,9e15)).reservations.find(r=>r.id===unknownSlot.id)?.stage,"requested");
    assert.ok(!(await getShortNoticeByReference(store,unknownReference))?.cardHoldCleanupAt);
    console.log("PASS unknown provider POST with no ID retains protected slot beyond strict page lifetime; no false cleanup stamp");

    reset("stripe");
    const protectedCleanup=await submit();authorise(protectedCleanup.body.checkoutId);await webhook(protectedCleanup.body.checkoutId);
    const activeCleanup=await getShortNoticeByReference(store,protectedCleanup.body.reference);assert.ok(activeCleanup);
    await saveShortNoticeBooking(store,{...activeCleanup,status:"SHORT_NOTICE_EXPIRED",expiryReason:"response_window",
      booking:{...activeCleanup.booking,promoCode:"FICTIONALPROMO"}});
    let releaseMode="processing",promoWrites=0;
    const protectedNamespace={idFromName:(name:string)=>name,get:()=>({fetch:async()=>Response.json({ok:false,message: releaseMode==="absent"?"Reservation not found.":`Not released: ${releaseMode}.`})})};
    const guardedEnv={...env,BOOKING_RESERVATIONS:protectedNamespace,BOOKING_RESERVATIONS_MODE:"enforce",
      DRIVER_DB:{prepare(){promoWrites++;return {bind(){return {run:async()=>({meta:{changes:1}})};}};}}};
    assert.equal(await releaseShortNoticeHoldForReference(guardedEnv as never,protectedCleanup.body.reference,"terminal_cleanup"),false);
    assert.equal(promoWrites,0);assert.ok(!(await getShortNoticeByReference(store,protectedCleanup.body.reference))?.cardHoldCleanupAt);
    releaseMode="confirmed";
    assert.equal(await releaseShortNoticeHoldForReference(guardedEnv as never,protectedCleanup.body.reference,"terminal_cleanup"),false);
    assert.equal(promoWrites,0);assert.ok(!(await getShortNoticeByReference(store,protectedCleanup.body.reference))?.cardHoldCleanupAt);
    releaseMode="absent";
    assert.equal(await releaseShortNoticeHoldForReference(guardedEnv as never,protectedCleanup.body.reference,"terminal_cleanup"),true);
    assert.equal(promoWrites,1);assert.ok((await getShortNoticeByReference(store,protectedCleanup.body.reference))?.cardHoldCleanupAt);
    assert.equal(await releaseShortNoticeHoldForReference(guardedEnv as never,protectedCleanup.body.reference,"terminal_cleanup"),true);
    assert.equal(promoWrites,1);
    console.log("PASS protected processing/confirmed ledger refuses cleanup stamp and promo release; definitively absent legs idempotently permit both");

    reset("stripe");
    // Even an activation-issued code cannot skip history after a compatible
    // rollback; the owner request body cannot establish trustworthy proof.
    currentWorker=activation;
    const quoteBody={customerName:customer.name,agreedAmount:80,singleUse:true,expiresOn:"2099-01-01",
      pickupLabel:HOME.address,dropoffLabel:"4 Sample Avenue, Bangor BT20 3AA",strictPaymentCoordinationEstablished:true};
    const issued=await call("/owner/personal-quotes",quoteBody);
    assert.equal(issued.status,200,JSON.stringify(issued));
    const fresh=await getPersonalQuoteByCode(store,issued.body.quote.code);assert.ok(fresh);
    assert.ok(!("strictPaymentCoordinationEstablished" in fresh));
    for(let i=0;i<501;i++) await savePendingCheckout(store,{checkoutId:`cs_test_unrelated${i}`,checkoutReference:`fictional-unrelated-${i}`,
      amount:80,createdAt:new Date(now-60*60_000).toISOString(),booking:{customerEmail:customer.email} as never});
    const unresolved=await personalSubmit("15:00",fresh.code);
    assert.equal(unresolved.status,409,JSON.stringify(unresolved));assert.equal(paymentPages,0);
    console.log("PASS incomplete >500 retained history refuses strict single-use even for freshly issued code; supplied proof ignored");

    // Admission is narrowly time-based for the normal owner resource;
    // explicitly request-only blocked times and specialist minibus stay legacy.
    reset("sumup");
    data.set("booking:settings",JSON.stringify({unavailablePeriods:[{id:"fictional-request-only",startLocal:`${DAY}T14:00`,endLocal:`${DAY}T16:00`,mode:"request_only"}],minimumBookingNoticeHours:12,minimumShortNoticeLeadHours:1}));
    const explicit=await submit();assert.equal(explicit.status,200,JSON.stringify(explicit));assert.equal(explicit.body.shortNotice,true);
    assert.ok(!(await getShortNoticeByReference(store,explicit.body.reference))?.cardHoldRequired);
    reset("sumup");
    now=RealDate.parse("2027-01-11T13:00:00Z");const specialistPricing=defaultOwnerPricingSettings();specialistPricing.version=2;specialistPricing.minibus.publicEnabled=true;
    data.set("owner:pricing-settings",JSON.stringify(specialistPricing));
    const specialist=await pay(DAY,"15:00",MINIBUS_VEHICLE,await quoteFor(DAY,"15:00",MINIBUS_VEHICLE));
    assert.equal(specialist.status,200,JSON.stringify(specialist));assert.equal(specialist.body.shortNotice,true);
    assert.ok(!(await getShortNoticeByReference(store,specialist.body.reference))?.cardHoldRequired);
    console.log("PASS activation does not apply strict admission to explicit request-only or minibus specialist");

    // Two-build compatibility rehearsal. No reset during a version switch:
    // the exact same KV, provider sessions and durable coordinator objects survive.
    reset("sumup");currentWorker=compatibility;
    const legacyUnheld=await submit();
    assert.equal(legacyUnheld.status,200,JSON.stringify(legacyUnheld));assert.equal(legacyUnheld.body.shortNotice,true);
    assert.equal(paymentPages,0);assert.ok(!legacyUnheld.body.cardHoldUrl);
    const legacyRecord=await getShortNoticeByReference(store,legacyUnheld.body.reference);
    assert.ok(legacyRecord&&!legacyRecord.cardHoldRequired&&!legacyRecord.cardHoldRevision);
    assert.equal((await visible()).length,1);assert.ok(![...data.keys()].some(key=>key.startsWith("strict-short-notice-revision:")));
    currentWorker=activation;
    const oldApprove=await call("/owner/short-notice/approve",{reference:legacyUnheld.body.reference});
    assert.equal(oldApprove.status,200,JSON.stringify(oldApprove));assert.equal(captures,0);
    assert.equal((await getShortNoticeByReference(store,legacyUnheld.body.reference))?.status,"SHORT_NOTICE_APPROVED");
    console.log("PASS compatibility admits only legacy request; activation preserves existing unheld approved payment link");

    reset("stripe");currentWorker=compatibility;
    const legacyOptional=await submit();
    assert.equal(legacyOptional.status,200,JSON.stringify(legacyOptional));assert.ok(legacyOptional.body.cardHoldUrl);
    const optionalRecord=await getShortNoticeByReference(store,legacyOptional.body.reference);
    assert.ok(optionalRecord?.cardHold&&!optionalRecord.cardHoldRequired&&!optionalRecord.cardHoldRevision);
    authorise(optionalRecord.cardHold.checkoutId);await webhook(optionalRecord.cardHold.checkoutId);
    currentWorker=activation;
    const optionalApproval=await call("/owner/short-notice/approve",{reference:legacyOptional.body.reference});
    assert.equal(optionalApproval.body.bookingConfirmed,true,JSON.stringify(optionalApproval));assert.equal(captures,1);
    assert.ok(![...data.keys()].some(key=>key.startsWith("strict-short-notice-revision:")));
    console.log("PASS legacy optional Stripe hold remains ordinary legacy data and settles after activation");

    const ordinaryAcrossBuild = async (variant:typeof activation, withoutCoordinators=false) => {
      reset("stripe");currentWorker=variant;
      if (withoutCoordinators) {
        delete (env as any).QUOTE_LEAD_COORDINATOR;
        delete (env as any).SHORT_NOTICE_DECISION_COORDINATOR;
        configureShortNoticeDecisionCoordinator(undefined);
      }
      const date="2027-01-19", time="15:00";
      const normal=await pay(date,time,SALOON_VEHICLE,await quoteFor(date,time,SALOON_VEHICLE));
      assert.equal(normal.status,200,JSON.stringify(normal));assert.ok(normal.body.checkoutId&&!normal.body.shortNotice);
      const session=sessions.get(normal.body.checkoutId);assert.ok(session);
      session.status="complete";session.payment_status="paid";session.payment_intent.status="succeeded";
      session.payment_intent.amount_received=session.amount_total;
      const paid=await webhook(normal.body.checkoutId);assert.equal(paid.status,200,JSON.stringify(paid));
      const final=await getPendingCheckout(store,normal.body.checkoutId);
      assert.ok(final?.finalizedAt,JSON.stringify(final));assert.ok(await getPaidBookingRecordByCheckoutId(store,normal.body.checkoutId));
      assert.equal(captures,0);assert.equal(paymentPages,1);
      assert.ok(![...data.keys()].some(key=>key.startsWith("strict-short-notice-revision:")));
      return {amount:session.amount_total,method:session.payment_intent.capture_method};
    };
    const normalBaseline=await ordinaryAcrossBuild(compatibility);
    assert.deepEqual(normalBaseline,await ordinaryAcrossBuild(activation));
    assert.deepEqual(normalBaseline,await ordinaryAcrossBuild(compatibility,true));
    assert.deepEqual(normalBaseline,await ordinaryAcrossBuild(activation,true));
    console.log("PASS both actual builds create and confirm identical normal advance payment, even without either coordinator; no strict state");
    const personalAcrossBuild=async(variant:typeof activation)=>{
      reset("stripe");currentWorker=variant;now=RealDate.parse("2027-01-03T12:00:00Z");
      const code=await createPersonalQuote(store,{customerName:customer.name,agreedAmount:80,singleUse:true,expiresOn:"2099-01-01",
        pickupLabel:HOME.address,dropoffLabel:"4 Sample Avenue, Bangor BT20 3AA"});
      const page=await personalSubmit("15:00",code.code);assert.equal(page.status,200,JSON.stringify(page));
      assert.ok(page.body.checkoutId&&!page.body.shortNotice);
      const session=sessions.get(page.body.checkoutId);session.status="complete";session.payment_status="paid";
      session.payment_intent.status="succeeded";session.payment_intent.amount_received=session.amount_total;
      assert.equal((await webhook(page.body.checkoutId)).status,200);
      assert.ok((await getPendingCheckout(store,page.body.checkoutId))?.finalizedAt);
      assert.ok((await getPersonalQuoteByCode(store,code.code))?.usedAt);
      assert.ok(![...data.keys()].some(key=>key.startsWith("strict-short-notice-revision:")));
      assert.equal(paymentPages,1);assert.equal(captures,0);
      return {amount:session.amount_total,method:session.payment_intent.capture_method};
    };
    assert.deepEqual(await personalAcrossBuild(compatibility),await personalAcrossBuild(activation));
    console.log("PASS both actual builds confirm identical ordinary advance personal quote and consume code; no strict state");

    // Pre-compatibility ordinary single-use page already bound to its old
    // reservation: the off build must return that exact page, not duplicate it.
    reset("stripe");currentWorker=compatibility;now=RealDate.parse("2027-01-03T12:00:00Z");
    const previousCode=await createPersonalQuote(store,{customerName:customer.name,agreedAmount:80,singleUse:true,expiresOn:"2099-01-01",
      pickupLabel:HOME.address,dropoffLabel:"4 Sample Avenue, Bangor BT20 3AA"});
    const previousId="cs_test_fictionalprevious", previousRef="fictional-previous-checkout";
    const reserved=await tryAcquirePersonalQuoteReservation(store,previousCode.code,{checkoutReference:previousRef});
    assert.ok(reserved.ok);
    await bindPersonalQuoteReservationCheckout(store,previousCode.code,reserved.reservation.attemptId,previousId,{checkoutReference:previousRef,paymentUrl:`${ORIGIN}/pay/fictional-previous/`});
    sessions.set(previousId,{id:previousId,status:"open",object:"checkout.session",client_reference_id:previousRef,currency:"gbp",amount_total:8000,payment_status:"unpaid",
      payment_intent:{id:"pi_test_fictionalprevious",status:"requires_payment_method",amount:8000,currency:"gbp",capture_method:"automatic",amount_capturable:0,amount_received:0,metadata:{}}});
    const resumed=await personalSubmit("15:00",previousCode.code);
    assert.equal(resumed.status,200,JSON.stringify(resumed));assert.equal(resumed.body.checkoutId,previousId);
    assert.equal(paymentPages,0);
    console.log("PASS compatibility resumes exact previously bound legacy ordinary personal payment without creating a duplicate");

    reset("stripe");
    const rollbackRequest=await submit();assert.equal(rollbackRequest.status,200);
    currentWorker=compatibility;assert.equal((await visible()).length,0);
    authorise(rollbackRequest.body.checkoutId);await webhook(rollbackRequest.body.checkoutId);
    assert.equal((await visible()).length,1);
    const rollbackApproval=await call("/owner/short-notice/approve",{reference:rollbackRequest.body.reference});
    assert.equal(rollbackApproval.body.bookingConfirmed,true,JSON.stringify(rollbackApproval));assert.equal(captures,1);
    assert.equal((await getShortNoticeByReference(store,rollbackRequest.body.reference))?.status,"SHORT_NOTICE_PAID");
    const rollbackNew=await pay(DAY,"18:00",SALOON_VEHICLE,await quoteFor(DAY,"18:00",SALOON_VEHICLE));
    assert.equal(rollbackNew.status,200,JSON.stringify(rollbackNew));assert.equal(rollbackNew.body.shortNotice,true);
    assert.ok(!(await getShortNoticeByReference(store,rollbackNew.body.reference))?.cardHoldRequired);
    console.log("PASS rollback compatibility authorises and captures already-admitted strict request once, but admits new requests as legacy");

    reset("stripe");
    const rollbackDecline=await submit();authorise(rollbackDecline.body.checkoutId);await webhook(rollbackDecline.body.checkoutId);
    currentWorker=compatibility;
    assert.equal((await call("/owner/short-notice/decline",{reference:rollbackDecline.body.reference})).status,200);
    assert.equal(captures,0);assert.equal(releases,1);
    assert.ok((await getShortNoticeByReference(store,rollbackDecline.body.reference))?.cardHoldCleanupAt);
    console.log("PASS compatibility rolls back with authorised strict card and declines/releases exact unpaid hold");

    reset("stripe");
    const rollbackExpiry=await submit();
    const beforeExpiry=await getShortNoticeByReference(store,rollbackExpiry.body.reference);assert.ok(beforeExpiry?.shortNoticeExpiresAt);
    currentWorker=compatibility;await visible();
    now=Date.parse(beforeExpiry.shortNoticeExpiresAt)+1000;
    await runShortNoticeRecoveryAlarm(env,rollbackExpiry.body.reference);
    assert.equal((await getShortNoticeByReference(store,rollbackExpiry.body.reference))?.status,"SHORT_NOTICE_EXPIRED");
    assert.equal(releases,1);assert.equal(captures,0);assert.equal(ownerEmails,0);
    console.log("PASS compatibility expires abandoned strict hold via same per-reference recovery alarm");

    reset("stripe");
    const rollbackUncertain=await submit();authorise(rollbackUncertain.body.checkoutId);await webhook(rollbackUncertain.body.checkoutId);
    captureUncertain=true;
    assert.equal((await call("/owner/short-notice/approve",{reference:rollbackUncertain.body.reference})).body.cardHold,"capture_failed");
    assert.equal(captures,1);captureUncertain=false;
    currentWorker=compatibility;await visible();
    data.delete("short-notice:open");await runShortNoticeRecoveryAlarm(env,rollbackUncertain.body.reference);
    assert.equal((await getShortNoticeByReference(store,rollbackUncertain.body.reference))?.status,"SHORT_NOTICE_PAID");
    assert.equal(captures,1);
    console.log("PASS compatibility recovers captured-but-pending-confirmation strict record without charging again");

    const newCode=()=>createPersonalQuote(store,{customerName:customer.name,agreedAmount:80,singleUse:true,expiresOn:"2099-01-01",
      pickupLabel:HOME.address,dropoffLabel:"4 Sample Avenue, Bangor BT20 3AA"});
    const alternativeRollback=async(openBeforeRollback:boolean)=>{
      reset("stripe");
      const quoteCode=await newCode();
      const original=await personalSubmit("15:00",quoteCode.code);
      assert.equal(original.status,200);authorise(original.body.checkoutId);await webhook(original.body.checkoutId);
      const offered=await call("/owner/short-notice/offer-alternative",{reference:original.body.reference,offeredDate:DAY,offeredTime:"16:00"});
      assert.equal(offered.status,200,JSON.stringify(offered));assert.equal(releases,1);
      if (!openBeforeRollback) currentWorker=compatibility;
      const accepted=await call("/short-notice/accept-alternative",{token:offered.body.record.acceptToken});
      assert.equal(accepted.status,200,JSON.stringify(accepted));
      const page=await call("/payments",{shortNoticeToken:accepted.body.record.paymentToken,description:"Fictional alternate",redirectUrl:`${ORIGIN}/booking-confirmed/`});
      assert.equal(page.status,200,JSON.stringify(page));assert.ok(page.body.checkoutId);assert.equal(paymentPages,2);
      currentWorker=compatibility;
      assert.equal((await personalSubmit("15:30",quoteCode.code)).status,409,"original code still fenced during rollback");
      assert.equal((await call("/owner/short-notice/decline",{reference:original.body.reference})).status,409,"cannot decline possibly paying alternative");
      const session=sessions.get(page.body.checkoutId);
      session.status="complete";session.payment_status="paid";session.payment_intent.status="succeeded";session.payment_intent.amount_received=session.amount_total;
      const completion=await webhook(page.body.checkoutId);assert.equal(completion.status,200,JSON.stringify(completion));
      const final=await getPendingCheckout(store,page.body.checkoutId);assert.ok(final?.finalizedAt,JSON.stringify(final));
      assert.equal((await getShortNoticeByReference(store,original.body.reference))?.status,"SHORT_NOTICE_PAID");
      assert.equal(paymentPages,2);assert.equal(releases,1);assert.equal(captures,0);
      assert.ok((await getPersonalQuoteByCode(store,quoteCode.code))?.usedAt);
      currentWorker=activation;
      await webhook(page.body.checkoutId);
      assert.equal((await getShortNoticeByReference(store,original.body.reference))?.status,"SHORT_NOTICE_PAID");
      assert.equal(paymentPages,2);assert.equal(captures,0);
    };
    await alternativeRollback(false);
    await alternativeRollback(true);
    console.log("PASS compatibility handles pending offered alternative and existing accepted payment page, finalises once, reactivation webhook harmless");

    reset("stripe");currentWorker=activation;
    const staleCode=await newCode();currentWorker=compatibility;
    const staleLegacy=await personalSubmit("15:00",staleCode.code);
    assert.equal(staleLegacy.status,200,JSON.stringify(staleLegacy));assert.ok(staleLegacy.body.cardHoldUrl);
    const staleLegacyRecord=await getShortNoticeByReference(store,staleLegacy.body.reference);assert.ok(staleLegacyRecord?.shortNoticeExpiresAt);
    assert.ok(!staleLegacyRecord.cardHoldRequired);
    assert.ok(staleLegacy.body.checkoutId,"compatibility retains exact personal hold operation");
    // Simulate propagation delay: both lookup sources are missing, but the
    // strongly consistent per-code completed operation still exists.
    const hiddenKeys=[...data.entries()].filter(([key])=>key===`pending-checkout:${staleLegacy.body.checkoutId}` || key.includes("short-notice:open"));
    assert.ok(hiddenKeys.some(([k])=>k.startsWith("pending-checkout:")));
    for(const [k] of hiddenKeys)data.delete(k);
    currentWorker=activation;
    const staleRefused=await personalSubmit("15:30",staleCode.code);
    assert.equal(staleRefused.status,409,JSON.stringify(staleRefused));assert.equal(paymentPages,1);
    for(const [k,v] of hiddenKeys)data.set(k,v);
    now=Date.parse(staleLegacyRecord.shortNoticeExpiresAt)+1000;await visible();
    const reopened=await personalSubmit("15:30",staleCode.code);
    assert.equal(reopened.status,200,JSON.stringify(reopened));assert.equal(paymentPages,2);
    assert.ok((await getShortNoticeByReference(store,reopened.body.reference))?.cardHoldRequired);
    console.log("PASS activation refuses second personal page while legacy request exists, reopens strict only after expiry and provider closure");

    reset("sumup");
    const advance=await pay("2027-01-12","15:00",SALOON_VEHICLE,await quoteFor("2027-01-12","15:00",SALOON_VEHICLE));
    assert.equal(advance.status,200,JSON.stringify(advance));assert.ok(advance.body.checkoutId&&!advance.body.shortNotice);
    console.log("PASS ordinary advance checkout unchanged");
  } finally { globalThis.Date=RealDate; globalThis.fetch=realFetch; }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
