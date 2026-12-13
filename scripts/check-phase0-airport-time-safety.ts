/**
 * Phase 0 safety fix: airport time safety (owner instruction, 12 Dec 2026).
 *
 * On an airport collection the time a customer gives is their flight arrival time. Until the
 * flight arrival time and the agreed collection time are stored separately, the system never
 * suggests another time for an airport collection, on any channel, because choosing it would
 * overwrite the flight arrival time. Every other journey keeps the suggestions it had.
 *
 * Covered: the shared rule, Smart Availability "nearby times" (website, quote links and
 * personal quotes all use this gate), the Empty Run "cheaper time" offer, the WhatsApp time
 * buttons, and the phone line (which offers no other times at all).
 *
 * Run: npx tsx scripts/check-phase0-airport-time-safety.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  filterSuggestedTimes,
  legStartsAtAirport,
  looksLikeAirportLabel,
  timeSuggestionRuleForLeg,
} from "../shared/airport-time-safety";
import {
  CUSTOMER_SMART_AVAILABILITY_UNAVAILABLE_MESSAGE,
  customerAlternativeTimeRule,
  customerUnavailableAtTimeMessage,
  decideCustomerSmartAvailabilityGate,
} from "../shared/customer-smart-availability";
import { DEFAULT_SMART_OPS_CONFIG, normalizeSmartOpsConfig } from "../shared/smart-ops-config";
import type { SmartOccupiedJob } from "../shared/smart-conflict";
import {
  DEFAULT_EMPTY_RUN_SETTINGS,
  evaluateEmptyRunDiscount,
  normalizeEmptyRunSettings,
  type EmptyRunRequest,
} from "../shared/empty-run-pricing";
import { buildWhatsAppUnavailableReply, type WhatsAppQuoteDraft } from "../shared/whatsapp-quote-bot";
import { checkWhatsAppAvailability } from "../workers/addresses/src/whatsapp-handlers";

const read = (file: string) => readFileSync(file, "utf8");

const BASE = { lat: 54.66598, lng: -5.97026 };
const BELFAST = { lat: 54.5964, lng: -5.9302 };
const BFS = { lat: 54.6575, lng: -6.2158 };
const BHD = { lat: 54.6181, lng: -5.8724 };
const LARNE = { lat: 54.851, lng: -5.811 };
const DUBLIN_AIRPORT = { lat: 53.4264, lng: -6.2499 };
const SALOON = "Standard Saloon (1–4 passengers)";

async function main() {
  console.log("=== 1. The rule ===");
  {
    for (const label of [
      "Dublin Airport",
      "Dublin Airport (DUB), Terminal 2",
      "Belfast International Airport",
      "George Best Belfast City Airport",
      "City of Derry Airport",
      "Shannon Airport",
      "Cork Airport, Cork",
    ]) {
      assert.equal(looksLikeAirportLabel(label), true, label);
    }
    for (const label of [
      "Belfast City Centre",
      "Swords, Co. Dublin",
      "Dublin Port",
      "Airport Road West, Belfast BT3 9ED",
      "Old Airport Road, Cloghran, Co. Dublin",
      "12 Airport View, Crumlin",
      "",
    ]) {
      assert.equal(looksLikeAirportLabel(label), false, label || "(empty)");
    }
    // A collection is recognised from the flag, from the label alone, or from an unknown direction.
    assert.equal(timeSuggestionRuleForLeg({ pickupLabel: "Dublin Airport", dropoffLabel: "Belfast", airportCode: "DUB", isFromAirport: true }), "none");
    assert.equal(timeSuggestionRuleForLeg({ pickupLabel: "Dublin Airport", dropoffLabel: "Belfast" }), "none", "label alone is enough");
    assert.equal(timeSuggestionRuleForLeg({ pickupLabel: "Some hotel", dropoffLabel: "Belfast", isFromAirport: true }), "none", "the flag alone is enough");
    assert.equal(timeSuggestionRuleForLeg({ pickupLabel: "", dropoffLabel: "", airportCode: "BFS" }), "none", "unknown direction is treated as a collection");
    assert.equal(legStartsAtAirport({ pickupLabel: "George Best Belfast City Airport", dropoffLabel: "Dublin Airport", airportCode: "DUB", isFromAirport: false }), true, "airport to airport starts at an airport");
    // Everything else is unchanged.
    assert.equal(timeSuggestionRuleForLeg({ pickupLabel: "Belfast City Hall", dropoffLabel: "Dublin Airport", airportCode: "DUB", isFromAirport: false }), "any");
    assert.equal(timeSuggestionRuleForLeg({ pickupLabel: "Newry", dropoffLabel: "Dundalk" }), "any");
    const times = [{ tripDate: "2031-03-12", tripTime: "09:00" }, { tripDate: "2031-03-12", tripTime: "11:00" }];
    assert.deepEqual(filterSuggestedTimes("none", times), []);
    assert.deepEqual(filterSuggestedTimes("any", times), times);
    // Customer pages apply a chosen time to the outbound pickup, so a return leg is never offered one.
    assert.equal(customerAlternativeTimeRule(0, { pickupLabel: "Newry", dropoffLabel: "Dundalk" }), "any");
    assert.equal(customerAlternativeTimeRule(1, { pickupLabel: "Newry", dropoffLabel: "Dundalk" }), "none");
    console.log("OK  airport collections get no suggested time; other journeys are unchanged");
  }

  console.log("\n=== 2. Smart Availability nearby times (website, quote links, personal quotes) ===");
  {
    const MONDAY = "2026-09-07";
    const TUESDAY = "2026-09-08";
    const NOW = new Date("2026-09-06T12:00:00+01:00");
    const config = normalizeSmartOpsConfig({
      ...DEFAULT_SMART_OPS_CONFIG,
      bookingClash: { maxAtSameTime: 1, whenFull: "block" },
    });
    const larne = (tripDate: string): SmartOccupiedJob => ({
      id: `LARNE-${tripDate}`,
      pickupLabel: "12 Wyncairn Gardens, Larne BT40 2EB",
      dropoffLabel: "George Best Belfast City Airport",
      pickup: LARNE,
      dropoff: BHD,
      tripDate,
      tripTime: "07:00",
      durationMinutes: 33,
      airportCode: "BHD",
    });
    const gate = (booking: Record<string, unknown>) =>
      decideCustomerSmartAvailabilityGate({
        enforce: true,
        booking: booking as never,
        occupied: [larne(MONDAY), larne(TUESDAY)],
        config,
        offerAlternatives: true,
        now: NOW,
      });
    const fromBfs = { tripDate: MONDAY, tripTime: "05:33", routeDurationMinutes: 25, pickupLat: BFS.lat, pickupLng: BFS.lng, dropoffLat: BELFAST.lat, dropoffLng: BELFAST.lng, dropoffLabel: "Belfast City Centre" };

    const collection = gate({ ...fromBfs, pickupLabel: "Belfast International Airport", airportCode: "BFS", isFromAirport: true });
    assert.equal(collection.blocked, true, "an unavailable time is still refused");
    assert.deepEqual(collection.alternativeTimes, [], "no other time for an airport collection");
    assert.equal(collection.customerMessage, CUSTOMER_SMART_AVAILABILITY_UNAVAILABLE_MESSAGE);

    const collectionByLabelOnly = gate({ ...fromBfs, pickupLabel: "Belfast International Airport" });
    assert.equal(collectionByLabelOnly.blocked, true);
    assert.deepEqual(collectionByLabelOnly.alternativeTimes, [], "recognised even when the page sent no airport flag");

    const house = gate({ ...fromBfs, pickupLabel: "Example Farm, Templepatrick" });
    assert.equal(house.blocked, true);
    assert.ok(house.alternativeTimes.length >= 1, "an ordinary address still gets nearby times");
    assert.equal(house.customerMessage, customerUnavailableAtTimeMessage("05:33"));

    const toAirport = gate({
      tripDate: MONDAY, tripTime: "06:00", routeDurationMinutes: 25,
      pickupLabel: "Belfast City Centre", dropoffLabel: "Belfast International Airport", airportCode: "BFS", isFromAirport: false,
      pickupLat: BELFAST.lat, pickupLng: BELFAST.lng, dropoffLat: BFS.lat, dropoffLng: BFS.lng,
    });
    assert.equal(toAirport.blocked, true);
    assert.ok(toAirport.alternativeTimes.length >= 1, "a journey to an airport is unchanged by this fix");

    // Return booking: the outbound is free, the return (an airport collection) clashes.
    const returnClash = gate({
      tripDate: MONDAY, tripTime: "12:00", routeDurationMinutes: 25,
      pickupLabel: "Belfast City Centre", dropoffLabel: "Belfast International Airport", airportCode: "BFS", isFromAirport: false,
      pickupLat: BELFAST.lat, pickupLng: BELFAST.lng, dropoffLat: BFS.lat, dropoffLng: BFS.lng,
      returnJourney: true, returnDate: TUESDAY, returnTime: "05:45",
    });
    assert.equal(returnClash.blocked, true);
    assert.deepEqual(returnClash.alternativeTimes, [], "a return-leg time would be applied to the outbound pickup, so none is offered");
    // The same for a return leg that is not at an airport.
    const returnClashHouse = gate({
      tripDate: MONDAY, tripTime: "12:00", routeDurationMinutes: 25,
      pickupLabel: "Belfast City Centre", dropoffLabel: "Example Farm, Templepatrick",
      pickupLat: BELFAST.lat, pickupLng: BELFAST.lng, dropoffLat: BFS.lat, dropoffLng: BFS.lng,
      returnJourney: true, returnDate: TUESDAY, returnTime: "05:45",
    });
    assert.equal(returnClashHouse.blocked, true);
    assert.deepEqual(returnClashHouse.alternativeTimes, []);

    // Every customer page gets its nearby times from this one gate.
    const handlers = read("workers/addresses/src/smart-ops-handlers.ts");
    assert.match(handlers, /decideCustomerSmartAvailabilityGate\(\{/);
    const gateSource = read("shared/customer-smart-availability.ts");
    assert.match(gateSource, /filterSuggestedTimes\(suggestionRule, confirmed\)/, "the gate applies the rule to every list it returns");
    console.log("OK  collections and return legs get no nearby times; ordinary and to-airport journeys unchanged");
  }

  console.log("\n=== 3. Empty Run cheaper-time offer ===");
  {
    const NOW = new Date("2026-11-13T00:10:00Z");
    const settings = normalizeEmptyRunSettings({ ...DEFAULT_EMPTY_RUN_SETTINGS, enabled: true });
    assert.equal(settings.maxDiscountPercent, 25, "the discount is unchanged");
    assert.equal(settings.minFareGbp, 185, "the floor is unchanged");
    const fare = { amountGbp: 274, journeyFareGbp: 265, airportFixedCostsGbp: 9, nightWeekendSurchargeGbp: 0 };
    // The car drops in Dublin at about 10:55 and drives home empty.
    const dropAtDublin: SmartOccupiedJob = {
      id: "MAT-BELFAST-DUBLIN",
      pickupLabel: "Belfast City Hall",
      dropoffLabel: "Dublin Airport",
      pickup: BELFAST,
      dropoff: DUBLIN_AIRPORT,
      tripDate: "2026-11-15",
      tripTime: "09:00",
      durationMinutes: 115,
      airportCode: "DUB",
      isFromAirport: false,
      vehicle: SALOON,
    };
    const collect = (time: string, extra: Partial<EmptyRunRequest> = {}) =>
      evaluateEmptyRunDiscount({
        request: {
          pickupLabel: "Dublin Airport",
          dropoffLabel: "Belfast City Hall",
          pickup: DUBLIN_AIRPORT,
          dropoff: BELFAST,
          airportCode: "DUB",
          fromAirport: true,
          tripDate: "2026-11-15",
          tripTime: time,
          durationMinutes: 115,
          returnJourney: false,
          vehicle: SALOON,
          ...extra,
        },
        fare,
        occupied: [dropAtDublin],
        base: BASE,
        settings,
        now: NOW,
      });
    // The audit's finding: flights landing at 14:00, 16:00 and 19:00 were each told "earlier at 12:45".
    for (const landing of ["14:00", "16:00", "19:00"]) {
      const decision = collect(landing);
      assert.equal(decision.applied, false, landing);
      assert.equal(decision.offer, undefined, `a ${landing} landing is not told to travel at another time`);
      assert.equal(decision.reason, "EMPTY_RUN_NO_MATCH");
    }
    // Too early as well: no later time is suggested either.
    assert.equal(collect("08:00").offer, undefined);
    // Recognised from the label when the caller did not flag the airport pickup.
    assert.equal(collect("16:00", { fromAirport: false, airportCode: null }).offer, undefined);
    // The discount at the customer's own time is unchanged: landing 10:30, leaving about 11:30.
    const fits = collect("10:30");
    assert.equal(fits.applied, true, JSON.stringify(fits));
    assert.equal(fits.fare?.amountGbp, 208, "25% off the journey fare, airport fee in full");
    assert.equal(fits.direction, "from_parent");
    assert.equal(fits.parentJobId, dropAtDublin.id);
    // A pickup beside the airport that is not the airport still gets the cheaper-time offer.
    const swords = collect("16:00", { pickupLabel: "Swords, Co. Dublin", fromAirport: false, airportCode: null });
    assert.equal(swords.reason, "EMPTY_RUN_OFFER_OTHER_TIME");
    assert.equal(swords.offer?.direction, "earlier");
    // A journey to an airport is unchanged by this fix (the customer chooses whether a time suits).
    const collectLater: SmartOccupiedJob = { ...dropAtDublin, id: "MAT-DUB-1730", pickupLabel: "Dublin Airport", dropoffLabel: "Belfast", pickup: DUBLIN_AIRPORT, dropoff: BELFAST, tripTime: "17:30", durationMinutes: 120, isFromAirport: true };
    const toDublin = evaluateEmptyRunDiscount({
      request: { pickupLabel: "Belfast City Hall", dropoffLabel: "Dublin Airport", pickup: BELFAST, dropoff: DUBLIN_AIRPORT, airportCode: "DUB", fromAirport: false, tripDate: "2026-11-15", tripTime: "10:00", durationMinutes: 115, returnJourney: false, vehicle: SALOON },
      fare, occupied: [collectLater], base: BASE, settings, now: NOW,
    });
    assert.equal(toDublin.reason, "EMPTY_RUN_OFFER_OTHER_TIME");
    assert.equal(toDublin.offer?.direction, "later");
    console.log("OK  no cheaper time for an airport collection; the discount at the asked time and other journeys unchanged");
  }

  console.log("\n=== 4. WhatsApp ===");
  {
    // Isolated storage with the diary set to block a clash, so the bot has to answer "booked".
    const store = new Map<string, string>();
    const kv = {
      async get(key: string, type?: string) {
        const value = store.get(key);
        return value == null ? null : type === "json" ? JSON.parse(value) : value;
      },
      async put(key: string, value: string) {
        store.set(key, value);
      },
      async delete(key: string) {
        store.delete(key);
      },
      async list() {
        return { keys: [], list_complete: true };
      },
    } as unknown as KVNamespace;
    const now = new Date("2031-03-10T12:00:00Z");

    // Too soon (pickup 30 minutes away).
    const soon = (draft: WhatsAppQuoteDraft) => checkWhatsAppAvailability({ outboundDate: "2031-03-10", outboundTime: "12:30", passengers: 1, suitcases: 1, ...draft }, kv, now);
    const soonCollection = await soon({ pickupAddress: "Dublin Airport", dropoffAddress: "Belfast City Centre", airportCode: "DUB", fromAirport: true });
    assert.equal(soonCollection.ok, false);
    if (!soonCollection.ok) {
      assert.equal(soonCollection.buttons, undefined, "no one-tap time for an airport collection");
      assert.doesNotMatch(soonCollection.text, /Tap below/, "the message does not point at a button that is not there");
      assert.match(soonCollection.text, /The earliest pickup we can take is/);
      assert.match(soonCollection.text, /Please send me that time or later\./);
    }
    const soonHouse = await soon({ pickupAddress: "Belfast City Centre", dropoffAddress: "Dublin Airport", airportCode: "DUB", fromAirport: false });
    assert.equal(soonHouse.ok, false);
    if (!soonHouse.ok) {
      assert.equal(soonHouse.buttons?.length, 1, "other journeys keep the one-tap earliest time");
      assert.match(soonHouse.text, /Tap below to get your price for that time/);
    }
    // The wording itself: unchanged with a button, and an existing sentence without one.
    const draft: WhatsAppQuoteDraft = { outboundDate: "2031-03-10", outboundTime: "12:30" };
    assert.match(
      buildWhatsAppUnavailableReply({ leg: "outbound", draft, reason: "notice", hasAlternatives: false, earliestLabel: "14:30 today" }),
      /Tap below to get your price for that time, or send me a later time\.$/,
    );
    assert.match(
      buildWhatsAppUnavailableReply({ leg: "outbound", draft, reason: "notice", hasAlternatives: false, earliestLabel: "14:30 today", oneTap: false }),
      /The earliest pickup we can take is \*14:30 today\*\. Please send me that time or later\.$/,
    );

    // A clash with the diary: the time buttons come from the same gate as the website.
    const source = read("workers/addresses/src/whatsapp-handlers.ts");
    assert.match(source, /const gate = await enforceCustomerSmartAvailabilityGate\(\{/);
    assert.match(source, /buildWhatsAppAlternativeTimeButtons\(leg, gate\.alternativeTimes\)/, "WhatsApp only ever offers the gate's own times");
    assert.match(source, /isFromAirport: draft\.fromAirport == null \? null : outbound \? draft\.fromAirport : !draft\.fromAirport/, "each leg is checked with its own direction");
    assert.match(source, /earliest && !airportCollection/);
    console.log("OK  no time button for an airport collection; clash buttons come from the shared gate");
  }

  console.log("\n=== 5. Phone line (Olivia) ===");
  {
    const voice = read("workers/addresses/src/voice-quote.ts");
    assert.doesNotMatch(voice, /alternativeTimes|buttons|emptyRunOffer/, "the phone line never reads out another time");
    assert.match(voice, /availability\.ok/, "it only asks whether the time can be taken");
    console.log("OK  the phone line offers no other times, so there is nothing to suppress");
  }

  console.log("\n=== 6. Your own short-notice time offers ===");
  {
    // An offered time would replace the flight arrival time on an airport collection, so it is
    // paused for airport collections. Journeys to an airport and ordinary journeys are unchanged.
    const { handleOwnerOfferAlternativeTime, AIRPORT_COLLECTION_OFFER_PAUSED_MESSAGE } = await import(
      "../workers/addresses/src/short-notice-handlers"
    );
    const { saveShortNoticeBooking, getShortNoticeByReference } = await import("../workers/addresses/src/short-notice-store");
    const data = new Map<string, string>();
    const store = {
      async get(key: string, type?: string) {
        const v = data.get(key);
        return v == null ? null : type === "json" ? JSON.parse(v) : v;
      },
      async put(key: string, value: string) {
        data.set(key, value);
      },
      async delete(key: string) {
        data.delete(key);
      },
      async list() {
        return { keys: [], list_complete: true };
      },
    } as unknown as KVNamespace;
    const env = { TRACKING_STORE: store, OWNER_ACCESS_KEY: "isolated-owner-key", DRIVER_ACCESS_KEY: "isolated-driver-key" };
    // Nothing leaves this test: any outside call (email to the customer about an offer) is refused here.
    const realFetch = globalThis.fetch;
    const outsideCalls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      outsideCalls.push(new URL(String(input instanceof Request ? input.url : input)).hostname);
      return new Response("refused in test", { status: 503 });
    }) as typeof fetch;
    const realError = console.error;
    console.error = () => undefined;
    const later = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const make = async (reference: string, booking: Record<string, unknown>) => {
      await saveShortNoticeBooking(store, {
        reference,
        paymentToken: `token-${reference}`,
        status: "SHORT_NOTICE_AWAITING_APPROVAL",
        amount: 120,
        createdAt: new Date().toISOString(),
        booking: { customerName: "Isolated", customerEmail: "isolated@example.invalid", tripDate: later, tripTime: "14:00", ...booking },
      } as never);
    };
    const offer = (reference: string) =>
      handleOwnerOfferAlternativeTime(
        new Request("https://worker.invalid/owner/short-notice/offer-alternative", { method: "POST", headers: { "X-Owner-Key": "isolated-owner-key" } }),
        env as never,
        { reference, offeredDate: later, offeredTime: "15:30" },
        "https://www.myairporttaxini.co.uk",
      );
    await make("SN-AIR-IN", { pickupLabel: "Dublin Airport", dropoffLabel: "Belfast", airportCode: "DUB", isFromAirport: true });
    const paused = await offer("SN-AIR-IN");
    assert.ok("error" in paused && paused.status === 409, JSON.stringify(paused));
    assert.equal((paused as { error: string }).error, AIRPORT_COLLECTION_OFFER_PAUSED_MESSAGE);
    assert.equal((await getShortNoticeByReference(store, "SN-AIR-IN"))?.booking.tripTime, "14:00", "the flight arrival time is untouched");
    // Collection typed as an address (no airport flag): recognised by its label.
    await make("SN-AIR-LABEL", { pickupLabel: "Belfast International Airport, Aldergrove", dropoffLabel: "Lisburn" });
    assert.equal(((await offer("SN-AIR-LABEL")) as { status?: number }).status, 409);
    // To an airport, and an ordinary journey: still allowed (the handler goes on past the pause).
    for (const [reference, booking] of [
      ["SN-AIR-OUT", { pickupLabel: "Belfast", dropoffLabel: "Dublin Airport", airportCode: "DUB", isFromAirport: false }],
      ["SN-ORDINARY", { pickupLabel: "Belfast", dropoffLabel: "Armagh" }],
    ] as const) {
      await make(reference, booking);
      const result = (await offer(reference).catch((error: unknown) => ({ error: String(error), status: 0 }))) as { error?: string };
      assert.notEqual(result.error, AIRPORT_COLLECTION_OFFER_PAUSED_MESSAGE, reference);
    }
    globalThis.fetch = realFetch;
    console.error = realError;
    console.log("OK  your own offered times are paused on airport collections only; the arrival time is untouched");
  }

  console.log("\nAll Phase 0 airport time safety checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
