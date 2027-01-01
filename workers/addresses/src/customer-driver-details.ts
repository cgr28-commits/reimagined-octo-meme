/**
 * Customer "Your driver details" email, sent once when an assigned driver
 * accepts a job, or when the owner assigns the job to himself. When the owner
 * is the driver, missing details are filled from the owner profile.
 * Meet & Greet customers also get the "driver waits in arrivals with a name
 * board" line.
 *
 * Contents: driver first name, driver mobile, vehicle and PARTIAL registration
 * ("CR66 ***"). Never driver pay, surname, driver email or full registration.
 * Email only — nothing here opens or pre-fills WhatsApp.
 *
 * Both accept paths call this: the Accept link in the driver's assignment email
 * (booking job) and the Accept button in the driver's My Jobs page (tracking job).
 * A KV marker per job + driver makes it idempotent across both paths; a
 * reassignment to a different driver sends the new driver's details.
 */

import { noticeOnce, type AuthorityEnv, type NoticeLock } from "./journey-authority";
import { notifyOwnerPush, type OwnerPushEnv } from "./owner-push";
import { buildCustomerDriverDetailsEmail, type BookingJobRecord } from "../shared/booking-job";
import { getOwnerAccountProfile } from "./owner-profile-store";
import { getPaidBookingRecord, paidBookingStoreConfigured } from "./paid-booking-store";
import { legPickupAirportAccessOption } from "../shared/meet-greet";
import { matchServedAirportCode } from "../shared/served-airports";
import { sendDriverDetailsWhatsApp, type WhatsAppTemplateEnv } from "./whatsapp-templates";
import { BUSINESS_NAME, trySendBrandedCustomerEmail, type WorkerEmailEnv } from "./worker-email";
import { buildDriverDetailsBrandedEmail, DRIVER_DETAILS_EMAIL_TYPE } from "../shared/journey-emails-branded";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { driverTag, DRIVER_DETAILS_LATEST_PREFIX, DRIVER_DETAILS_RELEVANCE, journeyEmailLive, sendJourneyEmailViaCentre } from "./journey-email-centre";
import { emailCentreDeps as emailCentreDepsFor } from "./email-centre-wiring";

export type CustomerDriverDetailsInput = {
  /** Stable id for the journey: payment reference, booking job id or tracking token. */
  jobKey: string;
  customerName?: string | null;
  customerEmail?: string | null;
  /** Customer mobile, for the WhatsApp copy of these details (approved template only). */
  customerMobile?: string | null;
  tripDate?: string | null;
  tripTime?: string | null;
  pickupLabel?: string | null;
  dropoffLabel?: string | null;
  driverName?: string | null;
  driverEmail?: string | null;
  driverMobile?: string | null;
  carMake?: string | null;
  carModel?: string | null;
  carColour?: string | null;
  registration?: string | null;
  /** Customer bought Meet & Greet for this pick-up. Looked up from the paid booking when omitted. */
  meetGreet?: boolean;
  paymentReference?: string | null;
  /** "any" when the leg is unknown (booking-job accept link). */
  journeyLeg?: "outbound" | "return" | "any" | null;
  airportCode?: string | null;
  /** Owner assigned the job to himself (roster self-assign, no driver email). */
  ownerIsDriver?: boolean;
  /** The lock's version this driver was accepted at (#1411). */
  assignmentVersion?: number;
  /** Accepted in the Driver Portal. */
  portalDriver?: boolean;
};

export type CustomerDriverDetailsResult =
  | { sent: true }
  | { sent: false; reason: "owner" | "already_sent" | "no_customer_email" | "no_driver" | "no_store" | "send_failed" | "queued" | "changed"; error?: string; refused?: boolean };

type Env = WorkerEmailEnv & WhatsAppTemplateEnv & AuthorityEnv & { TRACKING_STORE?: KVNamespace };

const MARKER_TTL_SECONDS = 60 * 60 * 24 * 400;

function normEmail(value: string | null | undefined): string {
  return String(value ?? "").trim().toLowerCase();
}

function normMobile(value: string | null | undefined): string {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (!digits) return "";
  // 07… and 447… are the same UK mobile.
  return digits.startsWith("44") ? `0${digits.slice(2)}` : digits;
}

/** True when the assigned driver is the owner (matched on email or mobile). */
export function assignedDriverIsOwner(
  driver: { email?: string | null; mobile?: string | null },
  owner: { email?: string | null; mobile?: string | null } | null | undefined,
): boolean {
  if (!owner) return false;
  const ownerEmail = normEmail(owner.email);
  const ownerMobile = normMobile(owner.mobile);
  const driverEmail = normEmail(driver.email);
  const driverMobile = normMobile(driver.mobile);
  return Boolean(
    (ownerEmail && driverEmail && ownerEmail === driverEmail) ||
      (ownerMobile && driverMobile && ownerMobile === driverMobile),
  );
}

/**
 * De-duplication key for the customer's driver-details message. The return leg
 * gets its own key so a customer with the same driver both ways still hears
 * about the return (outbound keeps the original key, so nothing is re-sent).
 */
export function driverDetailsJobKey(reference: string, leg?: string | null): string {
  return leg === "return" ? `${reference}:return` : reference;
}

/** Short, collision-safe send-key part (Email Centre keys allow letters, digits, - and _ only). */
async function sendKeyPart(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest).slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function customerDriverDetailsMarkerKey(jobKey: string, driver: { email?: string | null; mobile?: string | null; name?: string | null }): string {
  const who = normEmail(driver.email) || normMobile(driver.mobile) || String(driver.name ?? "").trim().toLowerCase() || "driver";
  return `customer-driver-details:${jobKey}:${who}`;
}

/** True when this leg's airport pick-up was booked with Meet & Greet. */
async function customerBoughtMeetGreet(
  store: KVNamespace,
  input: CustomerDriverDetailsInput,
): Promise<boolean> {
  // Only airport pick-ups (the pick-up itself must be an airport).
  const airportCode = matchServedAirportCode(input.pickupLabel ?? "");
  if (!airportCode) return false;
  const reference = input.paymentReference?.trim();
  if (!reference || !paidBookingStoreConfigured(store)) return false;
  const paid = await getPaidBookingRecord(store, reference).catch(() => null);
  return legPickupAirportAccessOption(paid, input.journeyLeg, airportCode) === "meet-greet";
}

/** Every route sends the customer's driver details through here, so the lock allows one per journey and driver (#1411). */
export async function sendCustomerDriverDetailsOnAccept(
  env: Env,
  input: CustomerDriverDetailsInput,
): Promise<CustomerDriverDetailsResult> {
  return noticeOnce<CustomerDriverDetailsResult>(
    env,
    {
      reference: input.paymentReference?.trim() || (input.portalDriver ? input.jobKey.replace(/:(outbound|return)$/, "") : `track-${input.jobKey.replace(/:return$/, "")}`),
      leg: /:return$/.test(input.jobKey) ? "return" : "outbound",
      version: input.assignmentVersion,
      portalEmail: input.portalDriver ? input.driverEmail ?? undefined : undefined,
      ownerIsDriver: input.ownerIsDriver,
    },
    (stillHeld, lock) => sendDriverDetails(env, input, stillHeld, lock),
    (state) =>
      notifyOwnerPush(
        env as OwnerPushEnv,
        {
          category: "drivers", title: state === "refused" ? "Driver details not sent to a customer" : state === "changed" ? "A customer may have the wrong driver" : "Check a customer got their driver details",
          body: state === "changed" ? "The driver changed while their details were being sent. Please check with the customer." : state === "refused" ? "The email was refused. Please send the driver's details yourself." : "The email gave no clear answer and won't be sent again by itself.",
          url: "/owner/?ui=mobile#drivers", tag: "journey-notice",
        },
        fetch,
        { ignorePrefs: true },
      ).then(() => undefined),
  );
}

async function sendDriverDetails(env: Env, input: CustomerDriverDetailsInput, stillHeld: () => Promise<boolean>, lock: NoticeLock | null): Promise<CustomerDriverDetailsResult> {
  const store = env.TRACKING_STORE;
  if (!store) return { sent: false, reason: "no_store" };

  // Owner driving the job himself: fill any blanks from the owner profile.
  const owner = await getOwnerAccountProfile(store).catch(() => null);
  const ownerDriving =
    input.ownerIsDriver === true ||
    assignedDriverIsOwner({ email: input.driverEmail, mobile: input.driverMobile }, owner);
  if (ownerDriving && owner) {
    input = {
      ...input,
      driverName: input.driverName?.trim() || owner.displayName,
      driverEmail: input.driverEmail?.trim() || owner.email,
      driverMobile: input.driverMobile?.trim() || owner.mobile,
      carMake: input.carMake?.trim() || owner.make,
      carModel: input.carModel?.trim() || owner.model,
      carColour: input.carColour?.trim() || owner.colour,
      registration: input.registration?.trim() || owner.registration,
    };
  }
  if (!input.driverName?.trim() && !input.driverMobile?.trim()) return { sent: false, reason: "no_driver" };

  if (input.meetGreet === undefined) {
    input = { ...input, meetGreet: await customerBoughtMeetGreet(store, input) };
  }

  const markerKey = customerDriverDetailsMarkerKey(input.jobKey, { email: input.driverEmail, mobile: input.driverMobile, name: input.driverName });
  const who = markerKey.slice(markerKey.lastIndexOf(":") + 1);
  const latestKey = `${DRIVER_DETAILS_LATEST_PREFIX}${input.jobKey}`;
  // Under the lock, back to an earlier driver after another's details may have gone: send again, once for this acceptance.
  const told = lock ? (await store.get(latestKey))?.split("#")[0] : undefined;
  const again = lock && (lock.corrects || (told && told !== who)) ? `:again-${lock.version}` : "";

  if (!(await stillHeld())) return { sent: false, reason: "changed" };

  // WhatsApp copy (independent of email; idempotent per job + driver).
  await sendDriverDetailsWhatsApp(env, {
    jobKey: `${markerKey.replace(/^customer-driver-details:/, "")}${again}`,
    customerName: input.customerName,
    mobile: input.customerMobile,
    tripDate: input.tripDate,
    tripTime: input.tripTime,
    driverName: input.driverName,
    driverMobile: input.driverMobile,
    carColour: input.carColour,
    paymentReference: input.paymentReference ?? null,
    journeyLeg: /:return$/.test(input.jobKey) ? "return" : "outbound",
    carMake: input.carMake,
    carModel: input.carModel,
    registration: input.registration,
  });

  const to = input.customerEmail?.trim();
  if (!to) return { sent: false, reason: "no_customer_email" };

  // The latest driver for this journey: a held email for an earlier driver is never sent
  // (recorded before the once-only check, so a reassignment back to an earlier driver counts).
  const tag = driverTag(who, lock);
  await store.put(latestKey, tag, { expirationTtl: MARKER_TTL_SECONDS });
  if (await store.get(`${markerKey}${again}`)) return { sent: false, reason: "already_sent" };

  const email = buildCustomerDriverDetailsEmail({
    job: {
      customerName: input.customerName ?? "",
      tripDate: input.tripDate ?? "",
      tripTime: input.tripTime ?? "",
      pickupLabel: input.pickupLabel ?? "",
      dropoffLabel: input.dropoffLabel ?? "",
      driverFirstName: input.driverName ?? undefined,
      driverMobile: input.driverMobile ?? undefined,
      driverCarMake: input.carMake ?? undefined,
      driverCarModel: input.carModel ?? undefined,
      driverCarColour: input.carColour ?? undefined,
      driverReg: input.registration ?? undefined,
    } as BookingJobRecord,
    businessName: BUSINESS_NAME,
    meetGreet: input.meetGreet === true,
  });

  if (!(await stillHeld())) return { sent: false, reason: "changed" };

  // Email migration stage 4: branded driver details via the Email Centre once "driver_details" is live.
  const pickupAt = parseLondonLocalDateTime(input.tripDate ?? "", input.tripTime ?? "");
  const result = journeyEmailLive(env, DRIVER_DETAILS_EMAIL_TYPE, to)
    ? await sendJourneyEmailViaCentre(env, emailCentreDepsFor(env), {
        type: DRIVER_DETAILS_EMAIL_TYPE,
        sendKey: `driver-details-${await sendKeyPart(`${input.jobKey}|${who}${again}`)}`,
        to,
        ...(input.customerName ? { toName: input.customerName } : {}),
        ...(input.paymentReference ? { ref: input.paymentReference } : {}),
        email: buildDriverDetailsBrandedEmail(email),
        ...(pickupAt ? { notAfter: pickupAt.toISOString() } : {}),
        relevance: { kind: DRIVER_DETAILS_RELEVANCE, ref: `${input.jobKey}|${tag}` },
      })
    : await trySendBrandedCustomerEmail(env, {
        to,
        toName: input.customerName ?? undefined,
        subject: email.subject,
        body: email.text,
        htmlBody: email.html,
      });
  const handedOver = result.sent || ("held" in result && result.held === true);
  if (!handedOver) {
    // The Email Centre answers "failed" only for a clear no, and holds an unclear send itself. The older sender can't tell.
    const refused = /^Email Centre: (?!.*ledger)/.test(result.error ?? "");
    return { sent: false, reason: "send_failed", error: result.error, ...(refused ? { refused: true } : {}) };
  }
  await store.put(`${markerKey}${again}`, new Date().toISOString(), { expirationTtl: MARKER_TTL_SECONDS });
  // Queued: awaiting delivery by the Email Centre — never reported as sent or as failed.
  if (!result.sent) return { sent: false, reason: "queued", error: result.error };
  return { sent: true };
}
