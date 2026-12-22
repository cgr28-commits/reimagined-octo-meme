/**
 * Browser client for the instant price and payment on the Down Royal Boxing Day form.
 * OFF unless the site is built with NEXT_PUBLIC_EVENT_INSTANT_BOOKING=1; the Worker has its own switch
 * (EVENT_INSTANT_BOOKING). With either off, the form is the existing personalised quotation request.
 */
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import { instantEventById, type InstantLegKind, type InstantVehicle } from "../../shared/event-instant-booking";

const BASE = resolveWorkerBaseUrl();
export const EVENT_INSTANT_BOOKING_BUILT = process.env.NEXT_PUBLIC_EVENT_INSTANT_BOOKING === "1";
export const isInstantEventId = (id: string | null | undefined) => EVENT_INSTANT_BOOKING_BUILT && instantEventById(id) !== null;

export type InstantLegInput = { address: string; placeId: string; date: string; time: string };
export type InstantLegs = Partial<Record<InstantLegKind, InstantLegInput>>;
export type InstantQuoteView =
  | { mode: "book"; fares: Record<InstantVehicle, { totalGbp: number; legs: Array<{ kind: InstantLegKind; fareGbp: number }> }> }
  | { mode: "unavailable"; message: string; legs: Array<{ kind: InstantLegKind; time: string; available: boolean; alternatives: string[] }> }
  | { mode: "request" };
export type InstantStatus = { enabled: boolean; sevenSeater: string | null; quote?: InstantQuoteView };

/** Null when it can't be reached: the form then stays a quotation request. */
export async function fetchInstantQuote(input: { eventId: string; passengers?: number; legs?: InstantLegs }, signal?: AbortSignal): Promise<InstantStatus | null> {
  try {
    const r = await fetch(`${BASE}/bespoke-quotes/instant-quote`, { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify(input), signal, cache: "no-store" });
    if (!r.ok) return null;
    const d = (await r.json()) as InstantStatus;
    return { enabled: d.enabled === true, sevenSeater: d.sevenSeater ?? null, ...(d.quote ? { quote: d.quote } : {}) };
  } catch {
    return null;
  }
}

export class InstantBookError extends Error {
  constructor(message: string, readonly code: string, readonly errors: Record<string, string>, readonly quote?: InstantQuoteView) {
    super(message);
  }
}

/** The quotation page's own storage: it confirms the payment when the customer comes back from the card page. */
const TOKEN_KEY = "matni-bespoke-quotation-token";
const CHECKOUT_KEY = "matni-bespoke-checkout-id";
const EARLIER_KEY = "matni-event-instant-token";

export async function bookInstant(payload: Record<string, unknown>): Promise<string> {
  let earlier = "";
  try {
    earlier = sessionStorage.getItem(EARLIER_KEY) ?? "";
  } catch {
    /* private mode */
  }
  let r: Response;
  try {
    r = await fetch(`${BASE}/bespoke-quotes/instant-book`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, attemptKey: crypto.randomUUID(), ...(earlier ? { replacesToken: earlier } : {}) }),
      referrerPolicy: "no-referrer",
      cache: "no-store",
    });
  } catch {
    throw new InstantBookError("We couldn't reach our booking system. No payment has been taken. Please check your connection and try again.", "network", {});
  }
  const d = (await r.json().catch(() => ({}))) as { ok?: boolean; token?: string; paymentUrl?: string; checkoutId?: string; error?: string; code?: string; errors?: Record<string, string>; quote?: InstantQuoteView };
  if (!r.ok || !d.ok || !d.paymentUrl || !d.token) {
    throw new InstantBookError(d.error || "Something went wrong. No payment has been taken. Please try again.", d.code ?? "", d.errors ?? {}, d.quote);
  }
  try {
    sessionStorage.setItem(TOKEN_KEY, d.token);
    sessionStorage.setItem(EARLIER_KEY, d.token);
    if (d.checkoutId) sessionStorage.setItem(CHECKOUT_KEY, d.checkoutId);
  } catch {
    /* the payment is still confirmed by Stripe's own message to the server */
  }
  return d.paymentUrl;
}
