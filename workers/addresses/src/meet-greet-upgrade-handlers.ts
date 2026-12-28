import { cardPaymentsConfigured, createHostedCheckout, hostedCheckoutStillOpen, providerKeyFor } from "./payment-provider";
import { configureStripe, isStripeCheckoutId } from "../shared/stripe-payments";
import { ownerAuthorized } from "./driver-auth";
import { airportPickupOffers, buildMeetGreetOfferEmail, meetGreetUpgradePrice, meetGreetCheckoutReference, verifyMeetGreetPayment, MEET_GREET_EMAIL_DELAY_MS, type MeetGreetUpgrade } from "../shared/meet-greet-upgrade";
import { getPaidBookingRecord, listPaidBookingsCreatedSince, updatePaidBookingFields, savePaidBookingRecord } from "./paid-booking-store";
import { loadOwnerPricingOrDefault } from "./owner-pricing-handlers";
import { trySendResendOnlyCustomerEmail, type WorkerEmailEnv } from "./worker-email";
import { sendUpdatedConfirmationFromCanonicalRecord } from "./send-updated-confirmation";
import { createSumUpHostedCheckout, getSumUpCheckout, listSumUpCheckoutsByReference, isDuplicateSumUpCheckoutError, getSuccessfulTransactionCode, getSuccessfulTransactionId } from "../shared/sumup-checkout";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { corsHeaders } from "../shared/google-places";

export type MeetGreetEnv = WorkerEmailEnv & { TRACKING_STORE?: KVNamespace; MEET_GREET_COORDINATOR?: DurableObjectNamespace; SUMUP_API_KEY?: string; SUMUP_MERCHANT_CODE?: string; PAYMENT_PROVIDER?: string; STRIPE_SECRET_KEY?: string; STRIPE_TEST_EMAILS?: string; OWNER_ACCESS_KEY?: string };
const origin = "https://www.myairporttaxini.co.uk";
const validToken = (token: string) => /^[a-f0-9]{64}$/.test(token);
const newToken = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, "0")).join("");
const tokenKey = (token: string) => `meet-greet:token:${token}`;
const checkoutKey = (id: string) => `meet-greet:checkout:${id}`;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" } });

/** Per-booking durable serialization: offers, checkout creation, attachment and retries. */
export class MeetGreetCoordinator {
  constructor(private state: DurableObjectState, private env: MeetGreetEnv) {
    // Durable Objects don't run the Worker fetch handler: set the Stripe key here.
    configureStripe(env);
  }
  async fetch(request: Request): Promise<Response> {
    return this.state.blockConcurrencyWhile(async () => {
      try { return await this.handle(request); } catch (error) { console.error("Meet & Greet action failed", error); return json({ error: "We couldn’t process this upgrade. Please retry or contact us." }, 503); }
    });
  }
  async alarm() {
    await this.state.blockConcurrencyWhile(async () => {
      try {
        await this.offer();
        for (const item of (await this.state.storage.get<MeetGreetUpgrade[]>("offers")) ?? []) {
          if (item.checkoutId && !item.confirmationSentAt) await this.settle(item);
        }
      } catch (error) { console.error("Meet & Greet retry failed", error); }
      const offers = (await this.state.storage.get<MeetGreetUpgrade[]>("offers")) ?? [];
      const reference = await this.state.storage.get<string>("reference");
      const booking = reference && this.env.TRACKING_STORE ? await getPaidBookingRecord(this.env.TRACKING_STORE, reference) : null;
      const pricing = await loadOwnerPricingOrDefault(this.env);
      const eligible = booking ? airportPickupOffers(booking, pricing) : [];
      for (const item of offers) {
        if (!item.offeredAt && !item.checkoutId && !(item.manual && booking ? airportPickupOffers(booking, pricing, new Date(), false, true) : eligible).some(x => x.leg === item.leg && x.airportCode === item.airport)) {
          item.closedReason = "This Meet & Greet upgrade is no longer available."; await this.save(item);
        }
      }
      if (offers.some(x => x.checkoutId && !x.confirmationSentAt && !x.closedReason) || offers.some(x => !x.offeredAt && !x.paidAt && !x.closedReason)) {
        await this.state.storage.setAlarm(Date.now() + 5 * 60_000);
      }
    });
  }
  private async save(item: MeetGreetUpgrade) {
    const items = (await this.state.storage.get<MeetGreetUpgrade[]>("offers")) ?? [];
    await this.state.storage.put("offers", [...items.filter(x => x.token !== item.token), item]);
  }
  private async handle(request: Request): Promise<Response> {
    const body = await request.json() as { action: string; paymentReference?: string; token?: string; fallback?: boolean; apiOrigin?: string; leg?: "outbound" | "return" };
    if (body.action === "queue" && body.paymentReference) {
      if (!await this.state.storage.get("reference")) {
        await this.state.storage.put("reference", body.paymentReference);
        const booking = this.env.TRACKING_STORE ? await getPaidBookingRecord(this.env.TRACKING_STORE, body.paymentReference) : null;
        const dueAt = body.fallback && booking ? Date.parse(booking.createdAt) + MEET_GREET_EMAIL_DELAY_MS : Date.now() + MEET_GREET_EMAIL_DELAY_MS;
        await this.state.storage.put("dueAt", dueAt);
        await this.state.storage.setAlarm(Math.max(Date.now() + 1000, dueAt));
      }
      return json({ ok: true });
    }
    if (body.action === "send-now" && body.paymentReference && body.leg) {
      await this.state.storage.put("reference", body.paymentReference);
      const result = await this.offer(body.leg);
      return result.sent || result.alreadySent ? json({ ok: true, ...result }) : json({ error: "Meet & Greet is not available for this collection, is already included, or could not be emailed." }, 409);
    }
    const item = ((await this.state.storage.get<MeetGreetUpgrade[]>("offers")) ?? []).find(x => x.token === body.token);
    if (!item) return json({ error: "This upgrade link is unavailable." }, 404);
    if (body.action === "confirm" || (body.action === "status" && item.checkoutId)) await this.settle(item);
    if (body.action === "confirm") return json({ ok: true, paid: !!item.paidAt });
    const booking = this.env.TRACKING_STORE ? await getPaidBookingRecord(this.env.TRACKING_STORE, item.paymentReference) : null;
    if (item.paidAt) return json({ state: "paid", bookingReference: item.customerReference, airport: item.airport, amount: item.amount, leg: item.leg, confirmationSent: !!item.confirmationSentAt, ...(item.closedReason ? { warning: item.closedReason } : {}) });
    if (item.closedReason) return json({ error: item.closedReason }, 410);
    const pricing = await loadOwnerPricingOrDefault(this.env);
    const eligible = booking && airportPickupOffers(booking, pricing, new Date(), false, item.manual === true).some(x => x.leg === item.leg && x.airportCode === item.airport) &&
      item.pickupDate === (item.leg === "return" ? booking.returnDate : booking.tripDate) && item.pickupTime === (item.leg === "return" ? booking.returnTime : booking.tripTime) &&
      item.pickupLabel === (item.leg === "return" ? booking.dropoffLabel : booking.pickupLabel);
    if (!eligible) return json({ error: "This Meet & Greet upgrade is no longer available. Please contact us if you’d like Meet & Greet." }, 410);
    if (body.action === "checkout") {
      if (!this.env.TRACKING_STORE || !cardPaymentsConfigured(this.env, booking?.customerEmail ?? null)) return json({ error: "Online payment is unavailable." }, 503);
      // A Stripe payment page expires after 23 hours: start a fresh one if needed.
      if (item.checkoutId && !item.paidAt && isStripeCheckoutId(item.checkoutId) && !(await hostedCheckoutStillOpen(item.checkoutId))) {
        item.checkoutId = undefined; item.paymentUrl = undefined;
        await this.save(item);
      }
      if (!item.checkoutId) {
        item.checkoutReference = meetGreetCheckoutReference(item);
        await this.save(item); // stable reference saved before network call
        let checkout;
        try {
          checkout = await createHostedCheckout(this.env, {
            amount: item.amount, description: `${item.customerReference} — Meet & Greet ${item.airport} ${item.leg} collection`, checkoutReference: item.checkoutReference,
            redirectUrl: `${origin}/meet-and-greet/?t=${item.token}`, returnUrl: `${body.apiOrigin}/payments/webhook`,
          }, { customerEmail: booking?.customerEmail ?? null, siteOrigin: origin });
        } catch (error) {
          if (!isDuplicateSumUpCheckoutError(error)) throw error;
          const rows = await listSumUpCheckoutsByReference(this.env.SUMUP_API_KEY ?? "", item.checkoutReference);
          const found = rows.find(x => x.checkout_reference === item.checkoutReference && x.amount === item.amount && x.currency === "GBP");
          if (!found) throw error;
          checkout = { checkoutId: found.id, paymentUrl: found.hosted_checkout_url ?? "", checkoutReference: item.checkoutReference };
        }
        item.checkoutId = checkout.checkoutId; item.paymentUrl = checkout.paymentUrl;
        await this.save(item);
        await this.env.TRACKING_STORE.put(checkoutKey(item.checkoutId), JSON.stringify({ reference: item.paymentReference, token: item.token }), { expirationTtl: 31536000 });
        await this.state.storage.setAlarm(Date.now() + 60_000);
      }
      await this.settle(item);
      if (item.paidAt) return json({ state: "paid", bookingReference: item.customerReference });
      if (item.closedReason) return json({ error: item.closedReason }, 410);
      if (!item.paymentUrl) return json({ error: "This payment link has expired. Please contact us." }, 410);
      return json({ paymentUrl: item.paymentUrl });
    }
    return json({ state: "open", bookingReference: item.customerReference, airport: item.airport, amount: item.amount, leg: item.leg, pickupDate: item.pickupDate, pickupTime: item.pickupTime, pickupLabel: item.pickupLabel, dropoffLabel: item.dropoffLabel });
  }
  private async offer(manualLeg?: "outbound" | "return") {
    let sent = 0; let alreadySent = 0;
    const reference = await this.state.storage.get<string>("reference");
    const dueAt = await this.state.storage.get<number>("dueAt");
    if (!reference || !this.env.TRACKING_STORE || (!manualLeg && dueAt && Date.now() < dueAt)) return { sent, alreadySent };
    const booking = await getPaidBookingRecord(this.env.TRACKING_STORE, reference);
    if (!booking) return { sent, alreadySent };
    const pricing = await loadOwnerPricingOrDefault(this.env);
    for (const { leg, airportCode } of airportPickupOffers(booking, pricing, new Date(), !manualLeg, !!manualLeg)) {
      if (manualLeg && leg !== manualLeg) continue;
      let item = ((await this.state.storage.get<MeetGreetUpgrade[]>("offers")) ?? []).find(x => x.leg === leg);
      if (item?.offeredAt || item?.paidAt) { alreadySent++; continue; }
      if (item?.closedReason) continue;
      // Dashboard price, charged on top of the standard fare (owner, 25 Dec 2026). A credit applies only while terminal access is optional.
      const price = meetGreetUpgradePrice(booking, leg, airportCode, pricing);
      item ??= { token: newToken(), paymentReference: reference, customerReference: booking.customerReference!, airport: airportCode, leg,
        amount: price.amount, ...(price.terminalAccessCreditGbp > 0 ? { terminalAccessCreditGbp: price.terminalAccessCreditGbp } : {}),
        pickupDate: leg === "return" ? booking.returnDate! : booking.tripDate,
        pickupTime: leg === "return" ? booking.returnTime! : booking.tripTime, pickupLabel: leg === "return" ? booking.dropoffLabel : booking.pickupLabel,
        dropoffLabel: leg === "return" ? booking.pickupLabel : booking.dropoffLabel };
      if (manualLeg) item.manual = true;
      await this.save(item);
      await this.env.TRACKING_STORE.put(tokenKey(item.token), reference, { expirationTtl: 31536000 });
      const mail = buildMeetGreetOfferEmail(item, booking.customerName);
      const result = await trySendResendOnlyCustomerEmail(this.env, { idempotencyKey: `meet-greet-offer-${item.token}`, to: booking.customerEmail, toName: booking.customerName, subject: mail.subject, body: mail.text, htmlBody: mail.html });
      if (result.sent) { sent++; item.offeredAt = new Date().toISOString(); await this.save(item); }
      else if (manualLeg) throw new Error("Meet & Greet email delivery failed");
    }
    return { sent, alreadySent };
  }
  private async settle(item: MeetGreetUpgrade) {
    const providerKey = providerKeyFor(this.env, item.checkoutId);
    if (!item.checkoutId || !providerKey || !this.env.TRACKING_STORE) return;
    const checkout = await getSumUpCheckout(providerKey, item.checkoutId);
    if (!verifyMeetGreetPayment(item, checkout)) {
      if (checkout.status === "PAID") throw new Error("Meet & Greet payment proof mismatch");
      const pickupAt = parseLondonLocalDateTime(item.pickupDate, item.pickupTime);
      if (["FAILED", "EXPIRED", "CANCELLED"].includes(checkout.status ?? "") || !pickupAt || pickupAt.getTime() <= Date.now()) {
        item.closedReason = "This payment link is no longer available. Please contact us."; await this.save(item);
      }
      return;
    }
    item.paidAt ??= new Date().toISOString();
    item.transactionCode = getSuccessfulTransactionCode(checkout); item.transactionId = getSuccessfulTransactionId(checkout);
    await this.save(item); // money evidence before attachment or email
    let booking = await getPaidBookingRecord(this.env.TRACKING_STORE, item.paymentReference);
    if (!booking) throw new Error("Original booking missing after upgrade payment");
    const alreadyAttached = booking.meetGreetUpgrades?.some(x => x.checkoutId === item.checkoutId);
    if (!alreadyAttached) {
      const collectionAt = parseLondonLocalDateTime(item.leg === "return" ? booking.returnDate ?? "" : booking.tripDate, item.leg === "return" ? booking.returnTime ?? "" : booking.tripTime);
      const cancelled = !collectionAt || collectionAt.getTime() <= Date.now() || booking.operationalStatus === "cancelled" || ["cancelled", "refunded"].includes(booking.status) || booking.cancelledLegs?.includes(item.leg);
      const upgrades = [...(booking.meetGreetUpgrades ?? []), { ...item, attachedAt: new Date().toISOString() }];
      const sum = (booking.additionalPayments ?? []).reduce((n, x) => n + x.amount, 0);
      const original = booking.originalAmount ?? booking.amount - sum;
      const payments = [...(booking.additionalPayments ?? []), { amount: item.amount, checkoutId: item.checkoutId, paymentReference: item.checkoutReference!, amendmentId: `meet-greet-${item.token}`, paidAt: item.paidAt, transactionCode: item.transactionCode, transactionId: item.transactionId }];
      const patch = { meetGreetUpgrades: upgrades, additionalPayments: payments, originalAmount: original,
        amountPaidLabel: `£${(original + sum + item.amount).toFixed(2)}`, amount: booking.amount + item.amount,
        totalFare: (booking.totalFare ?? booking.amount) + item.amount, onlineAmountPaid: (booking.onlineAmountPaid ?? original + sum) + item.amount,
        ...(!cancelled ? (item.leg === "return" ? { returnAirportAccessOption: "meet-greet" as const } : { outboundAirportAccessOption: "meet-greet" as const, airportAccessOption: "meet-greet" as const }) : {}),
        ...(cancelled ? { refundDueAmount: (booking.refundDueAmount ?? 0) + item.amount, refundDueReason: "Meet & Greet paid for a cancelled or elapsed collection" } : {}) };
      if (cancelled) { booking = { ...booking, ...patch }; await savePaidBookingRecord(this.env.TRACKING_STORE, booking); }
      else booking = await updatePaidBookingFields(this.env.TRACKING_STORE, item.paymentReference, patch, { changedBy: "System" });
      if (!booking) throw new Error("Booking changed during attachment; retry reconciliation");
    }
    item.attachedAt ??= new Date().toISOString(); await this.save(item);
    if (booking.refundDueReason === "Meet & Greet paid for a cancelled or elapsed collection" || booking.operationalStatus === "cancelled" || ["cancelled", "refunded"].includes(booking.status) || booking.cancelledLegs?.includes(item.leg)) {
      item.closedReason = "Your payment is recorded, but the collection is cancelled or has passed. Please contact us for a refund review."; await this.save(item); return;
    }
    if (!item.confirmationSentAt) {
      const result = await sendUpdatedConfirmationFromCanonicalRecord({ env: this.env, record: booking, amendmentId: `meet-greet-${item.token}`, persistStatus: true,
        whatChanged: [`Meet & Greet selected for your ${item.airport} ${item.leg === "return" ? "return " : ""}collection`, `Upgrade payment received: £${item.amount.toFixed(2)} — booking ${item.customerReference}`] });
      if (result.sent) item.confirmationSentAt = new Date().toISOString(); else item.confirmationError = result.error;
      await this.save(item);
    }
  }
}
async function callCoordinator(env: MeetGreetEnv, reference: string, body: unknown) {
  if (!env.MEET_GREET_COORDINATOR) return json({ error: "Meet & Greet upgrades are unavailable." }, 503);
  return env.MEET_GREET_COORDINATOR.get(env.MEET_GREET_COORDINATOR.idFromName(reference)).fetch("https://meet-greet.internal/action", { method: "POST", body: JSON.stringify(body) });
}
export async function queueMeetGreetEmail(env: MeetGreetEnv, paymentReference: string, fallback = false) {
  if (!env.MEET_GREET_COORDINATOR || !env.TRACKING_STORE) return;
  const booking = await getPaidBookingRecord(env.TRACKING_STORE, paymentReference);
  const pricing = await loadOwnerPricingOrDefault(env);
  if (!booking || !airportPickupOffers(booking, pricing, new Date(), false).length) return;
  const result = await callCoordinator(env, paymentReference, { action: "queue", paymentReference, fallback });
  if (!result.ok) throw new Error("Could not queue Meet & Greet email");
}
export async function recoverMeetGreetEmails(env: MeetGreetEnv) {
  if (!env.TRACKING_STORE || !env.MEET_GREET_COORDINATOR) return;
  const pricing = await loadOwnerPricingOrDefault(env);
  if (!Object.values(pricing.meetGreetEmail?.enabled ?? {}).some(Boolean)) return;
  const since = new Date(Date.now() - 2 * 86400_000).toISOString().slice(0, 10);
  for (const booking of await listPaidBookingsCreatedSince(env.TRACKING_STORE, since)) {
    if (airportPickupOffers(booking, pricing).length) await queueMeetGreetEmail(env, booking.paymentReference, true);
  }
}
export async function handleMeetGreetUpgrade(request: Request, env: MeetGreetEnv, requestOrigin: string | null) {
  const url = new URL(request.url); const action = url.pathname.split("/").pop()!;
  if (!["status", "checkout", "confirm"].includes(action) || (action === "status" ? request.method !== "GET" : request.method !== "POST")) return json({ error: "Method not allowed" }, 405);
  const body = request.method === "GET" ? { token: url.searchParams.get("t") } : await request.json().catch(() => ({})) as { token?: string };
  const token = String(body.token ?? "");
  const reference = validToken(token) && env.TRACKING_STORE ? await env.TRACKING_STORE.get(tokenKey(token)) : null;
  const response = reference ? await callCoordinator(env, reference, { action, token, apiOrigin: new URL(request.url).origin }) : json({ error: "This upgrade link is unavailable." }, 404);
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders(requestOrigin))) headers.set(key, value);
  return new Response(response.body, { status: response.status, headers });
}
export async function confirmMeetGreetWebhook(env: MeetGreetEnv, checkoutId: string): Promise<"missing" | "done" | "retry"> {
  const link = env.TRACKING_STORE ? await env.TRACKING_STORE.get<{ reference: string; token: string }>(checkoutKey(checkoutId), "json") : null;
  if (!link) return "missing";
  const response = await callCoordinator(env, link.reference, { action: "confirm", token: link.token });
  return response.ok ? "done" : "retry";
}

/** Owner-only immediate invitation; automatic email switches govern scheduled sends only. */
export async function handleOwnerSendMeetGreetEmail(request: Request, env: MeetGreetEnv, requestOrigin: string | null) {
  const respond = (body: unknown, status: number) => {
    const response = json(body, status); const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(corsHeaders(requestOrigin))) headers.set(key, value);
    return new Response(response.body, { status, headers });
  };
  if (!ownerAuthorized(request, env)) return respond({ error: "Unauthorized" }, 401);
  if (request.method !== "POST") return respond({ error: "Method not allowed" }, 405);
  const body = await request.json().catch(() => null) as { paymentReference?: string; leg?: string } | null;
  if (!body?.paymentReference || !["outbound", "return"].includes(body.leg ?? "")) return respond({ error: "Booking reference and collection leg are required." }, 400);
  const result = await callCoordinator(env, body.paymentReference, { action: "send-now", paymentReference: body.paymentReference, leg: body.leg });
  const payload = await result.json(); return respond(payload, result.status);
}
