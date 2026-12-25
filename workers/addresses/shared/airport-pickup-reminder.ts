import { MEET_GREET_DESCRIPTION } from "./meet-greet";
import { belfastInternationalMapHtml, belfastInternationalMapText } from "./belfast-international-airport-map";
import { belfastCityMapHtml, belfastCityMapText } from "./belfast-city-airport-map";
/**
 * Journey-day reminder for customers being collected FROM an airport.
 *
 * Directions come from the existing company-voice airport pickup copy.
 * Belfast Express and Free are never mixed. Dublin uses the paid pickup
 * copy for the known terminal and has no free Long Stay option.
 *
 * Owner, 25 Dec 2026: "All collections now are from the paid locations not long stay". While the
 * owner's switch "Always include Belfast airport access charges" is on, a Belfast pickup booked
 * earlier with the free option is sent to the paid pickup area: the directions, option line,
 * "when you are ready" wording and map of a Terminal Access pickup (resolveReminderCollectionAccess).
 *
 * Delivery is the existing Resend email cron. This module does not send
 * anything and does not open WhatsApp or SMS.
 */

import {
  buildAirportPickupInstruction,
  FORBIDDEN_PERSONAL_VOICE_PATTERNS,
  type CompanyVoiceAirportAccessOption,
} from "./company-voice-journey";
import {
  BUSINESS_NAME,
  BUSINESS_PHONE_DISPLAY,
  BUSINESS_PHONE_TEL,
  BUSINESS_WEBSITE,
  businessEmailLogoHtml,
  brandFrameEmailHtml,
  businessWhatsAppChatUrl, BUSINESS_LANDLINE_DISPLAY, BUSINESS_LANDLINE_TEL
} from "./business-email";
import { normalizeCustomerBookingReference } from "./customer-booking-reference";
import { parseDublinArrivalTerminal } from "./dublin-arrival-terminal";
import {
  EXPRESS_FREE_PICKUP_CONFIGURED,
  resolveAirportAccessOption,
} from "./express-drop-off";
import { getServedAirport, matchServedAirportCode } from "./served-airports";
import { belfastCollectionOption } from "./terminal-access-config";
import { parseLondonLocalDateTime, UK_TIME_ZONE } from "./uk-time";

/** About four hours before the booked airport pickup. Not the flight arrival time. */
export const AIRPORT_COLLECTION_LEAD_MS = 4 * 60 * 60 * 1000;

/** Kept so older checks can see the collection lead. */
export const AIRPORT_PICKUP_REMINDER_LEAD_MS = AIRPORT_COLLECTION_LEAD_MS;

export const AIRPORT_COLLECTION_EMAIL_SUBJECT =
  "Important information about your airport collection";

/** Do not send between 22:00 and 07:00 London. */
const QUIET_HOUR_START = 22;
const QUIET_HOUR_END = 7;

const REMINDER_AIRPORTS = ["BFS", "BHD", "DUB"] as const;
type ReminderAirportCode = (typeof REMINDER_AIRPORTS)[number];

const CONTACT_INTRO =
  "Once you have reached your pickup location and are ready to be collected, please contact us:";

const READY_COPY =
  "Airport pickup areas have limited waiting time, so please contact us once you have reached the pickup location and are ready to be collected.";

const BUSINESS_LINE_LABEL = "Or call our Business Line:";

const INTRO_COPY =
  "Your airport collection with My Airport Taxi NI is coming up today.";

const READ_COPY =
  "Please read the information below carefully, as it explains where you need to go after arriving at the airport and how to let us know when you're ready to be collected.";

const MEET_COPY = "Your driver will then meet you at the designated pickup location.";

// Meet & Greet: the driver waits inside Arrivals, so the customer has nowhere
// to go and no need to call when they land.
const MEET_GREET_READ_COPY =
  "Please read the information below, as it explains where your driver will meet you.";
const MEET_GREET_WHERE_COPY =
  "After collecting your baggage, go through to the arrivals hall. Your driver will be waiting there with a name board showing your name, and will help you with your luggage.";
const MEET_GREET_HELP_HEADING = "IF YOU CAN'T SEE YOUR DRIVER";
const MEET_GREET_HELP_COPY =
  "You don't need to go anywhere else or contact us when you land. We monitor your flight, so your driver will be in arrivals waiting for you.";
const MEET_GREET_CONTACT_INTRO = "If you can't see your driver in arrivals, please contact us:";

export type AirportPickupReminderLeg = "outbound" | "return";

export type AirportPickupReminderInput = {
  customerName?: string | null;
  customerEmail?: string | null;
  pickupLabel?: string | null;
  dropoffLabel?: string | null;
  tripDate?: string | null;
  tripTime?: string | null;
  journeyLeg?: AirportPickupReminderLeg | null;
  isFromAirport?: boolean | null;
  airportCode?: string | null;
  flightNumber?: string | null;
  airportAccessOption?: CompanyVoiceAirportAccessOption | null;
  terminalAccessVisits?: import("./meet-greet").QuotedAirportAccessLeg[];
  outboundAirportAccessOption?: CompanyVoiceAirportAccessOption | null;
  returnAirportAccessOption?: CompanyVoiceAirportAccessOption | null;
  expressDropOffSelected?: boolean | null;
  outboundExpressDropOffSelected?: boolean | null;
  returnExpressDropOffSelected?: boolean | null;
  expressDropOffFee?: number | null;
  expressDropOffAirport?: string | null;
  dublinArrivalTerminal?: string | null;
  returnDublinArrivalTerminal?: string | null;
  reminderSentAt?: string | null;
  refundedAt?: string | null;
  operationalStatus?: "confirmed" | "cancelled" | string | null;
  bookingStatus?: string | null;
  cancelledLegs?: Array<AirportPickupReminderLeg> | null;
  outboundCancelledAt?: string | null;
  returnCancelledAt?: string | null;
  journeyStatus?: string | null;
  isRefundTest?: boolean | null;
  /** "bespoke" = manually priced quotation — standard airport instructions are not sent. */
  bookingType?: "bespoke" | null;
  /** Ignored. Tests pass a driver mobile to prove it is never copied into the message. */
  assignedDriverMobile?: string | null;
  /** Short customer reference (MAT-####). Payment and checkout ids are not used. */
  customerReference?: string | null;
  /**
   * The owner's switch "Always include Belfast airport access charges" as it stands when the
   * message is built. On: a Belfast pickup booked with the free option is collected from the paid
   * pickup area. Left out: the stored option stands.
   */
  terminalAccessAlwaysIncluded?: boolean | null;
};

export type AirportPickupReminderSkipReason =
  | "already_sent"
  | "cancelled"
  | "not_customer_booking"
  | "bespoke_quotation"
  | "journey_finished"
  | "not_from_airport"
  | "not_today"
  | "pickup_passed"
  | "too_early"
  | "missing_email"
  | "unresolved_pickup"
  | "missing_pickup_time";

export type AirportPickupReminderDecision =
  | { eligible: false; reason: AirportPickupReminderSkipReason; message: null }
  | {
      eligible: true;
      reason: "due";
      message: string;
      subject: string;
      text: string;
      html: string;
      /** wa.me link. Opens WhatsApp with the text filled in. It does not send. */
      whatsAppHref: string;
      whatsAppDraft: string;
    };

function reminderFirstName(fullName: string | null | undefined): string {
  if (typeof fullName !== "string") return "";
  const first = fullName.trim().split(/\s+/).filter(Boolean)[0] ?? "";
  if (!first || /^undefined$/i.test(first) || /^null$/i.test(first)) return "";
  return first;
}

export function airportPickupReminderGreeting(fullName: string | null | undefined): string {
  const first = reminderFirstName(fullName);
  return first ? `Hi ${first},` : "Hi,";
}

/**
 * Words the customer can send after they reach the pickup point.
 * wa.me only prefills this. Nothing is sent until the customer presses Send.
 */
export function airportPickupWhatsAppDraft(input: AirportPickupReminderInput): string | null {
  void input.assignedDriverMobile;
  const airport = reminderAirport(input);
  if (!airport) return null;
  const airportName = getServedAirport(airport)?.name ?? airport;
  const first = reminderFirstName(input.customerName);
  const reference = normalizeCustomerBookingReference(input.customerReference);
  const who = first ? `Hi, this is ${first}.` : "Hi.";
  const booking = reference ? `booking ${reference}` : `my ${BUSINESS_NAME} booking`;
  const terminal = airport === "DUB" ? dublinTerminalForLeg(input) : null;
  const place =
    terminal === "T1"
      ? `${airportName}, Terminal 1`
      : terminal === "T2"
        ? `${airportName}, Terminal 2`
        : airportName;
  const meetGreet =
    airport === "DUB" ? dublinPaidMeetGreet(input) : resolveReminderAirportAccess(input, airport) === "meet-greet";
  if (meetGreet) {
    return `${who} I have arrived at ${place} and I can't see my driver in arrivals for ${booking}.`;
  }
  return `${who} I have arrived at ${place} and I'm now at the pickup location for ${booking}.`;
}

export function airportPickupWhatsAppHref(input: AirportPickupReminderInput): string | null {
  const draft = airportPickupWhatsAppDraft(input);
  if (!draft) return null;
  // encodeURIComponent leaves apostrophes raw. Encode them so the prefilled text survives email clients.
  return businessWhatsAppChatUrl(draft).replace(/'/g, "%27");
}

export function londonCalendarDate(instant: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: UK_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(instant);
}

function londonMinutes(instant: Date): number | null {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: UK_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  const minute = Number(parts.find((part) => part.type === "minute")?.value);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  return hour * 60 + minute;
}

export function formatCollectionClock(time: string): string {
  const match = time.trim().match(/^(\d{1,2}):(\d{2})/);
  if (!match) return "";
  const hour24 = Number(match[1]);
  if (hour24 > 23) return "";
  const suffix = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 || 12;
  return `${hour12}:${match[2]} ${suffix}`;
}

function isQuietLondonHour(hour: number): boolean {
  return hour >= QUIET_HOUR_START || hour < QUIET_HOUR_END;
}

/**
 * When the collection email should become due.
 * Four hours before the booked pickup, moved out of 22:00–07:00 London.
 */
export function airportCollectionSendAt(pickupAt: Date): Date | null {
  if (Number.isNaN(pickupAt.getTime())) return null;
  const target = new Date(pickupAt.getTime() - AIRPORT_COLLECTION_LEAD_MS);
  const targetMinutes = londonMinutes(target);
  const pickupMinutes = londonMinutes(pickupAt);
  if (targetMinutes == null || pickupMinutes == null || !isQuietLondonHour(Math.floor(targetMinutes / 60))) {
    return target;
  }

  const pickupDate = londonCalendarDate(pickupAt);
  if (pickupMinutes > QUIET_HOUR_END * 60) {
    const morning = parseLondonLocalDateTime(pickupDate, "07:00");
    if (morning && morning.getTime() < pickupAt.getTime()) return morning;
  }

  const midday = parseLondonLocalDateTime(pickupDate, "12:00");
  if (!midday) return target;
  return new Date(midday.getTime() - 16 * 60 * 60 * 1000);
}

function reminderLeg(input: AirportPickupReminderInput): AirportPickupReminderLeg {
  return input.journeyLeg === "return" ? "return" : "outbound";
}

/** Collection airport from the pickup label only — never the drop-off airport. */
function reminderAirport(input: AirportPickupReminderInput): ReminderAirportCode | null {
  const fromPickup = matchServedAirportCode(input.pickupLabel ?? "");
  if (fromPickup === "BFS" || fromPickup === "BHD" || fromPickup === "DUB") return fromPickup;
  return null;
}

/**
 * Belfast collection option for this leg only.
 * Returns null when the purchased option is not stored — never defaults to Express.
 * Dublin is not an Express/Free choice.
 */
export function resolveReminderAirportAccess(
  input: AirportPickupReminderInput,
  airport: ReminderAirportCode,
): CompanyVoiceAirportAccessOption | null {
  const leg = reminderLeg(input);
  const legOption = input.terminalAccessVisits?.find(visit => visit.leg === leg && visit.airportCode === airport && visit.service === "pick-up")?.option ??
    (leg === "return" ? input.returnAirportAccessOption : input.outboundAirportAccessOption);
  if (legOption === "meet-greet") return "meet-greet";
  // Every Dublin customer is met in Arrivals (owner decision, Oct 2026).
  if (airport === "DUB") return "meet-greet";
  if (!EXPRESS_FREE_PICKUP_CONFIGURED[airport]) return null;

  if (legOption === "express" || legOption === "free") return legOption;

  const legSelected =
    leg === "return" ? input.returnExpressDropOffSelected : input.outboundExpressDropOffSelected;
  if (typeof legSelected === "boolean") return legSelected ? "express" : "free";

  if (leg === "return") return null;

  if (
    input.airportAccessOption === "express" ||
    input.airportAccessOption === "free" ||
    input.airportAccessOption === "meet-greet"
  ) {
    return input.airportAccessOption;
  }

  return resolveAirportAccessOption({
    expressDropOffSelected: input.expressDropOffSelected,
    expressDropOffFee: input.expressDropOffFee,
    expressDropOffAirport: input.expressDropOffAirport ?? airport,
  });
}

/**
 * Where this leg is collected: what the directions, the option line, the "when you are ready"
 * wording and the map go by. It is the stored option, except that a free Belfast pickup is
 * collected from the paid pickup area while the owner's switch is on (belfastCollectionOption).
 * resolveReminderAirportAccess stays the stored fact, for anything that asks what was booked.
 */
export function resolveReminderCollectionAccess(
  input: AirportPickupReminderInput,
  airport: ReminderAirportCode,
): CompanyVoiceAirportAccessOption | null {
  return belfastCollectionOption(resolveReminderAirportAccess(input, airport), input.terminalAccessAlwaysIncluded);
}

function dublinTerminalForLeg(input: AirportPickupReminderInput) {
  const raw =
    reminderLeg(input) === "return"
      ? input.returnDublinArrivalTerminal
      : input.dublinArrivalTerminal;
  return parseDublinArrivalTerminal(raw);
}

/**
 * Location instructions from the existing airport pickup copy.
 * Null when Belfast Express/Free is not stored, so a reminder cannot guess.
 */
export function buildAirportPickupReminderDirections(
  input: AirportPickupReminderInput,
): string | null {
  const airport = reminderAirport(input);
  if (!airport) return null;

  if (airport === "DUB") {
    // Paid Meet & Greet: name board in Arrivals, never just "wait in Arrivals".
    if (dublinPaidMeetGreet(input)) return MEET_GREET_DESCRIPTION;
    return "After collecting your baggage, please wait in Arrivals for your driver.";
  }

  const access = resolveReminderCollectionAccess(input, airport);
  if (access === "meet-greet") {
    return adaptDirections(
      buildAirportPickupInstruction({
        isAirportPickup: true,
        airportCode: airport,
        pickupLabel: input.pickupLabel ?? getServedAirport(airport)?.name,
        airportAccessOption: "meet-greet",
      }),
    );
  }


  if (airport === "BFS" && access === "express") {
    return "After collecting your baggage, please make your way to the airport's Drop-Off Zone, which is signposted outside the terminal. Once you are there, contact your driver. Your driver will be waiting a few minutes away and will drive over to meet you. Please note there is a maximum stay of 10 minutes in the Drop-Off Zone for passenger pickup.";
  }

  if (airport === "BHD" && access === "express") {
    return "After collecting your baggage, please make your way to the Express Pick-Up & Drop-Off area, which is clearly signposted. Once you are there, contact your driver. Your driver will be waiting a few minutes away and will drive over to meet you.";
  }

  if (access !== "express" && access !== "free") return null;

  const instruction = buildAirportPickupInstruction({
    isAirportPickup: true,
    airportCode: airport,
    pickupLabel: input.pickupLabel ?? getServedAirport(airport)?.name,
    airportAccessOption: access,
  });
  return adaptDirections(instruction);
}

function adaptDirections(instruction: string | null): string | null {
  const text = instruction?.trim() ?? "";
  if (!text) return null;
  if (/^Please make your way to\b/i.test(text)) {
    return text.replace(/^Please make your way to\b/i, "Please follow the airport signs to");
  }
  return text;
}

function directionsStateVerifiedTenMinuteStay(directions: string): boolean {
  return /maximum stay of 10 minutes/i.test(directions);
}

/** Dublin customer who bought the optional Meet & Greet (name board + luggage help). */
function dublinPaidMeetGreet(input: AirportPickupReminderInput): boolean {
  const leg = reminderLeg(input);
  const legOption =
    input.terminalAccessVisits?.find(
      (visit) => visit.leg === leg && visit.airportCode === "DUB" && visit.service === "pick-up",
    )?.option ?? (leg === "return" ? input.returnAirportAccessOption : input.outboundAirportAccessOption);
  if (legOption === "meet-greet") return true;
  return leg === "outbound" && !legOption && input.airportAccessOption === "meet-greet";
}

function collectionOptionLabel(
  airport: ReminderAirportCode,
  input: AirportPickupReminderInput,
): string | null {
  const access = resolveReminderCollectionAccess(input, airport);
  if (airport === "DUB") return dublinPaidMeetGreet(input) ? "Meet & Greet" : "Meet in Arrivals";
  if (access === "meet-greet") return "Meet & Greet";
  if (access === "express") return "Express Pickup Included";
  if (access === "free") return "Free Pickup";
  return null;
}

/** Canonical customer text. Null when this booking must not receive collection directions. */
export function buildAirportPickupReminderMessage(
  input: AirportPickupReminderInput,
): string | null {
  void input.assignedDriverMobile;
  const airport = reminderAirport(input);
  const directions = buildAirportPickupReminderDirections(input);
  if (!airport || !directions) return null;

  const airportName = getServedAirport(airport)?.name ?? airport;
  const pickupTime = formatCollectionClock(String(input.tripTime ?? "").trim());
  const option = collectionOptionLabel(airport, input);
  const belfastExpress = (airport === "BFS" || airport === "BHD") && resolveReminderCollectionAccess(input, airport) === "express";
  const expressMeetingPoint = airport === "BHD" ? "Express Pick-Up & Drop-Off area" : "Drop-Off Zone";
  const whatsAppHref = airportPickupWhatsAppHref(input);
  const meetGreet =
    airport === "DUB" ? dublinPaidMeetGreet(input) : resolveReminderAirportAccess(input, airport) === "meet-greet";
  const lines = [
    airportPickupReminderGreeting(input.customerName),
    "",
    INTRO_COPY,
    "",
    meetGreet ? MEET_GREET_READ_COPY : READ_COPY,
    "",
    "YOUR COLLECTION",
    `Airport: ${airportName}`,
    ...(pickupTime ? [`Pickup time: ${pickupTime}`] : []),
    ...(option ? [`Collection option: ${option}`] : []),
    "",
    "WHERE TO GO",
    meetGreet ? MEET_GREET_WHERE_COPY : directions,
    "",
    meetGreet ? MEET_GREET_HELP_HEADING : "WHEN YOU ARE READY",
    meetGreet
      ? MEET_GREET_HELP_COPY
      : airport === "DUB"
      ? "Please contact your driver to let them know you have collected your baggage and are waiting in Arrivals."
      : belfastExpress
      ? `Please contact your driver once you are at the ${expressMeetingPoint} and ready to be collected, so they can drive over to meet you.`
      : READY_COPY,
  ];

  if (whatsAppHref) {
    lines.push(
      "",
      meetGreet
        ? MEET_GREET_CONTACT_INTRO
        : (belfastExpress || airport === "DUB") ? "If you need help contacting your driver, please contact us:" : CONTACT_INTRO,
      "",
      "MESSAGE US ON WHATSAPP",
      whatsAppHref,
      "",
      BUSINESS_LINE_LABEL,
      BUSINESS_LANDLINE_DISPLAY,
    );
  }

  lines.push(
    "",
    ...(meetGreet ? [] : [airport === "DUB" ? "Your driver will meet you in Arrivals." : MEET_COPY, ""]),
    "We look forward to welcoming you.",
    "",
    BUSINESS_NAME,
  );
  return lines.join("\n");
}

export function isCancelledBooking(input: AirportPickupReminderInput): boolean {
  if (input.operationalStatus === "cancelled" || input.operationalStatus === "unsuccessful_pickup") return true;
  const status = String(input.bookingStatus ?? "").trim().toLowerCase();
  if (status === "cancelled" || status === "refunded") return true;
  const leg = reminderLeg(input);
  if (input.cancelledLegs?.includes(leg)) return true;
  if (leg === "outbound" && input.outboundCancelledAt?.trim()) return true;
  if (leg === "return" && input.returnCancelledAt?.trim()) return true;
  const moneyStillTravelling =
    status === "confirmed" || status === "partially_refunded" || status === "refunded_active";
  if (!moneyStillTravelling && input.refundedAt?.trim()) return true;
  return false;
}

function isAirportCollection(input: AirportPickupReminderInput): boolean {
  if (input.isFromAirport === false) return false;
  return reminderAirport(input) != null;
}

export function evaluateAirportPickupReminder(
  input: AirportPickupReminderInput,
  now: Date = new Date(),
): AirportPickupReminderDecision {
  const skip = (reason: AirportPickupReminderSkipReason): AirportPickupReminderDecision => ({
    eligible: false,
    reason,
    message: null,
  });

  if (input.reminderSentAt?.trim()) return skip("already_sent");
  if (input.isRefundTest) return skip("not_customer_booking");
  if (input.bookingType === "bespoke") return skip("bespoke_quotation");
  if (isCancelledBooking(input)) return skip("cancelled");
  if (input.journeyStatus === "completed" || input.journeyStatus === "unsuccessful_pickup") return skip("journey_finished");
  if (!isAirportCollection(input)) return skip("not_from_airport");

  const tripDate = String(input.tripDate ?? "").trim();
  const tripTime = String(input.tripTime ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tripDate) || !tripTime) return skip("missing_pickup_time");

  const pickupAt = parseLondonLocalDateTime(tripDate, tripTime);
  if (!pickupAt) return skip("missing_pickup_time");
  const sendAt = airportCollectionSendAt(pickupAt);
  if (!sendAt) return skip("missing_pickup_time");
  if (now.getTime() >= pickupAt.getTime()) return skip("pickup_passed");
  if (now.getTime() < sendAt.getTime()) return skip("too_early");
  if (!input.customerEmail?.trim()) return skip("missing_email");

  const message = buildAirportPickupReminderMessage(input);
  const whatsAppDraft = airportPickupWhatsAppDraft(input);
  const whatsAppHref = airportPickupWhatsAppHref(input);
  if (!message || !whatsAppDraft || !whatsAppHref) return skip("unresolved_pickup");

  const subject = AIRPORT_COLLECTION_EMAIL_SUBJECT;
  // The Belfast maps mark the paid Express area, so free Long Stay and Meet & Greet
  // customers get written directions only rather than a map pointing at the wrong
  // place. Dublin customers are met in Arrivals, so no map.
  // A free pickup collected from the paid area (owner's switch on) is going where the map points.
  // A built message implies a recognised airport.
  const airport = reminderAirport(input)!;
  const showMap = airport !== "DUB" && resolveReminderCollectionAccess(input, airport) === "express";
  const mapText = showMap
    ? belfastCityMapText({ pickupLabel: input.pickupLabel }) + belfastInternationalMapText(input)
    : "";
  const mapHtml = showMap
    ? belfastCityMapHtml({ pickupLabel: input.pickupLabel }) + belfastInternationalMapHtml(input)
    : "";
  return {
    eligible: true,
    reason: "due",
    message,
    subject,
    text: message + mapText,
    html: buildAirportPickupReminderHtml(message, whatsAppHref, mapHtml, true, input),
    whatsAppHref,
    whatsAppDraft,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function whatsAppButtonBlock(href: string): string {
  const safeHref = escapeHtml(href);
  return `<div style="margin:8px 0 20px;text-align:center;">
<a href="${safeHref}" style="display:inline-block;background:#2fbf4a;color:#071c38;text-decoration:none;font-size:18px;font-weight:bold;line-height:1.2;padding:16px 28px;border-radius:8px;">MESSAGE US ON WHATSAPP</a>
<p style="margin:12px 0 0;font-size:13px;line-height:1.5;color:#64748b;text-align:left;">If the button does not open, use this link:<br /><a href="${safeHref}" style="color:#071c38;word-break:break-all;">${safeHref}</a></p>
</div>`;
}

function buildAirportPickupReminderHtml(message: string, whatsAppHref: string, mapHtml = "", mapAfterDirections = false, input: AirportPickupReminderInput = {}): string {
  const navy = "#071c38";
  const accent = "#2fbf4a";
  const reference = normalizeCustomerBookingReference(input.customerReference);
  const row = (label: string, value: string) => `<tr><td style="padding:10px 0;border-bottom:1px solid #e2e8f0;color:#64748b;font-size:14px;width:38%;vertical-align:top;">${escapeHtml(label)}</td><td style="padding:10px 0;border-bottom:1px solid #e2e8f0;color:${navy};font-size:14px;font-weight:600;vertical-align:top;">${escapeHtml(value)}</td></tr>`;
  const sectionTitle = (title: string) => `<div style="font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:${accent};font-weight:bold;margin-bottom:12px;">${escapeHtml(title)}</div>`;
  let mapPlaced = false;
  const paragraphs = message.split(/\n{2,}/).map(part => part.trim()).filter(Boolean).map(part => {
    if (part.startsWith("MESSAGE US ON WHATSAPP")) return whatsAppButtonBlock(whatsAppHref);
    const lines = part.split("\n");
    const heading = lines[0];
    if (heading === "YOUR COLLECTION") {
      const rows = lines.slice(1).map(line => {
        const split = line.indexOf(":");
        return split < 0 ? "" : row(line.slice(0, split), line.slice(split + 1).trim());
      }).join("");
      return `<div style="margin:20px 0;">${sectionTitle("Your collection")}<table role="presentation" width="100%" cellspacing="0" cellpadding="0">${rows}</table></div>`;
    }
    let safe = escapeHtml(lines.slice(heading === "WHERE TO GO" || heading === "WHEN YOU ARE READY" || heading === MEET_GREET_HELP_HEADING ? 1 : 0).join("\n")).replace(/\n/g, "<br />");
    safe = safe.replace(BUSINESS_PHONE_DISPLAY, `<a href="tel:${BUSINESS_PHONE_TEL}" style="color:${navy};">${BUSINESS_PHONE_DISPLAY}</a>`);
    safe = safe.replace(BUSINESS_LANDLINE_DISPLAY, `<a href="tel:${BUSINESS_LANDLINE_TEL}" style="color:${navy};">${BUSINESS_LANDLINE_DISPLAY}</a>`);
    if (heading === "WHERE TO GO" || heading === "WHEN YOU ARE READY" || heading === MEET_GREET_HELP_HEADING) {
      const showMap = heading === "WHERE TO GO" && mapAfterDirections && Boolean(mapHtml);
      if (showMap) mapPlaced = true;
      return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:20px 0;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;"><tr><td style="padding:20px 24px;">${sectionTitle(heading)}<div style="font-size:14px;line-height:1.8;color:#475569;">${safe}</div>${showMap ? mapHtml : ""}</td></tr></table>`;
    }
    return `<p style="margin:0 0 16px;">${safe}</p>`;
  }).join("");

  // Match the original booking confirmation header and palette. Do not run this
  // template through lightCustomerEmailHtml, which replaces the navy header.
  return brandFrameEmailHtml(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Important information about your airport collection</title>
<style type="text/css">
@media only screen and (max-width:480px) { .collection-email-title { font-size:11px !important; } }
@media only screen and (max-width:360px) { .collection-email-title { font-size:10px !important; } }
</style></head>
<body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#1a2b3c;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6f8;padding:32px 16px;"><tr><td align="center">
<table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 8px 32px rgba(0,0,0,0.08);">
<tr><td bgcolor="${navy}" style="background:${navy};padding:28px 32px;text-align:center;">
${businessEmailLogoHtml()}
<div class="collection-email-title" style="margin-top:16px;font-size:16px;line-height:1.35;color:#ffffff;font-weight:bold;">Important information about your airport collection</div>
${reference ? `<div style="margin-top:14px;display:inline-block;background:rgba(16,185,129,0.15);border:1px solid ${accent};border-radius:10px;padding:10px 16px;font-size:15px;color:#ffffff;"><span style="color:${accent};font-size:11px;letter-spacing:0.08em;text-transform:uppercase;font-weight:bold;">Booking reference</span><br /><span style="font-size:22px;font-weight:bold;letter-spacing:0.04em;">${escapeHtml(reference)}</span></div>` : ""}
</td></tr>
<tr><td style="padding:28px 32px;font-size:15px;line-height:1.7;color:#334155;">${paragraphs}${mapPlaced ? "" : mapHtml}</td></tr>
<tr><td style="background:${navy};padding:16px 32px;text-align:center;font-size:12px;line-height:1.6;color:#94a3b8;">Premium airport transfers across Northern Ireland · Belfast · Dublin · Derry</td></tr>
</table></td></tr></table></body></html>`);
}

export function airportPickupReminderUsesCompanyVoice(message: string): boolean {
  const prose = message.replace(/https:\/\/wa\.me\/\S+/g, " ");
  if (FORBIDDEN_PERSONAL_VOICE_PATTERNS.some((pattern) => pattern.test(prose))) return false;
  if (/\bI['’]m\b|\bcall me\b|\bmy car\b|\bI['’]m waiting\b|\bI\b/i.test(prose)) return false;
  return /\byour driver\b/i.test(prose) && /\bwe\b/i.test(prose) && prose.includes(BUSINESS_NAME);
}

export function airportPickupReminderStatesUnverifiedTenMinutes(
  message: string,
  directions: string,
): boolean {
  const claimsTen = /10 minutes/i.test(message);
  if (!claimsTen) return false;
  return !directionsStateVerifiedTenMinuteStay(directions);
}

