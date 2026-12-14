/**
 * AeroDataBox switched off (owner, 14 Dec 2026). Proves that no code path can reach
 * AeroDataBox / RapidAPI, even with the old secret still set, and that flight numbers
 * are still validated by format and never blocked by a missing lookup.
 * Run: npx tsx scripts/check-aerodatabox-off.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(__dirname, "..");
const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8");

// Record every network call. Anything to AeroDataBox / RapidAPI is a failure.
const calls: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  calls.push(url);
  return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
}) as typeof fetch;
const aeroCalls = () => calls.filter((u) => /aerodatabox|rapidapi/i.test(u));

let passed = 0;
async function check(name: string, fn: () => unknown | Promise<unknown>) {
  await fn();
  passed += 1;
  console.log(`OK  ${name}`);
}

async function main() {
const shared = await import("../shared/flight-lookup");
const workerShared = await import("../workers/addresses/shared/flight-lookup");
const KEY = "old-rapidapi-key-still-set";
const params = {
  flightNumber: "BA1234",
  tripDate: "2026-12-20",
  airportCode: "DUB",
  airportName: "Dublin Airport",
  direction: "from-airport" as const,
};

await check("flight data lookups are switched off in both shared copies", () => {
  assert.equal(shared.FLIGHT_DATA_LOOKUPS_ENABLED, false);
  assert.equal(workerShared.FLIGHT_DATA_LOOKUPS_ENABLED, false);
  assert.equal(read("shared/flight-lookup.ts"), read("workers/addresses/shared/flight-lookup.ts"));
});

await check("lookupFlight with the old key set makes no network call", async () => {
  for (const mod of [shared, workerShared]) {
    const r = await mod.lookupFlight(KEY, params);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "api_unavailable");
    const r2 = await mod.lookupFlightViaAeroDataBox(KEY, params);
    assert.equal(r2.ok, false);
  }
  assert.equal(calls.length, 0);
});

await check("flight number format validation is unchanged", () => {
  for (const ok of ["BA1234", "ezy456", "EI 335", "FR1", "U22345"]) {
    assert.equal(shared.isValidFlightNumberFormat(ok), true, ok);
  }
  for (const bad of ["", "12345", "B", "HELLO", "BA-1234!"]) {
    assert.equal(shared.isValidFlightNumberFormat(bad), false, bad);
  }
});

await check("airport pickup flight rules: valid number never blocked, invalid/missing rules unchanged", () => {
  const ctx = { fromAirport: true, isAirportTrip: true, isAirportToAirport: false };
  const blockers = shared.getAirportPickupFlightNumberBlockers;
  assert.deepEqual(blockers({ airportContext: ctx, flightNumber: "BA1234" }), []);
  assert.equal(blockers({ airportContext: ctx, flightNumber: "" }).length, 1, "mandatory where required");
  assert.equal(blockers({ airportContext: ctx, flightNumber: "XX" }).length, 1, "bad format still blocks");
  assert.deepEqual(blockers({ airportContext: ctx, flightNumber: "", allowMissing: true }), []);
  const toAirport = { fromAirport: false, isAirportTrip: true, isAirportToAirport: false };
  assert.deepEqual(blockers({ airportContext: toAirport, flightNumber: "" }), []);
  assert.equal(
    blockers({ airportContext: toAirport, returnJourney: true, returnFlightNumber: "" }).length,
    1,
    "return airport collection still needs a flight number",
  );
});

await check("website flight lookup never calls the worker and is a soft (non-blocking) result", async () => {
  // src/lib/flight-lookup imports "@/lib/addresses-api"; read it as source to avoid path aliases.
  const src = read("src/lib/flight-lookup.ts");
  assert.match(src, /if \(!FLIGHT_DATA_LOOKUPS_ENABLED\) \{\s*return \{ ok: false, error: "", code: "disabled", configured: false \};/);
  assert.match(src, /"disabled",\s*"api_unavailable",/);
  const field = read("src/components/FlightNumberField.tsx");
  assert.match(field, /if \(!FLIGHT_DATA_LOOKUPS_ENABLED\) \{[\s\S]*?onStatusChangeRef\.current\?\.\("unavailable"\)/);
  const assistant = read("src/lib/quote-assistant.ts");
  assert.match(assistant, /if \(!FLIGHT_DATA_LOOKUPS_ENABLED\) \{\s*return \{\s*accept: true,\s*hardFail: false/);
});

await check("worker /flights reports configured=false so cached pages never block", () => {
  const index = read("workers/addresses/src/index.ts");
  assert.match(index, /const configured =\s*FLIGHT_DATA_LOOKUPS_ENABLED && Boolean\(env\.AERODATABOX_RAPIDAPI_KEY\?\.trim\(\)\);/);
});

await check("/flights answers before the edge cache (no stale cached verifications)", () => {
  const index = read("workers/addresses/src/index.ts");
  const fn = index.slice(index.indexOf("async function handleFlightLookupRequest"));
  const guard = fn.indexOf("if (!FLIGHT_DATA_LOOKUPS_ENABLED)");
  assert.ok(guard > 0, "guard present");
  assert.ok(guard < fn.indexOf("flightCache.match("), "guard before cache read");
  assert.ok(guard < fn.indexOf("lookupFlight("), "guard before lookup");
  assert.match(fn.slice(guard, guard + 400), /configured: false/);
});

await check("FLIGHT_WATCH_ENABLED is \"false\" for the production worker", () => {
  const toml = read("workers/addresses/wrangler.toml");
  const prodVars = toml.slice(toml.indexOf("[vars]"), toml.indexOf("[triggers]"));
  assert.match(prodVars, /^FLIGHT_WATCH_ENABLED = "false"$/m);
});

await check("flight watch cron does nothing (key set, whatever FLIGHT_WATCH_ENABLED says)", async () => {
  const { processFlightWatch } = await import("../workers/addresses/src/flight-watch-handlers");
  const kv = {
    get: async () => null,
    put: async () => undefined,
    list: async () => ({ keys: [], list_complete: true }),
    delete: async () => undefined,
  } as unknown as KVNamespace;
  for (const flag of [undefined, "false", "true"]) {
    const r = await processFlightWatch({ AERODATABOX_RAPIDAPI_KEY: KEY, TRACKING_STORE: kv, FLIGHT_WATCH_ENABLED: flag } as never);
    assert.deepEqual(r, { due: 0, checked: 0, alerts: 0, errors: 0 });
  }
  assert.equal(aeroCalls().length, 0);
});

await check("Dublin terminal: owner override and customer's T1/T2 choice still work, no lookup", async () => {
  const { resolveDublinArrivalTerminalForJob } = await import("../workers/addresses/src/dublin-terminal-resolve");
  const job = {
    token: "t",
    airportCode: "DUB",
    flightNumber: "EI123",
    tripDate: "2026-12-20",
    tripTime: "10:00",
    pickupLabel: "Dublin Airport Terminal 2",
  } as never;
  const t = await resolveDublinArrivalTerminalForJob(job, { AERODATABOX_RAPIDAPI_KEY: KEY });
  assert.equal(t, "T2");
  assert.equal(aeroCalls().length, 0);
  const src = read("src/components/OwnerEditBookingModal.tsx");
  assert.match(src, /<option value="T1">Terminal 1<\/option>/);
});

await check("Flighty diary entries path makes no AeroDataBox call", async () => {
  const { logFlightyFlightEvents } = await import("../workers/addresses/src/flighty-calendar");
  const before = calls.length;
  const r = await logFlightyFlightEvents({
    accessToken: "x",
    calendarId: "c",
    apiKey: KEY,
    booking: {
      customerName: "Test",
      pickupLabel: "Belfast International Airport",
      dropoffLabel: "Belfast",
      flightNumber: "BA1234",
      tripDate: "2026-12-20",
      tripTime: "10:00",
      isFromAirport: true,
    } as never,
    paymentReference: "MAT-TEST",
  });
  assert.equal(r.eventIds.length, 0);
  assert.equal(calls.length, before);
});

await check("the only AeroDataBox URL in live code sits behind the switch", () => {
  const files = [
    "shared/flight-lookup.ts",
    ...fs.readdirSync(path.join(root, "workers/addresses/src")).map((f) => `workers/addresses/src/${f}`),
  ].filter((f) => f.endsWith(".ts"));
  const hits = files.filter((f) => /aerodatabox\.p\.rapidapi\.com/.test(read(f)));
  assert.deepEqual(hits, ["shared/flight-lookup.ts"]);
  const s = read("shared/flight-lookup.ts");
  const fetchFn = s.slice(s.indexOf("async function fetchAeroDataBoxFlights"));
  assert.ok(
    fetchFn.indexOf("if (!FLIGHT_DATA_LOOKUPS_ENABLED)") < fetchFn.indexOf("await fetch("),
    "switch guards the fetch",
  );
});

assert.equal(aeroCalls().length, 0, `AeroDataBox calls made: ${aeroCalls().join(", ")}`);
globalThis.fetch = realFetch;
  console.log(`\n${passed} checks passed — no AeroDataBox / RapidAPI requests were made.`);
}

main().catch((error) => {
  console.error("FAIL", error);
  process.exit(1);
});
