/**
 * Phone address guards (owner, 14 Dec 2026) — replays the two failed live calls of 14 Dec with
 * mocked Google results. No real Places calls, no bookings, no payments, no messages.
 *
 * 1. "Dublin" → "Is that Dublin Airport or Dublin city centre?" (never Dublin Zoo).
 * 2. "26 Lockdown Manor, BT67 0LU" → "Is that 26 Lockvale Manor, Aghalee?" — the caller's
 *    house number kept; never 26 Manor Court BT67 0BJ, never 7 Lockvale Manor.
 * 3. place_id alias accepted on confirm.
 * 4. A call with no price raises one owner alert with the number, journey and reason.
 */
import assert from "node:assert/strict";
import {
  bestStreetInPostcode,
  extractCallerHouseNumber,
  extractFullUkPostcode,
  houseNumberPlaceId,
  isBareDublinQuery,
  keepCallerHouseAndPostcode,
  parseHouseNumberPlaceId,
  streetSoundsLike,
  withCallerHouseNumber,
} from "../shared/voice-address-guards";
import { handleVoiceAddressSearch } from "../workers/addresses/src/voice-address";
import { callBackNumber, missedQuoteAlert } from "../workers/addresses/src/voice-followup";
import type { AddressSuggestion } from "../shared/google-places";

function memoryStore() {
  const kv = new Map<string, string>();
  return {
    async get(key: string, type?: string) {
      const v = kv.get(key);
      return v == null ? null : type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) {
      kv.set(key, value);
    },
  } as unknown as KVNamespace;
}

function sug(id: string, main: string, secondary: string): AddressSuggestion {
  const label = `${main}, ${secondary}`;
  return { id, label, address: label, mainText: main, secondaryText: secondary };
}

function prediction(id: string, main: string, secondary: string) {
  return {
    placePrediction: {
      placeId: id,
      text: { text: `${main}, ${secondary}` },
      structuredFormat: { mainText: { text: main }, secondaryText: { text: secondary } },
    },
  };
}

async function search(body: Record<string, unknown>, env: Record<string, unknown>) {
  const res = await handleVoiceAddressSearch(
    new Request("https://w/voice/address-search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { TRACKING_STORE: memoryStore(), ...env } as never,
  );
  return (await res.json()) as Record<string, any>;
}

async function main() {
  // ——— Live Google format (14 Dec 2026): a bare postcode comes back postcode-first ———
  // Runs first, with its own postcode: Google suggestions are cached per query for the rest of this script.
  {
    const before = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("places:autocomplete")) {
        const q = String(JSON.parse(String(init?.body ?? "{}")).input ?? "");
        if (/^BT67 0LZ$/i.test(q) || /^Lockdown Manor BT67 0LZ$/i.test(q)) return Response.json({ suggestions: [prediction("ChIJpcLive", "BT67 0LZ", "Lockvale Manor, Aghalee, Craigavon")] });
        if (/^28 Lockvale Manor/i.test(q)) return Response.json({ suggestions: [prediction("ChIJ28live", "28 Lockvale Manor", "Aghalee, Craigavon BT67 0LZ")] });
        return Response.json({ suggestions: [prediction("ChIJmc26", "26 Manor Court", "Moira, Craigavon BT67 0BJ, UK")] });
      }
      return Response.json({}, { status: 404 });
    }) as typeof fetch;
    try {
      const live = await search({ place_query: "28 Lockdown Manor, Aghalee BT67 0LZ", place_role: "pickup" }, { GOOGLE_PLACES_API_KEY: "test-key-not-real" });
      assert.equal(live.status, "confirm", JSON.stringify(live));
      assert.equal(live.say, "Is that 28 Lockvale Manor, Aghalee?");
      assert.match(String(live.label), /^28 Lockvale Manor/);
      assert.doesNotMatch(JSON.stringify(live), /Manor Court|BT67 0BJ/);
    } finally {
      globalThis.fetch = before;
    }
    console.log("OK  live Google format (postcode first, street second) still finds 28 Lockvale Manor, Aghalee");
  }

  // ——— Pure helpers ———
  for (const q of ["Dublin", "dublin please", "To Dublin.", "Dublin city", "Dublin, Ireland"]) assert.ok(isBareDublinQuery(q), q);
  for (const q of ["Dublin Airport", "Dublin city centre hotel", "Temple Bar Dublin", "Dublin Zoo", "Belfast"]) assert.ok(!isBareDublinQuery(q), q);
  assert.equal(extractFullUkPostcode("26 Lockdown Manor BT67 0LU"), "BT67 0LU");
  assert.equal(extractFullUkPostcode("26 lockdown manor bt670lu"), "BT67 0LU");
  assert.equal(extractCallerHouseNumber("26 Lockdown Manor, Aghalee"), "26");
  assert.equal(extractCallerHouseNumber("No. 4a Main Street"), "4A");
  assert.equal(extractCallerHouseNumber("Europa Hotel"), null);
  assert.equal(extractCallerHouseNumber("BT67 0LU"), null);
  assert.ok(streetSoundsLike("Lockdown Manor Aghalee", "Lockvale Manor") >= 0.6);
  assert.ok(streetSoundsLike("Lockdown Manor", "Manor Court") < 0.6);
  assert.ok(streetSoundsLike("Lockdown Manor", "Aghalee Post Office") < 0.6);
  const kept = keepCallerHouseAndPostcode(
    [
      sug("a", "26 Manor Court", "Moira, Craigavon BT67 0BJ"),
      sug("b", "7 Lockvale Manor", "Aghalee, Craigavon BT67 0LU"),
      sug("c", "26 Lockvale Manor", "Aghalee, Craigavon BT67 0LU"),
    ],
    "26",
    "BT67 0LU",
  );
  assert.deepEqual(kept.map((s) => s.id), ["c"]);
  const street = bestStreetInPostcode(
    "Lockdown Manor",
    [sug("po", "Aghalee Post Office", "Lurgan Road, Aghalee, Craigavon BT67 0LU"), sug("lv", "7 Lockvale Manor", "Aghalee, Craigavon BT67 0LU")],
    "BT67 0LU",
  );
  assert.equal(street?.street, "Lockvale Manor");
  const hn = houseNumberPlaceId("26", "ChIJlockvale7");
  assert.deepEqual(parseHouseNumberPlaceId(hn), { houseNumber: "26", basePlaceId: "ChIJlockvale7" });
  assert.equal(parseHouseNumberPlaceId("ChIJplain"), null);
  assert.equal(withCallerHouseNumber("7 Lockvale Manor, Aghalee BT67 0LU", "26"), "26 Lockvale Manor, Aghalee BT67 0LU");
  assert.equal(withCallerHouseNumber("Lockvale Manor, Aghalee", "26"), "26 Lockvale Manor, Aghalee");
  console.log("OK  helpers: bare Dublin, postcode, house number, sounds-like street, number-carrying place IDs");

  // ——— Handler: bare Dublin, even without Google, never a list ———
  let body = await search({ place_query: "Dublin", place_role: "dropoff" }, {});
  assert.equal(body.status, "clarify");
  assert.equal(body.say, "Is that Dublin Airport or Dublin city centre?");
  assert.doesNotMatch(JSON.stringify(body), /Zoo/);
  assert.ok(body.dublinAirportPlaceId);
  assert.match(body.ifCityCentre, /hotel or street/i);
  console.log("OK  'Dublin' → Dublin Airport or Dublin city centre (no Dublin Zoo)");

  // ——— Handler: place_id alias on confirm (10:09 call sent place_id and got need_more) ———
  body = await search({ place_id: body.dublinAirportPlaceId, place_role: "dropoff" }, {});
  assert.equal(body.status, "confirmed");
  assert.match(body.displayAddress, /Dublin Airport/);
  console.log("OK  place_id alias confirms instead of 'need_more'");

  // ——— Handler: Aghalee replay with mocked Google ———
  const prevFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("places:autocomplete")) {
      const q = String(JSON.parse(String(init?.body ?? "{}")).input ?? "");
      asked.push(q);
      if (/^BT67 0LU$/i.test(q) || /lockdown manor bt67 0lu/i.test(q)) {
        return Response.json({
          suggestions: [
            prediction("ChIJpo", "Aghalee Post Office", "Lurgan Road, Aghalee, Craigavon BT67 0LU, UK"),
            prediction("ChIJlv7", "7 Lockvale Manor", "Aghalee, Craigavon BT67 0LU, UK"),
          ],
        });
      }
      if (/^26 Lockvale Manor/i.test(q)) return Response.json({ suggestions: [] });
      // The live miss: Google changes the street and the postcode.
      return Response.json({ suggestions: [prediction("ChIJmc26", "26 Manor Court", "Moira, Craigavon BT67 0BJ, UK")] });
    }
    if (url.includes("places.googleapis.com/v1/places/")) {
      return Response.json({
        id: "ChIJlv7",
        formattedAddress: "7 Lockvale Manor, Aghalee, Craigavon BT67 0LU, UK",
        location: { latitude: 54.52, longitude: -6.28 },
        types: ["premise"],
        addressComponents: [
          { longText: "7", shortText: "7", types: ["street_number"] },
          { longText: "Lockvale Manor", shortText: "Lockvale Manor", types: ["route"] },
          { longText: "Aghalee", shortText: "Aghalee", types: ["locality"] },
          { longText: "BT67 0LU", shortText: "BT67 0LU", types: ["postal_code"] },
          { longText: "United Kingdom", shortText: "GB", types: ["country"] },
        ],
      });
    }
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
  const google = { GOOGLE_PLACES_API_KEY: "test-key-not-real" };
  try {
    body = await search({ place_query: "26 Lockdown Manor BT67 0LU", place_role: "pickup" }, google);
    assert.equal(body.status, "confirm", JSON.stringify(body));
    assert.equal(body.say, "Is that 26 Lockvale Manor, Aghalee?");
    assert.doesNotMatch(JSON.stringify(body), /Manor Court|BT67 0BJ|"7 Lockvale/);
    assert.equal(body.callerHouseNumberKept, true);
    const confirmId = body.placeId as string;
    assert.deepEqual(parseHouseNumberPlaceId(confirmId), { houseNumber: "26", basePlaceId: "ChIJlv7" });
    console.log("OK  '26 Lockdown Manor BT67 0LU' → 'Is that 26 Lockvale Manor, Aghalee?' (number kept)");

    body = await search({ placeId: confirmId, place_role: "pickup" }, google);
    assert.equal(body.status, "confirmed");
    assert.match(body.displayAddress, /^26 Lockvale Manor/);
    assert.match(body.displayAddress, /BT67 0LU/);
    assert.ok(body.lat && body.lng);
    console.log("OK  confirming keeps '26 Lockvale Manor … BT67 0LU' with coordinates for pricing");

    // Wrong postcode / other house number only → nothing read out.
    body = await search({ place_query: "26 Nowhere Lane BT99 9ZZ", place_role: "pickup" }, google);
    assert.equal(body.ok, false);
    assert.equal(body.status, "not_found");
    assert.equal(body.offerForm, true);
    assert.doesNotMatch(JSON.stringify(body), /Manor Court/);
    console.log("OK  only other postcodes found → not_found + offerForm (no wrong addresses read out)");
  } finally {
    globalThis.fetch = prevFetch;
  }

  // ——— Missed quote owner alert ———
  assert.equal(callBackNumber("+447700900321"), "07700 900321");
  assert.equal(callBackNumber("+353830000123"), "+353 83 000 0123");
  assert.equal(callBackNumber("{{personNumber}}"), "");
  assert.equal(callBackNumber(""), "");
  const alert = missedQuoteAlert({
    quoteId: "",
    linkSent: false,
    existingBooking: false,
    pickup: "26 Lockdown Manor, BT67 0LU (address not confirmed)",
    destination: "Dublin Airport",
    callerNumber: "07700 900321",
    name: "",
    when: "",
    reason: "Address could not be matched before the caller hung up.",
  });
  assert.ok(alert);
  assert.match(alert!.title, /ring back 07700 900321/);
  assert.match(alert!.body, /26 Lockdown Manor → Dublin Airport/);
  assert.match(alert!.body, /Why: Address could not be matched/);
  for (const skip of [{ quoteId: "q1" }, { linkSent: true }, { existingBooking: true }, { pickup: "", destination: "" }]) {
    assert.equal(
      missedQuoteAlert({
        quoteId: "",
        linkSent: false,
        existingBooking: false,
        pickup: "Belfast",
        destination: "Dublin",
        callerNumber: "",
        name: "",
        when: "",
        reason: "",
        ...skip,
      }),
      null,
    );
  }
  console.log("OK  missed-quote owner alert: number, journey, reason; none for priced, linked, existing or empty calls");

  console.log("check-voice-address-guards: OK");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
