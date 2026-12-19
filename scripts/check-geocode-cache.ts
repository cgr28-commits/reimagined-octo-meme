/**
 * geocodeAddress is a paid Google Text Search: the same address must not be paid for twice
 * (staging loop, 15–18 Dec 2026). Found places are remembered, failures are not.
 */
import assert from "node:assert/strict";
import { clearGeocodeCache, geocodeAddress } from "../shared/google-places";

const realFetch = globalThis.fetch;
let calls = 0;
let mode: "found" | "none" | "error" = "found";
globalThis.fetch = (async () => {
  calls++;
  if (mode === "error") return new Response("RESOURCE_EXHAUSTED", { status: 429 });
  const places = mode === "found" ? [{ location: { latitude: 54.6, longitude: -5.93 } }] : [];
  return new Response(JSON.stringify({ places }), { status: 200 });
}) as typeof fetch;

async function main(): Promise<void> {
try {
  clearGeocodeCache();
  const a = await geocodeAddress("k", "Market Square, Lisburn");
  const b = await geocodeAddress("k", "  market square,   LISBURN ");
  assert.deepEqual(a, { lat: 54.6, lng: -5.93 });
  assert.deepEqual(b, a);
  assert.equal(calls, 1, "Same address (any spacing or case) is looked up once");

  calls = 0;
  const [c, d] = await Promise.all([geocodeAddress("k", "Hill Street, Newry"), geocodeAddress("k", "Hill Street, Newry")]);
  assert.deepEqual(c, d);
  assert.equal(calls, 1, "Two lookups at the same moment share one Google request");

  calls = 0;
  mode = "none";
  assert.equal(await geocodeAddress("k", "Nowhere Lane"), null);
  assert.equal(await geocodeAddress("k", "Nowhere Lane"), null);
  assert.equal(calls, 1, "Not found is remembered briefly too");

  calls = 0;
  mode = "error";
  assert.equal(await geocodeAddress("k", "Quota Road"), null);
  mode = "found";
  assert.deepEqual(await geocodeAddress("k", "Quota Road"), { lat: 54.6, lng: -5.93 });
  assert.equal(calls, 2, "A failed request is not remembered, so the next try asks Google again");

  calls = 0;
  assert.equal(await geocodeAddress("k", "   "), null);
  assert.equal(calls, 0, "Blank address never calls Google");
} finally {
  globalThis.fetch = realFetch;
  clearGeocodeCache();
}
}

main().then(() => console.log("OK  Google geocodes are remembered (found 24h, not found 1h); failures are retried; blanks never paid for")).catch((error) => {
  console.error(error);
  process.exit(1);
});
