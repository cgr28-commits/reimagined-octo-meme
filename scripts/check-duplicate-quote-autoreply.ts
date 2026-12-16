/**
 * Owner approval 16 Dec 2026: (1) a quotation is emailed once per quotation, (2) no automatic
 * "Thank you" reply to sales pitches, automatic mail, bounces or out-of-office replies, while genuine
 * customer enquiries are still acknowledged and unclear emails are kept for the owner to review.
 *
 * Fictional customers and addresses only (example.com / example.org). Nothing real is sent.
 * Run: npx tsx scripts/check-duplicate-quote-autoreply.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyBespokeQuoteAction,
  bespokeQuoteFingerprint,
  bespokeQuotedTermsFingerprint,
  createBespokeQuoteRecord,
  generateBespokeQuoteReference,
  isIdenticalBespokeReissue,
  validateBespokeQuoteRequest,
  type BespokeQuoteAction,
  type BespokeQuoteRecord,
} from "../shared/bespoke-quote";
import { a2aBookingFingerprint, a2aQuoteRefKey, isIdenticalOpenA2aApproval } from "../shared/a2a-personalised-quote";
import { decideInboundAcknowledgement, type InboundEmailFacts } from "../shared/inbound-email-guard";
import type { PaidBookingDetails } from "../shared/booking-notifications";
import { createA2aQuoteRequest, handleOwnerApproveA2aQuote, type A2aApproveDeps } from "../workers/addresses/src/a2a-quote-handlers";
import { getA2aQuoteByReference } from "../workers/addresses/src/a2a-quote-store";
import { getPendingCheckout } from "../workers/addresses/src/pending-checkout-store";
import { claimConfirmationResendWindow, CONFIRMATION_RESEND_WINDOW_SECONDS } from "../workers/addresses/src/confirmation-resend-window";
import { fakeQuoteLeadCoordinatorNamespace } from "./fake-quote-lead-coordinator";

function read(rel: string): string {
  return readFileSync(join(process.cwd(), rel), "utf8");
}
function ok(label: string): void {
  console.log(`OK  ${label}`);
}

const now = new Date();
function isoDate(daysAhead: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(now.getTime() + daysAhead * 86_400_000));
}

async function quotedEvent(): Promise<BespokeQuoteRecord> {
  const input = {
    category: "event",
    customerName: "Test Customer",
    customerEmail: "test.customer@example.com",
    customerPhone: "07700 900111",
    pickupAddress: "1 Example Road, Lisburn BT27 4AA",
    destinationAddress: "Down Royal Racecourse, Maze, Lisburn BT27 5RW",
    date: isoDate(20),
    time: "09:30",
    returnJourney: true,
    returnDate: isoDate(20),
    returnTime: "16:00",
    passengers: 4,
    eventTitle: "Example Race Day",
    eventDate: isoDate(20),
    eventVenue: "Down Royal Racecourse",
    termsAccepted: true,
    privacyAcknowledged: true,
    termsVersion: "2026-10",
  };
  const v = validateBespokeQuoteRequest(input, now);
  if (!v.ok) throw new Error(JSON.stringify(v.errors));
  let r = createBespokeQuoteRecord({ reference: generateBespokeQuoteReference(now), request: v.value, fingerprint: await bespokeQuoteFingerprint(v.value), now });
  r = step(r, { type: "owner_start_review" });
  r = step(r, { type: "owner_update_availability", availability: "available" });
  return step(r, { type: "owner_issue_quote", amountGbp: 90, validityHours: 24, customerMessage: "Boxing Day pricing.", tokenHash: "a".repeat(64) });
}
function step(r: BespokeQuoteRecord, action: BespokeQuoteAction, at = now): BespokeQuoteRecord {
  const res = applyBespokeQuoteAction(r, action, at);
  if (!res.ok) throw new Error(`${action.type}: ${res.error}`);
  return res.record;
}
function attempt(r: BespokeQuoteRecord, action: BespokeQuoteAction, at = now) {
  return applyBespokeQuoteAction(r, action, at);
}
const issue = (amountGbp: number, customerMessage: string, extra: Partial<Extract<BespokeQuoteAction, { type: "owner_issue_quote" }>> = {}): BespokeQuoteAction => ({
  type: "owner_issue_quote",
  amountGbp,
  validityHours: 24,
  customerMessage,
  tokenHash: "b".repeat(64),
  ...extra,
});

function email(overrides: Partial<InboundEmailFacts>): InboundEmailFacts {
  return {
    from: "Test Customer <test.customer@example.com>",
    subject: "Taxi enquiry",
    headers: {},
    bodyText: "",
    threadAcknowledged: false,
    senderAcknowledgedRecently: false,
    ...overrides,
  };
}


// ---------------------------------------------------------------------------
// D2 (PR #1207 review, point 1): real concurrent approvals against the real handler, the real
// Durable Object claim and a slow fake payment provider. Fictional customer; nothing is sent.
// ---------------------------------------------------------------------------
async function approvalRaces(): Promise<void> {
  const data = new Map<string, string>();
  const pause = () => new Promise((r) => setTimeout(r, Math.random() * 4));
  // Failure injection: the next save to a matching key throws once.
  let failPut: ((key: string) => boolean) | null = null;
  let failGet: ((key: string) => boolean) | null = null;
  const store = {
    async get(key: string, mode?: string) {
      await pause();
      if (failGet?.(key)) {
        failGet = null;
        throw new Error("injected storage read failure");
      }
      const v = data.get(key);
      return v == null ? null : mode === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) {
      await pause();
      if (failPut?.(key)) {
        failPut = null;
        throw new Error(`injected storage failure (${key.split(":")[0]})`);
      }
      data.set(key, value);
    },
    async delete(key: string) {
      data.delete(key);
    },
    async list() {
      return { keys: [], list_complete: true };
    },
  } as unknown as KVNamespace;
  const env = {
    TRACKING_STORE: store,
    QUOTE_LEAD_COORDINATOR: fakeQuoteLeadCoordinatorNamespace({ delayMs: 3 }),
    OWNER_ACCESS_KEY: "test-owner",
    SUMUP_API_KEY: "test-key",
    SUMUP_MERCHANT_CODE: "test-merchant",
    PUBLIC_SITE_ORIGIN: "https://www.myairporttaxini.co.uk",
  };
  const checkouts: string[] = [];
  const emails: Array<{ payUrl: string; key?: string }> = [];
  const expired: string[] = [];
  const paidPages = new Set<string>();
  let expiryFailsFor: string | null = null;
  const deps: A2aApproveDeps = {
    expireCheckout: async (id) => {
      if (id === expiryFailsFor) throw new Error("provider unreachable");
      expired.push(id);
    },
    // The provider's own status: a page reads "closed" only once it has really been expired.
    checkoutStatus: async (id) => (paidPages.has(id) ? "paid" : expired.includes(id) ? "closed" : "open"),
    // A slow provider: plenty of time for a second request to arrive mid-approval.
    createCheckout: async (_env, req) => {
      await new Promise((r) => setTimeout(r, 60));
      const id = `co_test_${checkouts.length + 1}`;
      checkouts.push(id);
      return { checkoutId: id, checkoutReference: req.checkoutReference, paymentUrl: `https://pay.example/${id}` };
    },
    sendPaymentEmail: async (_env, _record, payUrl, opts) => {
      await pause();
      emails.push({ payUrl, ...(opts?.approvalKey ? { key: opts.approvalKey } : {}) });
      return { sent: true, provider: "test" };
    },
  };
  // A journey with no flight blockers (address to address) and reservations enforcement off.
  const booking = {
    customerName: "Test Customer",
    customerEmail: "test.customer@example.com",
    mobileNumber: "07700900123",
    pickupLabel: "Belfast City Hall, Belfast BT1 5GS",
    dropoffLabel: "1 Example Road, Lisburn BT27 4AA",
    tripLabel: "Address to address",
    tripDate: isoDate(10),
    tripTime: "12:00",
    returnDate: isoDate(12),
    returnTime: "12:00",
    returnJourney: false,
    flightNumber: "",
    passengers: 6,
    suitcases: 2,
    vehicle: "Minibus (5–7 passengers)",
    isAirportTrip: false,
    isFromAirport: false,
    amount: 0,
  } as unknown as PaidBookingDetails;
  const created = await createA2aQuoteRequest({ store, booking });
  const approve = (body: Record<string, unknown>) =>
    handleOwnerApproveA2aQuote(new Request("https://worker.example/owner/a2a-quotes/approve", { headers: { "X-Owner-Key": "test-owner" } }), env as never, { reference: created.reference, validityMinutes: 60, ...body }, deps);

  // Five simultaneous presses of the same approval.
  const results = await Promise.all([1, 2, 3, 4, 5].map((n) => approve({ quotedPrice: 95, requestId: `press-${n}` })));
  const winners = results.filter((r) => "ok" in r);
  const refused = results.filter((r) => "error" in r) as Array<{ code?: string; status: number }>;
  assert.equal(winners.length, 1, `exactly one approval runs (${JSON.stringify(results)})`);
  assert.equal(checkouts.length, 1, "exactly one payment page");
  assert.equal(emails.length, 1, "exactly one email");
  assert.ok(refused.every((r) => r.status === 409 && (r.code === "approval_in_progress" || r.code === "identical_quote_open")), JSON.stringify(refused));
  const saved = await getA2aQuoteByReference(store, created.reference);
  assert.equal(saved?.checkoutId, checkouts[0], "stored checkout is the one created");
  assert.equal(saved?.paymentUrl, emails[0].payUrl, "stored link is the link that was emailed");
  assert.equal(saved?.paymentLinkEmailPayUrl, emails[0].payUrl);
  assert.ok(await getPendingCheckout(store, checkouts[0]), "the emailed checkout is the saved, payable one");
  ok("5 simultaneous approvals → 1 payment page, 1 email; the stored link is the emailed link");

  // A retry after it finished (e.g. a network retry of the same press).
  const retry = await approve({ quotedPrice: 95, requestId: "press-1" });
  assert.equal(checkouts.length, 1, "retry creates no payment page");
  assert.equal(emails.length, 1, "retry sends nothing");
  assert.ok("ok" in retry || (retry as { code?: string }).code === "identical_quote_open", JSON.stringify(retry));
  if ("ok" in retry) assert.equal(retry.payUrl, emails[0].payUrl, "a replayed retry returns the same link");
  ok("retry after the approval finished → no new payment page, no second email");

  // Explicit, confirmed re-send of the identical quote: exactly one more, even if pressed twice at once.
  const again = await Promise.all([approve({ quotedPrice: 95, confirmIdenticalReissue: true, requestId: "again-1" }), approve({ quotedPrice: 95, confirmIdenticalReissue: true, requestId: "again-1" })]);
  assert.equal(again.filter((r) => "ok" in r).length >= 1, true);
  assert.equal(checkouts.length, 2, "one new payment page for the confirmed re-send");
  assert.equal(emails.length, 2, "one new email for the confirmed re-send");
  const afterAgain = await getA2aQuoteByReference(store, created.reference);
  assert.equal(afterAgain?.paymentUrl, emails[1].payUrl, "stored link matches the newest email");
  ok("confirmed identical re-send (pressed twice) → exactly one more payment page and email, links consistent");

  // A revised price is a new quote.
  const revised = await approve({ quotedPrice: 99, requestId: "rev-1" });
  assert.ok("ok" in revised, JSON.stringify(revised));
  assert.equal(checkouts.length, 3);
  assert.equal(emails.length, 3);
  ok("revised price → a new quote is sent");

  // A provider failure releases the claim so the owner can simply retry.
  const failing: A2aApproveDeps = { ...deps, createCheckout: async () => { throw new Error("provider down"); } };
  const failed = await handleOwnerApproveA2aQuote(new Request("https://worker.example/owner/a2a-quotes/approve", { headers: { "X-Owner-Key": "test-owner" } }), env as never, { reference: created.reference, validityMinutes: 60, quotedPrice: 101, requestId: "f-1" }, failing);
  assert.ok("error" in failed && failed.status === 502);
  const afterFailure = await approve({ quotedPrice: 101, requestId: "f-2" });
  assert.ok("ok" in afterFailure, JSON.stringify(afterFailure));
  assert.equal(emails.length, 4);
  ok("payment provider failure → nothing sent, claim released, the retry works");

  // Second review (11:29): partial failures. Each case: a failure part-way, then a retry of the same approval.
  // Always: exactly one payment page and one delivered email, and the stored link is the delivered link.
  const tryApprove = async (body: Record<string, unknown>, d: A2aApproveDeps = deps, e: typeof env = env) => {
    try {
      return await handleOwnerApproveA2aQuote(new Request("https://worker.example/owner/a2a-quotes/approve", { headers: { "X-Owner-Key": "test-owner" } }), e as never, { reference: created.reference, validityMinutes: 60, ...body }, d);
    } catch (error) {
      return { thrown: error instanceof Error ? error.message : String(error) };
    }
  };
  const consistent = async (label: string, checkoutsBefore: number, emailsBefore: number, emailsExpected = 1) => {
    assert.equal(checkouts.length, checkoutsBefore + 1, `${label}: exactly one payment page`);
    assert.equal(emails.length, emailsBefore + emailsExpected, `${label}: email count`);
    const stored = await getA2aQuoteByReference(store, created.reference);
    const delivered = emails[emails.length - 1].payUrl;
    assert.equal(delivered, `https://pay.example/${checkouts[checkouts.length - 1]}`, `${label}: the email carries the one payment page`);
    assert.equal(stored?.checkoutId, checkouts[checkouts.length - 1], `${label}: stored checkout is that page`);
    assert.equal(stored?.paymentUrl, delivered, `${label}: stored link = delivered link`);
    assert.equal(stored?.paymentLinkEmailPayUrl, delivered, `${label}: recorded email link = delivered link`);
    assert.ok(await getPendingCheckout(store, checkouts[checkouts.length - 1]), `${label}: the page is saved and payable`);
  };

  // (a) The provider made the page, then saving it failed: nothing was sent. The retry uses the SAME page.
  let c0 = checkouts.length;
  let e0 = emails.length;
  failPut = (key) => key.startsWith("pending-checkout:");
  const a1 = await tryApprove({ quotedPrice: 102, requestId: "a-1" });
  assert.ok("thrown" in a1, JSON.stringify(a1));
  assert.equal(emails.length, e0, "(a) nothing sent before the failure");
  const a2 = await tryApprove({ quotedPrice: 102, requestId: "a-2" });
  assert.ok("ok" in a2, JSON.stringify(a2));
  await consistent("(a)", c0, e0);
  ok("failure after the payment page was made, before sending → retry reuses that page; 1 page, 1 email, links match");

  // (b) The email was delivered, then the final save of the quote failed. The retry sends nothing more.
  c0 = checkouts.length;
  e0 = emails.length;
  failPut = (key) => key === a2aQuoteRefKey(created.reference);
  const b1 = await tryApprove({ quotedPrice: 103, requestId: "b-1" });
  assert.ok("thrown" in b1, JSON.stringify(b1));
  assert.equal(emails.length, e0 + 1, "(b) the email went before the failure");
  const b2 = await tryApprove({ quotedPrice: 103, requestId: "b-2" });
  assert.ok("ok" in b2 && b2.payUrl === emails[emails.length - 1].payUrl, JSON.stringify(b2));
  await consistent("(b)", c0, e0);
  const b3 = await tryApprove({ quotedPrice: 103, requestId: "b-3" });
  assert.ok("ok" in b3 || (b3 as { code?: string }).code === "identical_quote_open", JSON.stringify(b3));
  assert.equal(emails.length, e0 + 1, "(b) a further retry sends nothing");
  ok("failure after the email was delivered, before the final save → retry sends nothing more; stored link = delivered link");

  // (c) The email call failed after the provider may have delivered it. The retry uses the same page and the
  // same email key (the email service drops a repeat with that key), so the customer can only ever get one link.
  c0 = checkouts.length;
  e0 = emails.length;
  let throwOnce = true;
  const flaky: A2aApproveDeps = {
    ...deps,
    sendPaymentEmail: async (_e, _r, payUrl, opts) => {
      emails.push({ payUrl, ...(opts?.approvalKey ? { key: opts.approvalKey } : {}) });
      if (throwOnce) {
        throwOnce = false;
        throw new Error("timeout after delivery");
      }
      return { sent: true, provider: "test" };
    },
  };
  const f1 = await tryApprove({ quotedPrice: 104, requestId: "c-1" }, flaky);
  assert.ok("thrown" in f1, JSON.stringify(f1));
  const f2 = await tryApprove({ quotedPrice: 104, requestId: "c-2" }, flaky);
  assert.ok("ok" in f2, JSON.stringify(f2));
  assert.equal(emails[emails.length - 2].payUrl, emails[emails.length - 1].payUrl, "(c) both attempts carry the same link");
  assert.equal(emails[emails.length - 2].key, emails[emails.length - 1].key, "(c) both attempts carry the same email key");
  await consistent("(c)", c0, e0, 2);
  ok("email call failed after possible delivery → retry: same page, same link, same email key (one email reaches the customer)");

  // (d) The page was made but its progress could not be recorded: stop before sending anything.
  // That page was never emailed; the retry makes a fresh one, and only that one is ever sent.
  c0 = checkouts.length;
  e0 = emails.length;
  let failProgress = true;
  const realNs = env.QUOTE_LEAD_COORDINATOR as unknown as { idFromName(n: string): unknown; get(id: unknown): { fetch(u: string, i?: RequestInit): Promise<Response> } };
  const flakyNs = {
    idFromName: (n: string) => realNs.idFromName(n),
    get: (id: unknown) => ({
      fetch: async (url: string, init?: RequestInit) => {
        if (failProgress && url.endsWith("/approval-progress")) {
          failProgress = false;
          return new Response("unavailable", { status: 503 });
        }
        return realNs.get(id).fetch(url, init);
      },
    }),
  };
  const d1 = await tryApprove({ quotedPrice: 105, requestId: "d-1" }, deps, { ...env, QUOTE_LEAD_COORDINATOR: flakyNs as never });
  assert.ok("thrown" in d1, JSON.stringify(d1));
  assert.equal(emails.length, e0, "(d) nothing sent when progress could not be recorded");
  const d2 = await tryApprove({ quotedPrice: 105, requestId: "d-2" });
  assert.ok("ok" in d2, JSON.stringify(d2));
  assert.equal(checkouts.length, c0 + 2, "(d) the unsent page is abandoned, one fresh page made");
  assert.equal(emails.length, e0 + 1, "(d) exactly one email");
  const storedD = await getA2aQuoteByReference(store, created.reference);
  assert.equal(storedD?.paymentUrl, emails[emails.length - 1].payUrl, "(d) stored link = delivered link");
  assert.notEqual(emails[emails.length - 1].payUrl, `https://pay.example/${checkouts[c0]}`, "(d) the unrecorded page was never sent");
  assert.ok(expired.includes(checkouts[c0]), "(d) the unsent page is cancelled at once, so it can never be paid");
  ok("progress could not be recorded → stop before sending; the unsent page is cancelled; the retry sends one link and stores that link");

  // (e) One-minute validity. The page was made, saving it failed, nothing was sent, and the owner retries after
  // the quote has expired. Refused clearly; nothing sent; the unsent page cancelled; the next press is a fresh quote.
  const minutesAgo = (m: number): A2aApproveDeps => ({ ...deps, now: () => new Date(Date.now() - m * 60_000) });
  c0 = checkouts.length;
  e0 = emails.length;
  failPut = (key) => key.startsWith("pending-checkout:");
  const x1 = await tryApprove({ quotedPrice: 106, validityMinutes: 1, requestId: "e-1" }, minutesAgo(3));
  assert.ok("thrown" in x1, JSON.stringify(x1));
  const x2 = await tryApprove({ quotedPrice: 106, validityMinutes: 1, requestId: "e-2" });
  assert.ok("error" in x2 && x2.status === 409 && x2.code === "quote_expired_before_send", JSON.stringify(x2));
  assert.match((x2 as { error: string }).error, /Nothing was sent/);
  assert.equal(emails.length, e0, "(e) an expired quote is never emailed");
  assert.ok(expired.includes(checkouts[c0]), "(e) the unsent payment page is cancelled");
  const x3 = await tryApprove({ quotedPrice: 106, validityMinutes: 1, requestId: "e-3" });
  assert.ok("ok" in x3, JSON.stringify(x3));
  assert.equal(checkouts.length, c0 + 2, "(e) the fresh quote has its own new page");
  assert.equal(emails.length, e0 + 1, "(e) one email, for the fresh quote");
  const storedE = await getA2aQuoteByReference(store, created.reference);
  assert.equal(storedE?.paymentUrl, emails[emails.length - 1].payUrl, "(e) stored link = delivered link");
  assert.ok(Date.parse(storedE?.quoteExpiresAt ?? "") > Date.now(), "(e) the fresh quote is valid from now");
  ok("expired before sending → retry refused clearly, nothing sent, unsent page cancelled; the next press sends a fresh quote");

  // (f) One-minute validity. The email WAS delivered, the final save failed, and the owner retries after expiry.
  // Nothing more is sent; the saved quote is reconciled to exactly what the customer received; a fresh quote is deliberate.
  c0 = checkouts.length;
  e0 = emails.length;
  failPut = (key) => key === a2aQuoteRefKey(created.reference);
  const y1 = await tryApprove({ quotedPrice: 107, validityMinutes: 1, requestId: "f-1" }, minutesAgo(3));
  assert.ok("thrown" in y1, JSON.stringify(y1));
  assert.equal(emails.length, e0 + 1, "(f) the email went before the failure");
  const deliveredF = emails[emails.length - 1].payUrl;
  const y2 = await tryApprove({ quotedPrice: 107, validityMinutes: 1, requestId: "f-2" });
  assert.ok("error" in y2 && y2.status === 409 && y2.code === "quote_expired_before_finish", JSON.stringify(y2));
  assert.equal(emails.length, e0 + 1, "(f) nothing sent again");
  assert.equal(checkouts.length, c0 + 1, "(f) no new page");
  assert.ok(!expired.includes(checkouts[c0]), "(f) the delivered page is not cancelled behind the customer's back");
  const storedF = await getA2aQuoteByReference(store, created.reference);
  assert.equal(storedF?.paymentUrl, deliveredF, "(f) saved link = the link the customer received");
  assert.equal(storedF?.paymentLinkEmailPayUrl, deliveredF);
  assert.equal(storedF?.quotedPrice, 107);
  assert.ok(Date.parse(storedF?.quoteExpiresAt ?? "") <= Date.now(), "(f) saved as expired, as it is");
  const y3 = await tryApprove({ quotedPrice: 107, validityMinutes: 1, requestId: "f-3" });
  assert.ok("ok" in y3, JSON.stringify(y3));
  assert.equal(emails.length, e0 + 2, "(f) the deliberate fresh quote is sent");
  assert.notEqual(emails[emails.length - 1].payUrl, deliveredF, "(f) with a new page");
  ok("delivered, then expired before saving → retry sends nothing, saved quote matches what the customer got; a fresh quote is a deliberate new press");

  // (g) Cancelling the unsent page FAILS (provider unreachable). It is not reported as cancelled; it is flagged,
  // and no other payable link is made for this quote until that page is confirmed closed.
  c0 = checkouts.length;
  e0 = emails.length;
  failPut = (key) => key.startsWith("pending-checkout:");
  expiryFailsFor = `co_test_${c0 + 1}`;
  const g1 = await tryApprove({ quotedPrice: 108, validityMinutes: 1, requestId: "g-1" }, minutesAgo(3));
  assert.ok("thrown" in g1, JSON.stringify(g1));
  const g2 = await tryApprove({ quotedPrice: 108, validityMinutes: 1, requestId: "g-2" });
  assert.ok("error" in g2 && g2.code === "quote_expired_before_send", JSON.stringify(g2));
  assert.match((g2 as { error: string }).error, /could not be confirmed as cancelled/);
  assert.doesNotMatch((g2 as { error: string }).error, /has been cancelled/);
  const g3 = await tryApprove({ quotedPrice: 108, validityMinutes: 1, requestId: "g-3" });
  assert.ok("error" in g3 && g3.status === 409 && g3.code === "unsent_page_unconfirmed", JSON.stringify(g3));
  assert.equal(checkouts.length, c0 + 1, "(g) no new payment page while the old one is unconfirmed");
  assert.equal(emails.length, e0, "(g) nothing emailed");
  expiryFailsFor = null; // the provider is reachable again
  const g4 = await tryApprove({ quotedPrice: 108, validityMinutes: 1, requestId: "g-4" });
  assert.ok("ok" in g4, JSON.stringify(g4));
  assert.ok(expired.includes(checkouts[c0]), "(g) the flagged page is now confirmed cancelled");
  assert.equal(checkouts.length, c0 + 2);
  assert.equal(emails.length, e0 + 1, "(g) one email, for the fresh quote");
  assert.equal((await getA2aQuoteByReference(store, created.reference))?.paymentUrl, emails[emails.length - 1].payUrl);
  ok("cancelling an unsent page fails → not reported as cancelled, flagged; no new link until it is confirmed closed, then one fresh quote");

  // (h) The email call was interrupted (it may have reached the customer), then the retry comes after expiry.
  // Reported as possibly sent, saved as such, nothing resent, and the link the customer may hold is NOT cancelled.
  c0 = checkouts.length;
  e0 = emails.length;
  let hThrow = true;
  const ambiguous: A2aApproveDeps = {
    ...deps,
    now: () => new Date(Date.now() - 3 * 60_000),
    sendPaymentEmail: async (_e, _r, payUrl, opts) => {
      emails.push({ payUrl, ...(opts?.approvalKey ? { key: opts.approvalKey } : {}) });
      if (hThrow) {
        hThrow = false;
        throw new Error("connection reset after sending");
      }
      return { sent: true, provider: "test" };
    },
  };
  const h1 = await tryApprove({ quotedPrice: 109, validityMinutes: 1, requestId: "h-1" }, ambiguous);
  assert.ok("thrown" in h1, JSON.stringify(h1));
  const maybeDelivered = emails[emails.length - 1].payUrl;
  const h2 = await tryApprove({ quotedPrice: 109, validityMinutes: 1, requestId: "h-2" });
  assert.ok("error" in h2 && h2.code === "quote_expired_email_uncertain", JSON.stringify(h2));
  assert.match((h2 as { error: string }).error, /may or may not have reached the customer/);
  assert.doesNotMatch((h2 as { error: string }).error, /Nothing was sent to the customer/);
  assert.equal(emails.length, e0 + 1, "(h) nothing sent again");
  assert.ok(!expired.includes(checkouts[c0]), "(h) the link the customer may hold is not cancelled");
  const storedH = await getA2aQuoteByReference(store, created.reference);
  assert.equal(storedH?.paymentUrl, maybeDelivered, "(h) saved link = the link in the interrupted email");
  assert.equal(storedH?.paymentLinkEmailDeliveryUncertain, true, "(h) saved as possibly sent");
  ok("email interrupted, then retried after expiry → reported as possibly sent; nothing resent; that link kept; record flagged");

  // Fifth review (16:57): the record of an unresolved page must be durable, and a fault reading or writing it must
  // never let a fresh payable link through while an earlier page is still open.
  const failingNs = (failPath: string, times = 1) => {
    let left = times;
    return {
      idFromName: (n: string) => realNs.idFromName(n),
      get: (id: unknown) => ({
        fetch: async (url: string, init?: RequestInit) => {
          if (left > 0 && url.endsWith(failPath)) {
            left--;
            return new Response("unavailable", { status: 503 });
          }
          return realNs.get(id).fetch(url, init);
        },
      }),
    } as never;
  };

  // (i) The unresolved-page WRITE fails while the old page is still open (the provider can't cancel it).
  c0 = checkouts.length;
  e0 = emails.length;
  failPut = (key) => key.startsWith("pending-checkout:");
  const openPage = `co_test_${c0 + 1}`;
  expiryFailsFor = openPage;
  const i1 = await tryApprove({ quotedPrice: 110, validityMinutes: 1, requestId: "i-1" }, minutesAgo(3));
  assert.ok("thrown" in i1, JSON.stringify(i1));
  const i2 = await tryApprove({ quotedPrice: 110, validityMinutes: 1, requestId: "i-2" }, deps, { ...env, QUOTE_LEAD_COORDINATOR: failingNs("/approval-unresolved") });
  assert.ok("thrown" in i2, `the approval stops when the unresolved page cannot be recorded: ${JSON.stringify(i2)}`);
  assert.equal(emails.length, e0, "(i) nothing emailed");
  const i3 = await tryApprove({ quotedPrice: 110, validityMinutes: 1, requestId: "i-3" });
  assert.ok("error" in i3 && i3.code === "quote_expired_before_send", `the claim kept the page, so the retry resumes and records it: ${JSON.stringify(i3)}`);
  assert.match((i3 as { error: string }).error, /could not be confirmed as cancelled/);
  // A changed price is a different approval: the open page still blocks a fresh link.
  const i4 = await tryApprove({ quotedPrice: 115, validityMinutes: 60, requestId: "i-4" });
  assert.ok("error" in i4 && i4.code === "unsent_page_unconfirmed", `across changed details: ${JSON.stringify(i4)}`);
  assert.equal(checkouts.length, c0 + 1, "(i) no new page while the earlier one is open");
  assert.equal(emails.length, e0, "(i) nothing emailed");
  expiryFailsFor = null; // provider recovers
  const i5 = await tryApprove({ quotedPrice: 115, validityMinutes: 60, requestId: "i-5" });
  assert.ok("ok" in i5, JSON.stringify(i5));
  assert.ok(expired.includes(openPage), "(i) the earlier page is confirmed closed first");
  assert.equal(checkouts.length, c0 + 2);
  assert.equal(emails.length, e0 + 1, "(i) then exactly one fresh quote");
  assert.equal((await getA2aQuoteByReference(store, created.reference))?.paymentUrl, emails[emails.length - 1].payUrl);
  ok("unresolved-page record write fails with the old page open → stops; retry records it; changed price still blocked; recovery → old page closed, one fresh quote");

  // (j) The reconciliation READ fails: no fresh link. Both places are covered: the durable record (read with the
  // claim itself) and the older booking-store note.
  c0 = checkouts.length;
  e0 = emails.length;
  const j1 = await tryApprove({ quotedPrice: 116, validityMinutes: 60, requestId: "j-1" }, deps, { ...env, QUOTE_LEAD_COORDINATOR: failingNs("/approval-begin") });
  assert.ok("thrown" in j1 || ("error" in j1 && j1.status >= 500), `claim/record unreadable → refused: ${JSON.stringify(j1)}`);
  failGet = (key) => key.startsWith("a2a-unsent-checkout:");
  const j2 = await tryApprove({ quotedPrice: 116, validityMinutes: 60, requestId: "j-2" });
  assert.ok("error" in j2 && j2.status === 503 && j2.code === "reconciliation_unavailable", JSON.stringify(j2));
  assert.equal(checkouts.length, c0, "(j) no new page when reconciliation cannot be read");
  assert.equal(emails.length, e0, "(j) nothing emailed");
  const j3 = await tryApprove({ quotedPrice: 116, validityMinutes: 60, requestId: "j-3" });
  assert.ok("ok" in j3, JSON.stringify(j3));
  assert.equal(emails.length, e0 + 1, "(j) after recovery, one quote");
  ok("reconciliation cannot be read (durable record or booking store) → refused, nothing made or sent; recovery → one quote");

  // (k) Residual case: progress can't be recorded, the provider can't confirm the cancel, and BOTH stores fail.
  // Nothing is sent, and the owner gets one alert naming the quote and the page (no customer details).
  {
    c0 = checkouts.length;
    e0 = emails.length;
    const alerts: { subject: string; body: string }[] = [];
    const kDeps = { ...deps, alertOwner: async (subject: string, body: string) => void alerts.push({ subject, body }) };
    const kPage = `co_test_${c0 + 1}`;
    expiryFailsFor = kPage;
    failPut = (key) => key.startsWith("a2a-unsent-checkout:");
    const kNs = {
      idFromName: (n: string) => realNs.idFromName(n),
      get: (id: unknown) => ({
        fetch: async (url: string, init?: RequestInit) =>
          url.endsWith("/approval-progress") || url.endsWith("/approval-unresolved")
            ? new Response("unavailable", { status: 503 })
            : realNs.get(id).fetch(url, init),
      }),
    } as never;
    const k1 = await tryApprove({ quotedPrice: 117, validityMinutes: 60, requestId: "k-1" }, kDeps, { ...env, QUOTE_LEAD_COORDINATOR: kNs });
    assert.ok("thrown" in k1 || "error" in k1, JSON.stringify(k1));
    assert.equal(emails.length, e0, "(k) nothing emailed to the customer");
    assert.equal(alerts.length, 1, "(k) one owner alert");
    assert.match(alerts[0].subject, /Check payment page/);
    assert.ok(alerts[0].body.includes(kPage), "(k) the alert names the page");
    assert.ok(!/@/.test(alerts[0].body), "(k) no email address in the alert");
    failPut = null;
    expiryFailsFor = null;
    ok("both stores fail while an unsent page can't be confirmed closed → nothing sent; one owner alert naming the page");
  }

  // Without the Durable Object binding the approval refuses rather than risk a duplicate.
  const unbound = await handleOwnerApproveA2aQuote(new Request("https://worker.example/owner/a2a-quotes/approve", { headers: { "X-Owner-Key": "test-owner" } }), { ...env, QUOTE_LEAD_COORDINATOR: undefined } as never, { reference: created.reference, validityMinutes: 60, quotedPrice: 120 }, deps);
  assert.ok("error" in unbound && unbound.status === 503);
  ok("approval lock missing → refused (fails safe)");
}

// ---------------------------------------------------------------------------
// D3 (PR #1207 review, point 3): owner "Resend confirmation" rolling 2-minute window.
// ---------------------------------------------------------------------------
async function resendWindowChecks(): Promise<void> {
  assert.equal(CONFIRMATION_RESEND_WINDOW_SECONDS, 120);
  const realNow = Date.now;
  let t = Date.parse("2026-12-16T12:01:59.000Z");
  Date.now = () => t;
  try {
    const env = { QUOTE_LEAD_COORDINATOR: fakeQuoteLeadCoordinatorNamespace() };
    assert.equal(await claimConfirmationResendWindow(env, "MAT-TEST-1"), "claimed");
    t = Date.parse("2026-12-16T12:02:00.000Z");
    assert.equal(await claimConfirmationResendWindow(env, "MAT-TEST-1"), "recent", "12:01:59 then 12:02:00 → second refused");
    ok("taps at 12:01:59 and 12:02:00 → one email (the old clock-bucket gap is closed)");
    t = Date.parse("2026-12-16T12:03:58.999Z");
    assert.equal(await claimConfirmationResendWindow(env, "MAT-TEST-1"), "recent");
    t = Date.parse("2026-12-16T12:03:59.000Z");
    assert.equal(await claimConfirmationResendWindow(env, "MAT-TEST-1"), "claimed", "exactly 2 minutes after the first send → allowed");
    ok("window runs 2 minutes from the send: refused at 1m59.999s, allowed at 2m00s");
    const simultaneous = await Promise.all([1, 2, 3, 4].map(() => claimConfirmationResendWindow(env, "MAT-TEST-2")));
    assert.equal(simultaneous.filter((r) => r === "claimed").length, 1);
    ok("4 simultaneous resends → exactly one claimed");
    assert.equal(await claimConfirmationResendWindow(env, "MAT-TEST-3"), "claimed", "another booking is unaffected");
    ok("a different booking has its own window");
  } finally {
    Date.now = realNow;
  }
  for (const file of ["workers/addresses/src/paid-booking-handlers.ts", "workers/addresses/src/paid-booking-edit-handlers.ts"]) {
    const src = read(file);
    assert.match(src, /claimConfirmationResendWindow\(env as ResendWindowEnv, record\.paymentReference\)\) === "recent"/, `${file}: manual resend gated`);
  }
  const sender = read("workers/addresses/src/send-updated-confirmation.ts");
  assert.doesNotMatch(sender, /claimConfirmationResendWindow/, "amendment confirmations are never held back by the resend window");
  assert.match(sender, /`updated-confirmation-\$\{input\.amendmentId\}`/, "each amendment keeps its own once-only key");
  ok("only the owner's manual resend is windowed; genuine amendment confirmations always send (one per amendment)");
}

async function main(): Promise<void> {
  console.log("=== D1. Concerts & Events / Golf / Business Class quotation: one email per quotation ===");
  const r1 = await quotedEvent();
  assert.equal(r1.quote?.version, 1);
  assert.match(r1.quote?.termsFingerprint ?? "", /^t1-[0-9a-f]{8}-\d+$/, "terms recorded when quoting");

  const dup = attempt(r1, issue(90, "Boxing Day pricing."));
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.equal(dup.code, "identical_quote_open");
  ok("same price, message and journeys while open → refused (nothing sent, the 12 Dec duplicate)");

  const dupSpaces = attempt(r1, issue(90.0, "  Boxing Day pricing.  "));
  assert.equal(dupSpaces.ok, false, "whitespace-only difference is still identical");
  ok("whitespace-only difference in the message is still the same quotation");

  assert.equal(step(r1, issue(95, "Boxing Day pricing.")).quote?.version, 2);
  ok("revised price → new quotation v2 (still sent)");
  assert.equal(step(r1, issue(90, "Boxing Day pricing. 10 minutes waiting.")).quote?.version, 2);
  ok("revised message → new quotation v2 (still sent)");

  const edited: BespokeQuoteRecord = { ...r1, journey: { ...r1.journey, pickupAddress: "2 Example Road, Lisburn BT27 4AB" } };
  assert.notEqual(bespokeQuotedTermsFingerprint(edited), r1.quote?.termsFingerprint);
  assert.equal(step(edited, issue(90, "Boxing Day pricing.")).quote?.version, 2);
  ok("journey changed since the quotation → same price is a revision (still sent)");

  assert.equal(step(r1, issue(90, "Boxing Day pricing.", { confirmIdenticalReissue: true })).quote?.version, 2);
  ok("owner confirms a deliberate re-send of the identical quotation → allowed");

  const afterExpiry = new Date(Date.parse(r1.quote!.expiresAt) + 60_000);
  assert.equal(step(r1, issue(90, "Boxing Day pricing."), afterExpiry).quote?.version, 2);
  ok("identical quotation after the old one expired → allowed (a renewal)");

  const legacy: BespokeQuoteRecord = { ...r1, quote: { ...r1.quote!, termsFingerprint: undefined } };
  assert.equal(attempt(legacy, issue(90, "Boxing Day pricing.")).ok, false);
  ok("quotation issued before this change (no recorded terms): same price and message → refused");
  assert.equal(isIdenticalBespokeReissue({ amountGbp: 90, customerMessage: undefined }, { amountGbp: 90, customerMessage: "", termsFingerprint: "x" }), true);
  ok("no message and empty message count as the same");

  const rot = step(r1, { type: "owner_rotate_link", tokenHash: "c".repeat(64) });
  assert.equal(rot.quote?.version, 1, "Resend email (link rotation) is not affected");
  ok("Resend email still works (new link, same quotation)");

  const handlers = read("workers/addresses/src/bespoke-quote-handlers.ts");
  assert.match(handlers, /raw\.confirmIdenticalReissue === true \? \{ confirmIdenticalReissue: true \}/, "only an explicit true is passed on");
  for (const panel of ["src/components/OwnerBespokeRequestsPanel.tsx", "src/components/OwnerGolfEnquiriesPanel.tsx"]) {
    const src = read(panel);
    assert.match(src, /inFlight\.current/, `${panel}: synchronous double-tap guard`);
    assert.match(src, /identical_quote_open/, `${panel}: duplicate explained to the owner`);
    assert.match(src, /window\.confirm\(`\$\{e\.message\}/, `${panel}: a re-send needs a second confirmation`);
  }
  ok("owner panels: second tap blocked while sending; identical re-send only after a second confirmation");

  console.log("=== D2. Personal quotes (Approve Quote) ===");
  const booking = { customerName: "Test Customer", customerEmail: "test.customer@example.com", pickupLabel: "1 Example Road", dropoffLabel: "Belfast City Airport", tripDate: isoDate(5), tripTime: "11:15", passengers: 3, suitcases: 5 };
  const open = {
    status: "QUOTE_APPROVED_AWAITING_PAYMENT" as const,
    quotedPrice: 59,
    quoteExpiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
    quoteApprovedBookingFingerprint: a2aBookingFingerprint(booking),
    booking: booking as never,
  };
  assert.equal(isIdenticalOpenA2aApproval(open, { quotedPrice: 59 }, now), true);
  ok("same price, same journey, still open → refused");
  assert.equal(isIdenticalOpenA2aApproval(open, { quotedPrice: 64 }, now), false);
  ok("different price → a revision (sent)");
  assert.equal(isIdenticalOpenA2aApproval({ ...open, booking: { ...booking, tripTime: "12:00" } as never }, { quotedPrice: 59 }, now), false);
  ok("journey edited since approval → a revision (sent)");
  assert.equal(isIdenticalOpenA2aApproval({ ...open, quoteExpiresAt: new Date(now.getTime() - 1000).toISOString() }, { quotedPrice: 59 }, now), false);
  ok("expired quote → re-approval allowed");
  assert.equal(isIdenticalOpenA2aApproval({ ...open, status: "NEW" as never }, { quotedPrice: 59 }, now), false);
  ok("first approval → allowed");

  await approvalRaces();
  const a2a = read("workers/addresses/src/a2a-quote-handlers.ts");
  const claimAt = a2a.indexOf("approvalBegin(coordinator");
  assert.ok(claimAt > 0 && claimAt < a2a.indexOf("deps.createCheckout ?? createHostedCheckout"), "the claim is taken before any payment page");
  assert.match(read("workers/addresses/src/index.ts"), /code: result\.code/, "the duplicate / in-progress code reaches the dashboard");
  assert.match(read("src/components/OwnerA2aQuotesPanel.tsx"), /approvingInFlight\.current/);
  assert.match(read("src/lib/a2a-quote-api.ts"), /requestId:/, "one id per press");

  console.log("=== D3. Other customer emails checked for the same weakness ===");
  const sn = read("workers/addresses/src/short-notice-handlers.ts");
  assert.match(sn, /This exact alternative time was already offered and is still open/);
  assert.match(sn, /const base = `sn-\$\{record\.reference\}-pay-\$\{record\.approvedAt \?\? "approved"\}`/, "booking request accepted: one key per approval (approvedAt kept)");
  ok("alternative pickup time: the same offer again while open → refused; acceptance email already one per approval");
  await resendWindowChecks();

  console.log("=== A. Automatic Thank You reply: who gets one ===");
  const genuine: Array<[string, Partial<InboundEmailFacts>]> = [
    ["airport run question", { subject: "Taxi to Belfast International", bodyText: "Hi, how much would a taxi from Lisburn to Belfast International be on Friday 6am for 2 people?" }],
    ["booking change", { subject: "Change to my booking MAT-1234", bodyText: "Hello, could you change my pickup to 07:30 please? Thanks" }],
    ["flight arrival", { subject: "Collection from Dublin", bodyText: "We are landing at Dublin T2 on the 20th, 4 passengers. Can you pick us up?" }],
    ["short plain question", { subject: "Question", bodyText: "Do you do Dublin airport runs on Christmas Eve?" }],
    ["customer who also mentions a website", { subject: "Booking", bodyText: "I came across your website. I need a taxi from Belfast to Dublin Airport, 3 passengers, 22 December." }],
  ];
  for (const [label, o] of genuine) {
    const d = decideInboundAcknowledgement(email(o));
    assert.equal(d.acknowledge, true, `${label}: ${d.reason}`);
    ok(`genuine customer — ${label} → acknowledged`);
  }

  const pitches: Array<[string, Partial<InboundEmailFacts>]> = [
    ["App idea (14 Dec)", { from: "Day <day@example-softsolutions.example>", subject: "App idea - bookings@myairporttaxini.co.uk", bodyText: "Hi, I have an app idea for your business. Would you be interested in a quick call?" }],
    ["WhatsApp number (13 Dec)", { from: "Farah <farah@example-technologies.example>", subject: "WHATSAPP NUMBER - bookings@myairporttaxini.co.uk", bodyText: "Can I have your WhatsApp number to share a proposal?" }],
    ["quick idea (10 Dec)", { from: "Caspian <caspian@example-digital.example>", subject: "A quick idea for Myairporttaxini. Co. Uk", bodyText: "I noticed your website could rank higher on Google. Free audit?" }],
    ["partnership (10 Dec)", { from: "Support <info@example-taxi-cardiff.example>", subject: "Business Partnership Opportunity – Belfast Airport Transfers", bodyText: "We would like to partner with you to send more bookings to your business. Would you be open to a 15-minute call?" }],
    ["call handling (15 Dec)", { from: "Ali <ali@example.org>", subject: "Remote night / overflow call handling for My Airport Taxi NI?", bodyText: "We offer virtual receptionist and overflow call handling for taxi firms. Would you be interested?" }],
  ];
  for (const [label, o] of pitches) {
    const d = decideInboundAcknowledgement(email(o));
    assert.equal(d.acknowledge, false, `${label} should get no reply`);
    assert.equal(d.review, true, `${label} is kept for review`);
    ok(`sales pitch — ${label} → no reply, kept for the owner (${d.reason})`);
  }

  const automatic: Array<[string, Partial<InboundEmailFacts>]> = [
    ["TAPiTAG account email", { from: "Tapitag Admin <system@tapitag.co>", subject: "Tapitag: Confirm your account!", bodyText: "Please confirm your account." }],
    ["FormSubmit (hard bounce 15 Dec)", { from: "FormSubmit <submissions@formsubmit.co>", subject: "Paid booking — Stage 2c Test — £63.00", bodyText: "New submission" }],
    ["system@ any domain", { from: "system@example-portal.example", subject: "Your password was changed", bodyText: "Your password was changed." }],
    ["newsletter@", { from: "newsletter@example.org", subject: "December news", bodyText: "Read our news." }],
    ["out of office (no headers)", { from: "Sam Example <sam@example.com>", subject: "Re: Your quote", bodyText: "Thank you for your email. I am currently out of the office with limited access to email and will respond on my return." }],
    ["out of office subject", { from: "sam@example.com", subject: "Automatic reply: Your booking", bodyText: "Away" }],
    ["delivery failure", { from: "MAILER-DAEMON@example.net", subject: "Undeliverable: hello", bodyText: "Delivery failed" }],
    ["delivery report (content type)", { from: "postmaster@example.net", subject: "Report", contentType: "multipart/report; report-type=delivery-status", bodyText: "x" }],
    ["auto-submitted header", { from: "help@example.com", subject: "We got your message", headers: { "Auto-Submitted": "auto-replied" }, bodyText: "Ticket 123" }],
    ["mailing list", { from: "deals@example.com", subject: "Offers", headers: { "List-Unsubscribe": "<mailto:x@example.com>" }, bodyText: "Offers" }],
  ];
  for (const [label, o] of automatic) {
    const d = decideInboundAcknowledgement(email(o));
    assert.equal(d.acknowledge, false, `${label} should get no reply`);
    ok(`automatic / service mail — ${label} → no reply (${d.reason})`);
  }

  // PR #1207 review regressions.
  const holiday = decideInboundAcknowledgement(email({ subject: "Taxi", bodyText: "I am on holiday and need a taxi from Dublin Airport to Belfast on Friday." }));
  assert.equal(holiday.acknowledge, false);
  assert.equal(holiday.review, true, "a body-only out-of-office match with journey wording goes to the owner");
  ok(`"I am on holiday and need a taxi from Dublin Airport" → no automatic reply, flagged for the owner (${holiday.reason})`);
  const leave = decideInboundAcknowledgement(email({ subject: "Re: hello", bodyText: "I am on annual leave until 4 January with limited access to email." }));
  assert.equal(leave.acknowledge, false);
  assert.equal(leave.review, true);
  ok(`body-only out-of-office with no journey → no reply, still shown to the owner (${leave.reason})`);
  const strongOoo = decideInboundAcknowledgement(email({ subject: "Out of Office: taxi", headers: { "Auto-Submitted": "auto-replied" }, bodyText: "I need a taxi" }));
  assert.equal(strongOoo.acknowledge, false);
  assert.notEqual(strongOoo.review, true, "header-marked automatic mail stays a firm exclusion");
  ok("out-of-office marked by header or subject → firm exclusion (unchanged)");
  const invest = decideInboundAcknowledgement(email({ subject: "Website", bodyText: "We offer website design. How much would you invest?" }));
  assert.equal(invest.acknowledge, false, "\"We offer website design. How much would you invest?\" gets no reply");
  assert.equal(invest.review, true);
  ok(`"We offer website design. How much would you invest?" → no reply, flagged (${invest.reason})`);
  const onePitchOneCustomer = decideInboundAcknowledgement(email({ subject: "Hello", bodyText: "We help taxi businesses. How much is it to Belfast International?" }));
  assert.equal(onePitchOneCustomer.acknowledge, false);
  assert.equal(onePitchOneCustomer.review, true);
  ok(`one pitch phrase + one booking phrase → unclear, flagged for the owner (${onePitchOneCustomer.reason})`);
  const priceQuestion = decideInboundAcknowledgement(email({ subject: "Price", bodyText: "How much is it from Lisburn to Dublin Airport for 4 people?" }));
  assert.equal(priceQuestion.acknowledge, true, priceQuestion.reason);
  ok("plain price question with no sales wording → acknowledged");

  const unclear = decideInboundAcknowledgement(
    email({ subject: "Partnership opportunity", bodyText: "We are a hotel and would like to partner with you. Would you be interested? Also, can you pick us up from the airport for 6 passengers on 3 January?" }),
  );
  assert.equal(unclear.acknowledge, false);
  assert.equal(unclear.review, true);
  ok(`mixed pitch and booking wording → no automatic reply, kept for the owner (${unclear.reason})`);

  const ack = read("workers/addresses/src/inbound-acknowledgement.ts");
  assert.match(ack, /holdForOwnerReview\(store, message, first\.reason\)/);
  assert.match(ack, /holdForOwnerReview\(store, message, pre\.reason\)/);
  assert.doesNotMatch(ack.slice(ack.indexOf("async function holdForOwnerReview"), ack.indexOf("/** Earlier messages")), /delete|archived: true|sendCentralEmail/, "holding never deletes, archives or replies");
  assert.match(read("src/components/OwnerInboxPanel.tsx"), /No automatic reply sent — \{message\.autoReplyHeld\}/);
  assert.match(read("src/components/owner-mobile/OwnerMobileApp.tsx"), /No automatic reply sent — \{m\.autoReplyHeld\}/);
  ok("held emails stay in the inbox (unread, not archived, not deleted) with the reason shown on desktop and phone");

  console.log("\nAll duplicate-quotation and automatic-reply checks passed. (Fictional customers only — nothing was sent.)");
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
