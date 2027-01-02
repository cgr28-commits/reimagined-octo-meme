/**
 * A Worker with Smart Journey fares switched on and one confirmed fictional booking in the diary, all in memory: for
 * taking a real signed quote to a real signed Smart Journey offer to a stand-in card page. Built on offer-harness.ts, so
 * any outside request without a stand-in is refused. Belfast and Dublin only, as the pilot would be.
 */
import { handleReservationsActivation } from "../../workers/addresses/src/reservations-activation-handlers";
import { BookingReservations } from "../../workers/addresses/src/booking-reservations-do";
import { RefundCoordinator } from "../../workers/addresses/src/refund-coordinator";
import { savePaidBookingRecord } from "../../workers/addresses/src/paid-booking-store";
import { handleOwnerSmartJourney } from "../../workers/addresses/src/smart-journey-handlers";
import { setOffersSwitch } from "../../workers/addresses/src/smart-journey-offers";
import { PILOT_KEY } from "../../workers/addresses/src/smart-journey-pilot";
import { getSmartOpsState, saveSmartOpsState } from "../../workers/addresses/src/smart-ops-store";
import { EMPTY_RUN_CONFIG_KEY } from "../../shared/empty-run-pricing";
import { fakeQuoteLeadCoordinatorNamespace } from "../fake-quote-lead-coordinator";
import { fictionalCustomer } from "../fixtures/fictional-customers";
import { clock, offerEnv, OWNER_KEY } from "./offer-harness";

/** The reservation ledger's Durable Object, with in-memory storage and one request at a time, as Cloudflare runs it. */
function reservationsNamespace(): DurableObjectNamespace {
  const storage = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  let alarm: number | null = null;
  const state = {
    storage: {
      list: async ({ prefix }: { prefix: string }) => new Map([...storage].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])),
      get: async (key: string) => structuredClone(storage.get(key)),
      put: async (entries: Record<string, unknown>) => { for (const [k, v] of Object.entries(entries)) storage.set(k, structuredClone(v)); },
      delete: async (keys: string[]) => { for (const k of keys) storage.delete(k); },
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => { alarm = at; },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const next = chain.then(fn, fn);
      chain = next.catch(() => undefined);
      return next;
    },
  };
  const instance = new BookingReservations(state as never, {});
  return { idFromName: (name: string) => name, get: () => ({ fetch: (url: string, init: RequestInit) => instance.fetch(new Request(url, init)) }) } as unknown as DurableObjectNamespace;
}

/** The booking system's own refund and cancellation step, one at a time for each booking, with in-memory storage. */
function refundNamespace(env: () => unknown): DurableObjectNamespace {
  const made = new Map<string, RefundCoordinator>();
  const make = () => {
    const data = new Map<string, unknown>();
    let tail: Promise<unknown> = Promise.resolve();
    return new RefundCoordinator({
      storage: { get: async (k: string) => structuredClone(data.get(k)), put: async (k: string, v: unknown) => void data.set(k, structuredClone(v)), delete: async (k: string) => data.delete(k) },
      blockConcurrencyWhile: (fn: () => Promise<unknown>) => { const run = tail.then(fn); tail = run.catch(() => undefined); return run; },
    } as never, env() as never);
  };
  return {
    idFromName: (name: string) => name,
    get: (name: string) => ({ fetch: (input: string | Request, init?: RequestInit) => { if (!made.has(name)) made.set(name, make()); return made.get(name)!.fetch(input instanceof Request ? input : new Request(input, init)); } }),
  } as unknown as DurableObjectNamespace;
}

export type SourceBooking = { pickup: string; dropoff: string; date: string; time: string; fromAirport?: string; toAirport?: string; minutes: number; at: [number, number, number, number] };

export async function smartJourneyEnv(booking: SourceBooking) {
  const env: Record<string, unknown> & Awaited<ReturnType<typeof offerEnv>> & { BOOKING_RESERVATIONS: DurableObjectNamespace } = Object.assign(await offerEnv(null), {
    REFUND_COORDINATOR: refundNamespace(() => env),
    BOOKING_RESERVATIONS: reservationsNamespace(),
    BOOKING_RESERVATIONS_MODE: "enforce",
    SMART_JOURNEY_OFFERS: "1",
    QUOTE_LEAD_COORDINATOR: fakeQuoteLeadCoordinatorNamespace(), // the real request limit and one-payment-at-a-time guard
  });
  const headers = { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY };
  const activated = await handleOwnerSmartJourney(new Request("https://internal.invalid/owner/smart-journey/settings", { method: "POST", headers, body: JSON.stringify({ activated: true }) }), env as never, {});
  if (activated.status !== 200) throw new Error("Smart Journey could not be switched on in the test environment");
  const ops = await getSmartOpsState(env.TRACKING_STORE);
  await saveSmartOpsState(env.TRACKING_STORE, { ...ops, config: { ...ops.config, bookingClash: { maxAtSameTime: 1, whenFull: "block" } } });
  await setOffersSwitch(env.TRACKING_STORE, true, new Date());
  await env.TRACKING_STORE.put(PILOT_KEY, JSON.stringify({ enabled: true, area: "belfast_dublin" }));
  // Empty Run prices are off, as the owner has them: an Empty Run price never carries a Smart Journey fare as well.
  await env.TRACKING_STORE.put(EMPTY_RUN_CONFIG_KEY, JSON.stringify({ enabled: false }));
  const who = fictionalCustomer(4);
  const [pickupLat, pickupLng, dropoffLat, dropoffLng] = booking.at;
  await savePaidBookingRecord(env.TRACKING_STORE, {
    paymentReference: "pi_test_source", checkoutId: "cs_test_source", amount: 200, currency: "GBP", status: "confirmed", paymentMethod: "FULL_ONLINE", totalFare: 200, onlineAmountPaid: 200, originalAmount: 200,
    customerName: who.name, customerEmail: who.email, mobileNumber: who.mobile, tripLabel: "Airport transfer", amountPaidLabel: "£200.00",
    tripDate: booking.date, tripTime: booking.time, pickupLabel: booking.pickup, dropoffLabel: booking.dropoff, pickupLat, pickupLng, dropoffLat, dropoffLng,
    returnJourney: false, vehicle: "Standard Saloon (1–4 passengers)", passengers: 2, routeDurationMinutes: booking.minutes,
    airportCode: booking.fromAirport ?? booking.toAirport ?? null, isFromAirport: Boolean(booking.fromAirport), createdAt: new Date().toISOString(),
  } as never);
  const ledger = await handleReservationsActivation(new Request("https://internal.invalid/owner/reservations/activation", { method: "POST", headers, body: JSON.stringify({ dryRun: false }) }), env as never);
  if (ledger.status !== 200) throw new Error(`The booking could not be placed in the test diary: ${JSON.stringify(ledger.body)}`);
  clock.shift += 60_000;
  return env;
}
