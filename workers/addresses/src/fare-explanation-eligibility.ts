/**
 * May this stored quotation be explained now, with its price and its booking link (#1390)?
 *
 * Asked at every entry point (WhatsApp, the "Quote saved" email, Olivia, the owner's Quick Quote)
 * before any price, comparison or Book now button of the explanation is written. It adds no rule and
 * no availability of its own: it reads the checks the payment step makes, through the payment step's
 * own strict store, so a read that fails counts as "not known". Not known means no explanation, and
 * the channel's usual reply goes instead.
 */
import { normalizeEmptyRunPriceSnapshot } from "../shared/empty-run-record";
import type { FareExplanationBasis } from "../shared/fare-explanation";
import { quickQuoteStandsAt, type QuickQuoteRecord } from "../shared/quick-quote";
import { paymentStore } from "./availability-known";

export type FareExplanationEligibility =
  | { ok: true; basis: FareExplanationBasis }
  | {
      ok: false;
      reason:
        | "not_open" // paid, cancelled, expired, or a time limit that cannot be read
        | "price_changed"
        | "no_schedule"
        | "special_price_not_verified"
        | "unavailable"
        | "owner_confirms_first" // short notice, request-only times and clashes: a payment hold he approves
        | "not_known";
    };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export async function fareExplanationEligibility(
  env: object,
  store: KVNamespace,
  record: QuickQuoteRecord,
  now: Date = new Date(Date.now()),
): Promise<FareExplanationEligibility> {
  try {
    if (!quickQuoteStandsAt(record, now)) return { ok: false, reason: "not_open" };
    // Re-priced after a special price ended: the customer has a new price to agree to on the booking page.
    if (record.specialPriceEnded) return { ok: false, reason: "price_changed" };
    const j = record.journey;
    const scheduled = (date?: string, time?: string) => DATE.test(date ?? "") && TIME.test(time ?? "");
    // The date is chosen on the booking page: whether we are free, or confirm first, is not known yet.
    if (!scheduled(j.outboundDate, j.outboundTime) || (j.returnJourney && !scheduled(j.returnDate, j.returnTime))) {
      return { ok: false, reason: "no_schedule" };
    }

    const strict = paymentStore(store);
    if (record.emptyRun != null) {
      const snapshot = normalizeEmptyRunPriceSnapshot(record.emptyRun);
      if (!snapshot) return { ok: false, reason: "special_price_not_verified" };
      const { emptyRunPreviewForced, recheckEmptyRunPrice } = await import("./empty-run-handlers");
      const recheck = await recheckEmptyRunPrice({
        store: strict,
        snapshot,
        tripDate: j.outboundDate,
        tripTime: j.outboundTime,
        returnJourney: Boolean(j.returnJourney),
        forceEnabled: emptyRunPreviewForced(env as never),
        now,
      });
      if (recheck.status !== "valid") return { ok: false, reason: "special_price_not_verified" };
    }

    const [{ enforceCustomerSmartAvailabilityGate }, { evaluateOwnerNoAvailabilityFromStore, shouldForceShortNotice }] = await Promise.all([
      import("./smart-ops-handlers"),
      import("./short-notice-handlers"),
    ]);
    // The booking the payment step would build from this quotation.
    const booking = {
      ...j.diaryRoute,
      pickupLabel: j.pickupAddress,
      dropoffLabel: j.dropoffAddress,
      returnJourney: Boolean(j.returnJourney),
      tripDate: j.outboundDate,
      tripTime: j.outboundTime,
      returnDate: j.returnDate ?? "",
      returnTime: j.returnTime ?? "",
      passengers: j.passengers,
      suitcases: j.suitcases,
      vehicle: j.vehicleType || j.vehicleChoice || "Saloon",
      airportCode: j.airportCode ?? null,
      isFromAirport: j.fromAirport ?? null,
    };
    const [closed, gate, held] = await Promise.all([
      evaluateOwnerNoAvailabilityFromStore(strict, booking as never, now),
      enforceCustomerSmartAvailabilityGate({ store: strict, booking, positioningEnv: env as never, origin: null, now }),
      shouldForceShortNotice(strict, booking as never, now),
    ]);
    if (closed.blocked || gate.blocked || held.noAvailability || held.tooSoon) return { ok: false, reason: "unavailable" };
    // The owner made this quotation himself, so its price and link are approved, whichever way it is paid.
    if (record.createdByOwner === true) return { ok: true, basis: "owner_approved" };
    return held.shortNotice || gate.requestOnly ? { ok: false, reason: "owner_confirms_first" } : { ok: true, basis: "instant" };
  } catch (error) {
    console.warn("[fare-explanation] not explained: the quotation could not be checked", error instanceof Error ? error.message : error);
    return { ok: false, reason: "not_known" };
  }
}
