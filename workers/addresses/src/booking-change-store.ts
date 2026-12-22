/**
 * Booking change requests: storage calls, owner alerts and customer emails. The rules are in
 * shared/booking-change.ts and the storage in booking-changes-do.ts.
 */
import {
  BOOKING_CHANGE_ACTIVE,
  bookingChangeDiffs,
  bookingChangeStatusLabel,
  money,
  type BookingChangeRequest,
} from "../shared/booking-change";
import { buildBookingChangeEmail, type BookingChangeEmailKind } from "../shared/booking-change-emails";
import { BUSINESS_MAILBOX, BUSINESS_WEBSITE } from "../shared/business-email";
import { buildManageBookingUrl } from "../shared/manage-booking-token";
import { formatUkDateTime } from "../shared/uk-time";
import { BOOKING_CHANGES_NAME, callBookingChanges, type TransitionInput } from "./booking-changes-do";
import { notifyOwnerPush } from "./owner-push";
import { trySendBrandedCustomerEmail, trySendOwnerOperationalEmail, type WorkerEmailEnv } from "./worker-email";

export type BookingChangeEnv = WorkerEmailEnv & {
  BOOKING_CHANGES?: DurableObjectNamespace;
  TRACKING_STORE?: KVNamespace;
  BOOKING_TO_EMAIL?: string;
  SITE_ORIGIN?: string;
};

type TransitionResult = { ok: true; record: BookingChangeRequest } | { ok: false; code: "not_found" | "changed"; record?: BookingChangeRequest };

export function bookingChangeStore(env: Pick<BookingChangeEnv, "BOOKING_CHANGES">) {
  const call = <T>(action: string, body: Record<string, unknown> = {}) => callBookingChanges<T>(env.BOOKING_CHANGES, BOOKING_CHANGES_NAME, action, body);
  return {
    submit: (record: BookingChangeRequest) => call<{ ok: true; record: BookingChangeRequest } | { ok: false; code: "active_exists"; record: BookingChangeRequest }>("submit", { record }),
    get: async (id: string) => (await call<{ record: BookingChangeRequest | null }>("get", { id })).record,
    forBooking: async (paymentReference: string) => (await call<{ records: BookingChangeRequest[] }>("for-booking", { paymentReference })).records,
    list: async (activeOnly: boolean, limit = 100) => (await call<{ records: BookingChangeRequest[] }>("list", { activeOnly, limit })).records,
    transition: (input: TransitionInput) => call<TransitionResult>("transition", input as unknown as Record<string, unknown>),
    purge: () => call<{ removed: number }>("purge"),
  };
}

/** Another run left a change half-applied (a crash) if it has been "applying" for longer than this. */
export const APPLYING_STALE_MS = 2 * 60_000;

/**
 * One payment is turned into one change, even when Stripe's message and the customer's return arrive
 * together. "untracked": an extra payment started before change requests existed, handled as it was then.
 */
export async function claimBookingChangePayment(env: BookingChangeEnv, id: string): Promise<"go" | "busy" | "done" | "untracked"> {
  if (!env.BOOKING_CHANGES) return "untracked";
  const store = bookingChangeStore(env);
  const record = await store.get(id);
  if (!record) return "untracked";
  if (record.status === "finalised") return "done";
  if (record.status === "applying" && Date.now() - Date.parse(record.updatedAt) < APPLYING_STALE_MS) return "busy";
  const moved = await store.transition({ id, from: [record.status], version: record.version, to: "applying", audit: { by: "System", action: "Extra payment confirmed by Stripe" } });
  return moved.ok ? "go" : "busy";
}

export async function markBookingChangePaid(
  env: BookingChangeEnv,
  id: string,
  payment: { amount: number; reference: string; checkoutId: string; paidAt: string },
): Promise<void> {
  if (!env.BOOKING_CHANGES) return;
  try {
    const moved = await bookingChangeStore(env).transition({
      id,
      from: [...BOOKING_CHANGE_ACTIVE],
      to: "finalised",
      patch: { payment },
      audit: { by: "Customer", action: `Paid ${money(payment.amount)} extra; change confirmed`, detail: payment.reference },
    });
    if (moved.ok) await alertOwnerOfBookingChange(env, moved.record, "Change paid and confirmed");
  } catch (error) {
    // The booking itself is already updated; the hourly check closes the request.
    console.error("[booking-change] paid mark failed", error instanceof Error ? error.message : "");
  }
}

/** Push and email to the owner, through the channels he already uses. Never throws. */
export async function alertOwnerOfBookingChange(env: BookingChangeEnv, request: BookingChangeRequest, title: string, extra?: string): Promise<void> {
  const ref = request.customerReference || request.paymentReference;
  const diffs = bookingChangeDiffs(request.original, request.offer?.changes ?? request.requested);
  const when = formatUkDateTime(request.original.tripDate, request.original.tripTime, { withZoneLabel: false });
  const lines = [
    `${request.customerName} · ${ref}`,
    `Booked: ${when}, ${request.original.pickupLabel} to ${request.original.dropoffLabel}`,
    "",
    ...diffs.map((d) => `${d.label}: ${d.oldValue} → ${d.newValue}`),
    "",
    `Status: ${bookingChangeStatusLabel(request.status)}`,
    ...(extra ? [extra] : []),
    "",
    `Open it in your dashboard: ${BUSINESS_WEBSITE}/owner/?ui=mobile#changes`,
  ];
  await Promise.allSettled([
    notifyOwnerPush(env as never, {
      category: "requests",
      title,
      body: `${request.customerName} · ${diffs.map((d) => d.label).slice(0, 3).join(", ") || ref}`.slice(0, 140),
      url: "/owner/?ui=mobile#changes",
      tag: `booking-change-${request.id}`,
    }),
    trySendOwnerOperationalEmail(env, {
      to: env.BOOKING_TO_EMAIL?.trim() || BUSINESS_MAILBOX,
      subject: `${title} – ${ref}`,
      body: lines.join("\n"),
    }),
  ]);
}

export function bookingChangeManageUrl(env: BookingChangeEnv, manageToken?: string): string {
  const site = (env.SITE_ORIGIN?.trim() || BUSINESS_WEBSITE).replace(/\/$/, "");
  return manageToken ? buildManageBookingUrl(site, manageToken) : `${site}/manage-booking/`;
}

/** The outcome is written into the request's history, so a failed email is never reported as sent. */
export async function emailCustomerAboutChange(env: BookingChangeEnv, request: BookingChangeRequest, kind: BookingChangeEmailKind, manageToken?: string): Promise<boolean> {
  const email = buildBookingChangeEmail(kind, request, bookingChangeManageUrl(env, manageToken));
  const result = await trySendBrandedCustomerEmail(env, {
    to: request.customerEmail,
    toName: request.customerName,
    subject: email.subject,
    body: email.text,
    htmlBody: email.html,
  }).catch((error) => ({ sent: false, error: error instanceof Error ? error.message : "Email failed" }));
  await bookingChangeStore(env)
    .transition({
      id: request.id,
      from: [request.status],
      audit: { by: "System", action: result.sent ? `Customer emailed: ${email.subject}` : "Customer email could not be sent", ...(result.sent ? {} : { detail: String(result.error ?? "").slice(0, 200) }) },
    })
    .catch(() => undefined);
  return result.sent;
}
