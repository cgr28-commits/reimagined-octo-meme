/**
 * Default owner pause: the hourly job sends no automatic Return Journey Offer emails.
 * Run: tsx scripts/check-return-offer-pause.ts
 */
import { getBookingSettings, updateReturnOfferEmails, updateOwnerMorningStartTime } from "../workers/addresses/src/booking-settings-store";
import assert from "node:assert/strict";
import { RETURN_OFFER_CONFIG, resolveReturnOfferConfig } from "../shared/return-offer";
import { processDueReturnOffers } from "../workers/addresses/src/return-offer-handlers";

assert.equal(RETURN_OFFER_CONFIG.automaticEmailsPaused, true, "automatic offer emails are paused");
assert.equal(resolveReturnOfferConfig({}).automaticEmailsPaused, true, "env delay overrides keep the pause");

async function main() {
  const saved = new Map<string, string>();
  // The settings and their second copy (26 Dec 2026), and nothing else.
  const allowed = ["booking:settings", "availability-copy:booking-settings"];
  const store = {
    async get(key: string) {
      assert.ok(allowed.includes(key), key);
      return saved.has(key) ? JSON.parse(saved.get(key)!) : null;
    },
    async put(key: string, next: string) {
      assert.ok(allowed.includes(key), key);
      saved.set(key, next);
    },
  } as unknown as KVNamespace;
  const run = () => processDueReturnOffers({ TRACKING_STORE: store } as never);
  const empty = { scanned: 0, scheduled: 0, sent: 0, skipped: 0, errors: 0 };
  assert.deepEqual(await run(), empty);
  await assert.rejects(updateReturnOfferEmails(store, "true"));
  const on = await updateReturnOfferEmails(store, true);
  assert.ok(on.returnOffersEnabledSince);
  await updateOwnerMorningStartTime(store, "08:00");
  assert.equal((await getBookingSettings(store)).returnOffersEnabledSince, on.returnOffersEnabledSince);
  await updateReturnOfferEmails(store, false);
  assert.equal((await getBookingSettings(store)).returnOffersEnabledSince, null);
  assert.deepEqual(await run(), empty);
  console.log("PASS");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
