/**
 * Shared My Airport Taxi NI company-voice copy for customer email + WhatsApp.
 *
 * Owner-operated and assigned-driver-operated journeys must call these builders
 * with booking-leg data only. Operator identity, personal numbers and vehicle
 * details must never enter the customer output.
 */

import {
  type DublinArrivalTerminal,
} from "./dublin-arrival-terminal";
import {
  resolveAirportAccessOption,
  type AirportAccessOption,
} from "./express-drop-off";
import { MEET_GREET_DESCRIPTION } from "./meet-greet";
import { matchServedAirportCode } from "./served-airports";
import { belfastCollectionOption } from "./terminal-access-config";
import { formatUkTime } from "./uk-time";

export const COMPANY_VOICE_BUSINESS_NAME = "My Airport Taxi NI";

export type CompanyVoiceAirportAccessOption = AirportAccessOption;

export const AIRPORT_PICKUP_HEADING = "✈️ Airport Pick-Up";

export const AIRPORT_PICKUP_COPY = {
  meetGreet: MEET_GREET_DESCRIPTION,
  express: "Please make your way to Express Pick-Up.",
  bfsBhdFree:
    "Please make your way to the Long Stay Car Park Free Pick-Up Location. Please let us know when you're there so your driver can head over to meet you. Please note there is a maximum stay of 10 minutes at the Free Pick-Up Location.",
  dubArrivals: "After collecting your baggage, please wait in Arrivals for your driver.",
  generic: "Please make your way to the agreed airport pickup point.",
  street: "Your driver is now at your pickup location and ready when you are.",
} as const;

/** Booking-leg fields only — never operator identity or vehicle details. */
export type CompanyVoiceJourneyBooking = {
  customerName?: string;
  bookedPickupTime?: string;
  pickupLabel?: string;
  isAirportPickup?: boolean;
  airportCode?: string | null;
  airportAccessOption?: CompanyVoiceAirportAccessOption | null;
  expressDropOffSelected?: boolean | null;
  expressDropOffAirport?: string | null;
  expressDropOffFee?: number | null;
  dublinArrivalTerminal?: DublinArrivalTerminal | string | null;
  /**
   * The owner's switch "Always include Belfast airport access charges" as it stands when the
   * message is built. On: a Belfast pickup booked with the free option is collected from the paid
   * pickup area (belfastCollectionOption). Left out: the stored option stands.
   */
  terminalAccessAlwaysIncluded?: boolean | null;
};

/** Safe first-name greeting token — never empty. */
export function companyVoiceCustomerFirstName(fullName: string): string {
  const first = fullName.trim().split(/\s+/).filter(Boolean)[0];
  return first || "there";
}

export function formatBookedPickupTime(time: string): string {
  return formatUkTime(time.trim());
}

export function resolveCompanyVoiceAirportCode(
  booking: CompanyVoiceJourneyBooking,
): string | null {
  const explicit = String(booking.airportCode ?? "").trim().toUpperCase();
  if (explicit) return explicit;
  const express = String(booking.expressDropOffAirport ?? "").trim().toUpperCase();
  if (express) return express;
  return matchServedAirportCode(booking.pickupLabel ?? "");
}

export function resolveCompanyVoiceAirportAccessOption(
  booking: CompanyVoiceJourneyBooking,
): CompanyVoiceAirportAccessOption | null {
  if (
    booking.airportAccessOption === "express" ||
    booking.airportAccessOption === "free" ||
    booking.airportAccessOption === "meet-greet"
  ) {
    return booking.airportAccessOption;
  }
  return resolveAirportAccessOption({
    expressDropOffSelected: booking.expressDropOffSelected,
    expressDropOffFee: booking.expressDropOffFee,
    expressDropOffAirport:
      booking.expressDropOffAirport ?? booking.airportCode ?? resolveCompanyVoiceAirportCode(booking),
  });
}

/**
 * The pickup option a message should be built with, for a builder that takes the option but not the
 * owner's switch (the "driver has arrived" email). It is the option as given, except that a Belfast
 * pickup stored with the free option reads as Terminal Access while the switch is on
 * (belfastCollectionOption). Switch off or left out: the option as given, untouched.
 */
export function companyVoiceCollectionAccessOption(
  booking: CompanyVoiceJourneyBooking,
): CompanyVoiceAirportAccessOption | null | undefined {
  const stored = resolveCompanyVoiceAirportAccessOption(booking);
  return belfastCollectionOption(stored, booking.terminalAccessAlwaysIncluded) !== stored ? "express" : booking.airportAccessOption;
}

export function isCompanyVoiceAirportPickup(
  booking: CompanyVoiceJourneyBooking,
): boolean {
  return (
    booking.isAirportPickup === true ||
    Boolean(matchServedAirportCode(booking.pickupLabel ?? ""))
  );
}

/**
 * Airport meeting-point copy for the active pickup leg.
 * Depends only on airport + selected pickup option + Dublin terminal — not who pressed the button.
 */
export function buildAirportPickupInstruction(
  booking: CompanyVoiceJourneyBooking,
): string | null {
  if (!isCompanyVoiceAirportPickup(booking)) return null;

  const airportCode = resolveCompanyVoiceAirportCode(booking);
  const access = resolveCompanyVoiceAirportAccessOption(booking);

  if (access === "meet-greet") return AIRPORT_PICKUP_COPY.meetGreet;

  if (airportCode === "BFS" || airportCode === "BHD") {
    // Owner, 25 Dec 2026: no collection from Long Stay while Belfast access is in every fare.
    if (belfastCollectionOption(access, booking.terminalAccessAlwaysIncluded) === "free") return AIRPORT_PICKUP_COPY.bfsBhdFree;
    return AIRPORT_PICKUP_COPY.express;
  }

  // Every Dublin customer is met in Arrivals (owner decision, Oct 2026).
  if (airportCode === "DUB") return AIRPORT_PICKUP_COPY.dubArrivals;

  return AIRPORT_PICKUP_COPY.generic;
}

/** Heading of the customer "Driver on the way" email and WhatsApp (identical for owner and assigned drivers). */
export const ON_THE_WAY_HEADING = "Your driver is on the way! 🚘";
export const ON_THE_WAY_LOCATION_LINE =
  "Your driver is now making their way to your pickup location.";
export const ON_THE_WAY_LIVE_LOCATION_LINE =
  "For your convenience and peace of mind, your driver may also share their live location with you via WhatsApp, allowing you to follow their progress.";
export const ON_THE_WAY_THANKS_LINE = "Thank you for choosing My Airport Taxi NI.";

/**
 * Exact on-the-way WhatsApp / shared email text. Company voice, identical for the owner and any
 * assigned driver. “may” matters: sharing a live location is optional.
 */
export function buildOnTheWayCompanyVoiceMessage(
  _booking?: Pick<CompanyVoiceJourneyBooking, "customerName" | "bookedPickupTime">,
): string {
  return [
    ON_THE_WAY_HEADING,
    "",
    ON_THE_WAY_LOCATION_LINE,
    "",
    ON_THE_WAY_LIVE_LOCATION_LINE,
    "",
    ON_THE_WAY_THANKS_LINE,
  ].join("\n");
}

/**
 * Personal message prefilled in the driver's own WhatsApp when they press Driver on way.
 * The driver reviews and sends it, then may optionally share WhatsApp's native Live Location.
 */
export function buildPersonalDriverOnTheWayMessage(driverFirstName: string): string {
  const first = (driverFirstName ?? "").trim().split(/\s+/)[0] ?? "";
  // A shared key with no configured name ("Driver") has no real first name to show.
  const named = first && first.toLowerCase() !== "driver";
  return [
    named ? `Hi, I’m ${first}, your driver from ${COMPANY_VOICE_BUSINESS_NAME}. 🚘` : `Hi, I’m your driver from ${COMPANY_VOICE_BUSINESS_NAME}. 🚘`,
    "",
    "I’m now on my way to collect you.",
    "",
    "If I share my live location below, you’ll be able to follow my progress directly through WhatsApp.",
    "",
    "You’re also welcome to share your live location with me if you wish, so I can locate you more easily when I arrive.",
    "",
    "I look forward to seeing you shortly!",
    "",
    COMPANY_VOICE_BUSINESS_NAME,
  ].join("\n");
}

export function buildArrivedStreetCompanyVoiceMessage(): string {
  return ["🚕 Your driver has arrived", "", AIRPORT_PICKUP_COPY.street].join("\n");
}

export function buildArrivedAirportCompanyVoiceMessage(
  booking: CompanyVoiceJourneyBooking,
): string {
  const instruction =
    buildAirportPickupInstruction({ ...booking, isAirportPickup: true }) ||
    AIRPORT_PICKUP_COPY.generic;

  return [AIRPORT_PICKUP_HEADING, "", instruction].join("\n");
}

export function buildArrivedCompanyVoiceWhatsAppMessage(
  booking: CompanyVoiceJourneyBooking & { isAirportPickup: boolean },
): string {
  return booking.isAirportPickup
    ? buildArrivedAirportCompanyVoiceMessage(booking)
    : buildArrivedStreetCompanyVoiceMessage();
}

export function buildArrivedCompanyVoiceEmailBody(
  booking: CompanyVoiceJourneyBooking,
): string {
  const first = companyVoiceCustomerFirstName(booking.customerName ?? "");
  if (isCompanyVoiceAirportPickup(booking)) {
    const instruction =
      buildAirportPickupInstruction({ ...booking, isAirportPickup: true }) ||
      AIRPORT_PICKUP_COPY.generic;
    // Continue the greeting's sentence: "Hi Alex, please make your way…".
    return `Hi ${first}, ${instruction.charAt(0).toLowerCase()}${instruction.slice(1)}`;
  }
  return `Hi ${first}, your driver has arrived at your pickup location and is ready when you are.`;
}

/**
 * Manual WhatsApp only, for a secure saved-driver portal session.
 * Emails stay on the company-voice builders above.
 */
export function buildOnTheWayDriverVoiceMessage(
  booking: Pick<CompanyVoiceJourneyBooking, "customerName" | "bookedPickupTime">,
): string {
  const first = companyVoiceCustomerFirstName(booking.customerName ?? "");
  const time = formatBookedPickupTime(booking.bookedPickupTime ?? "");
  const timeClause = time ? ` for your booked pickup time of ${time}` : "";
  return `Hi ${first}, I'm your driver for your ${COMPANY_VOICE_BUSINESS_NAME} booking. I'm on my way to your pickup location${timeClause}. I may share my location with you here on WhatsApp.`;
}

function toDriverVoiceAirportInstruction(instruction: string): string {
  if (instruction === AIRPORT_PICKUP_COPY.express) {
    return "Please make your way to Express Pick-Up and I'll meet you there.";
  }
  if (instruction === AIRPORT_PICKUP_COPY.dubArrivals) {
    return "After collecting your baggage, please wait in Arrivals and I'll meet you there.";
  }
  return instruction.replace(
    "Please let us know when you're there so your driver can head over to meet you.",
    "Let me know when you're there and I'll head over to meet you.",
  );
}

export function buildArrivedStreetDriverVoiceMessage(customerName?: string): string {
  const first = companyVoiceCustomerFirstName(customerName ?? "");
  return `Hi ${first}, I've arrived at your pickup location and I'm ready when you are.`;
}

export function buildArrivedAirportDriverVoiceMessage(
  booking: CompanyVoiceJourneyBooking,
): string {
  const first = companyVoiceCustomerFirstName(booking.customerName ?? "");
  const instruction = toDriverVoiceAirportInstruction(
    buildAirportPickupInstruction({ ...booking, isAirportPickup: true }) ||
      AIRPORT_PICKUP_COPY.generic,
  );
  return `Hi ${first}, I've arrived. ${instruction}`;
}

export function buildArrivedDriverVoiceWhatsAppMessage(
  booking: CompanyVoiceJourneyBooking & { isAirportPickup: boolean; customerName?: string },
): string {
  return booking.isAirportPickup
    ? buildArrivedAirportDriverVoiceMessage(booking)
    : buildArrivedStreetDriverVoiceMessage(booking.customerName);
}

/** Phrases that must never appear in customer email / WhatsApp from journey buttons. */
export const FORBIDDEN_PERSONAL_VOICE_PATTERNS: RegExp[] = [
  /\bI['’]m your driver\b/i,
  /\bI['’]m on my way\b/i,
  /\bI have arrived\b/i,
  /\bI may share my location\b/i,
  /\bI may also share my live location\b/i,
  /\bI['’]m now on the way\b/i,
  /\bmy vehicle\b/i,
  /\bmy registration\b/i,
  /\bYour vehicle:\b/i,
  /\bVehicle colour:\b/i,
  /\bVehicle:\s+\w+/i,
  /\bRegistration:\s+/i,
  /your My Airport Taxi NI driver/i,
  /Your My Airport Taxi NI driver/,
  /My Airport Taxi NI driver/i,
  /driver is waiting there/i,
  /already waiting/i,
];
