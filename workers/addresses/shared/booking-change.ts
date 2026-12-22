/**
 * Booking change requests (owner brief, 21 Dec 2026). A customer can ask for any change to a paid booking;
 * nothing changes until the owner approves it and any extra payment has been made.
 *
 *   pending ──approve──▶ finalised                         (no extra to pay)
 *      │        └──────▶ awaiting_payment ──paid──▶ finalised
 *      ├──propose─▶ alternative_proposed ──accept──▶ finalised or awaiting_payment
 *      │                      └──decline──▶ declined
 *      └──reject──▶ rejected        any open step ──▶ withdrawn (customer) or expired (time ran out)
 *
 * Every step is decided on the server and kept in the request's history. The original booking is only ever
 * changed by the step into "finalised".
 */
import { matchServedAirportCode } from "./served-airports";
import { formatUkDate, formatUkTime, parseLondonLocalDateTime } from "./uk-time";

export const BOOKING_CHANGE_RECEIVED_MESSAGE =
  "Your booking change request has been received and is awaiting approval. Your original booking remains confirmed and unchanged until you receive confirmation that your requested amendments have been approved.";

export type BookingChangeStatus =
  | "pending"
  | "alternative_proposed"
  | "awaiting_payment"
  | "applying"
  | "finalised"
  | "rejected"
  | "declined"
  | "withdrawn"
  | "expired";

/** Still open: the booking can have only one of these at a time. "applying" lasts seconds. */
export const BOOKING_CHANGE_ACTIVE: readonly BookingChangeStatus[] = ["pending", "alternative_proposed", "awaiting_payment", "applying"];

export function isBookingChangeActive(status: BookingChangeStatus): boolean {
  return BOOKING_CHANGE_ACTIVE.includes(status);
}

/** What a customer may ask to change. Only the fields they changed are ever stored or applied. */
export type BookingChangeFields = {
  tripDate?: string;
  tripTime?: string;
  pickupLabel?: string;
  dropoffLabel?: string;
  returnDate?: string;
  returnTime?: string;
  passengers?: number;
  suitcases?: number;
  childSeats?: number;
  childSeatNotes?: string;
  flightNumber?: string;
  returnFlightNumber?: string;
  mobileNumber?: string;
  /** Anything else, in the customer's words. Added to the booking's notes if approved. */
  otherRequirements?: string;
};

export type BookingChangeJourney = {
  tripDate: string;
  tripTime: string;
  pickupLabel: string;
  dropoffLabel: string;
  returnJourney: boolean;
  returnDate: string;
  returnTime: string;
  passengers: number;
  suitcases: number;
  childSeats: number;
  childSeatNotes: string;
  flightNumber: string;
  returnFlightNumber: string;
  mobileNumber: string;
  vehicle: string;
  notes: string;
};

export type BookingChangePricing = {
  /** False when the pricing engine can't price the new journey: the owner sets the fare himself. */
  ok: boolean;
  message?: string;
  previousFare: number;
  recalculatedFare: number;
  /** Positive: extra to pay. Negative: the new journey is cheaper. */
  difference: number;
  /** The most that could be refunded at the recalculated fare (never more than was kept). */
  potentialRefund: number;
  /** Deposit bookings: what the customer still owes on the booking as it stands. */
  outstandingBalance?: number;
  /** Deposit bookings: how much of a lower fare comes off the unpaid balance instead of being refunded. */
  balanceReduction?: number;
  /** Discounts on the booking that today's price can't take into account. */
  note?: string;
  calculatedAt: string;
};

export type BookingChangeConflict = { reference: string; from: string; to: string; leg: "outbound" | "return" };
export type BookingChangeConflicts = { checked: boolean; items: BookingChangeConflict[] };

/** What the owner has agreed to: the exact changes and fare. Used for approvals and alternatives alike. */
export type BookingChangeOffer = {
  changes: BookingChangeFields;
  newFare: number;
  additionalPayment: number;
  /** Only set when the owner ticked it. The refund itself is still sent from the refund form. */
  refundAuthorised: number;
  /** Deposit bookings: taken off the unpaid balance, so not refunded. */
  balanceReduction?: number;
  /** The owner saw a clash and accepted it. */
  conflictAccepted: boolean;
  recalculatedFare: number | null;
  note?: string;
  agreedAt: string;
  expiresAt: string;
};

export type BookingChangeAuditEntry = {
  at: string;
  by: "Customer" | "Owner" | "System";
  action: string;
  detail?: string;
  status: BookingChangeStatus;
};

export type BookingChangeRequest = {
  id: string;
  version: number;
  status: BookingChangeStatus;
  paymentReference: string;
  customerReference?: string;
  customerName: string;
  customerEmail: string;
  customerMobile: string;
  original: BookingChangeJourney;
  requested: BookingChangeFields;
  pricing: BookingChangePricing | null;
  conflicts: BookingChangeConflicts;
  offer?: BookingChangeOffer;
  rejectionReason?: string;
  payment?: { checkoutId?: string; amount: number; reference?: string; paidAt?: string };
  submittedAt: string;
  updatedAt: string;
  expiresAt: string;
  /** Agreed when asking: moving the booking keeps its cancellation deadline. */
  acceptsCancellationTerms?: boolean;
  audit: BookingChangeAuditEntry[];
};

type Row = { field: keyof BookingChangeJourney | "otherRequirements"; label: string; oldValue: string; newValue: string };

const text = (v: unknown) => String(v ?? "").trim();
const FIELD_ROWS: Array<[keyof BookingChangeJourney & keyof BookingChangeFields, string, (v: unknown) => string]> = [
  ["pickupLabel", "Pickup address", text],
  ["dropoffLabel", "Destination", text],
  ["tripDate", "Pickup date", (v) => (text(v) ? formatUkDate(text(v)) : "")],
  ["tripTime", "Pickup time", (v) => (text(v) ? formatUkTime(text(v)) : "")],
  ["flightNumber", "Flight number", text],
  ["returnDate", "Return date", (v) => (text(v) ? formatUkDate(text(v)) : "")],
  ["returnTime", "Return time", (v) => (text(v) ? formatUkTime(text(v)) : "")],
  ["returnFlightNumber", "Return flight number", text],
  ["passengers", "Passengers", (v) => String(Number(v) || 0)],
  ["suitcases", "Suitcases", (v) => String(Number(v) || 0)],
  ["childSeats", "Child seats", (v) => String(Number(v) || 0)],
  ["childSeatNotes", "Child seat notes", text],
  ["mobileNumber", "Mobile number", text],
];

/** Old and new values, only where they differ, ready to show side by side. */
export function bookingChangeDiffs(original: BookingChangeJourney, changes: BookingChangeFields): Row[] {
  const rows: Row[] = [];
  for (const [field, label, show] of FIELD_ROWS) {
    if (changes[field] === undefined) continue;
    const oldValue = show(original[field]);
    const newValue = show(changes[field]);
    if (oldValue !== newValue) rows.push({ field, label, oldValue: oldValue || "Not given", newValue: newValue || "Removed" });
  }
  if (text(changes.otherRequirements)) {
    rows.push({ field: "otherRequirements", label: "Other requirements", oldValue: "—", newValue: text(changes.otherRequirements) });
  }
  return rows;
}

/** The journey as it would be with these changes. */
export function applyBookingChange(original: BookingChangeJourney, changes: BookingChangeFields): BookingChangeJourney {
  const next = { ...original } as Record<string, unknown>;
  for (const [field] of FIELD_ROWS) if (changes[field] !== undefined) next[field] = changes[field];
  const extra = text(changes.otherRequirements);
  if (extra) next.notes = [original.notes, `Agreed change: ${extra}`].filter(Boolean).join("\n");
  return next as BookingChangeJourney;
}

const FARE_FIELDS: Array<keyof BookingChangeFields> = [
  "tripDate", "tripTime", "pickupLabel", "dropoffLabel", "returnDate", "returnTime", "passengers", "suitcases", "childSeats",
];
/** Could change the fare or the driver's time (so not just a flight number, phone number or note). */
export function changesTheJourney(changes: BookingChangeFields): boolean {
  return FARE_FIELDS.some((f) => changes[f] !== undefined);
}

const FIXED_LATE: Array<keyof BookingChangeFields> = ["tripDate", "returnDate", "pickupLabel", "dropoffLabel"];

/** A delayed flight can move a pickup time on an airport journey. */
export function canReportFlightDelay(journey: Pick<BookingChangeJourney, "pickupLabel" | "dropoffLabel">): boolean {
  return [journey.pickupLabel, journey.dropoffLabel].some((l) => /\bairport\b/i.test(l) || Boolean(matchServedAirportCode(l)));
}

/**
 * From 24 hours before pickup, only minor changes may be asked for online (owner rule,
 * 22 Dec 2026): flight numbers, a flight delay, passengers, luggage, contact number and instructions. The date, airport
 * and addresses are agreed with us directly. True when these changes include something bigger.
 */
export function needsDirectContactLate(original: BookingChangeJourney, changes: BookingChangeFields): boolean {
  if (FIXED_LATE.some((f) => changes[f] !== undefined)) return true;
  return (["tripTime", "returnTime"] as const).some(
    // A delay on the same day, never an earlier time.
    (f) => changes[f] !== undefined && (!canReportFlightDelay(original) || changes[f]! <= original[f].slice(0, 5)),
  );
}

export const BOOKING_CHANGE_MAX_PASSENGERS = 8;
export const BOOKING_CHANGE_MAX_SUITCASES = 10;
/** The same limit as booking online. */
export const BOOKING_CHANGE_MAX_CHILD_SEATS = 2;

type Parsed = { ok: true; changes: BookingChangeFields } | { ok: false; error: string };

/**
 * Reads the browser's (or the owner's) proposed values and keeps only real differences from the booking.
 * Anything not on the list (a fare, a status, a payment) is ignored.
 */
export function parseBookingChange(raw: unknown, original: BookingChangeJourney, now = new Date()): Parsed {
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const changes: BookingChangeFields = {};
  const bad = (error: string): Parsed => ({ ok: false, error });
  const str = (key: string, max: number) => (input[key] === undefined ? undefined : text(input[key]).replace(/\s+/g, " ").slice(0, max));

  for (const [dateKey, timeKey, name] of [["tripDate", "tripTime", "pickup"], ["returnDate", "returnTime", "return"]] as const) {
    if (name === "return" && !original.returnJourney) continue;
    const date = str(dateKey, 10);
    const time = str(timeKey, 8)?.slice(0, 5);
    if (date !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !formatUkDate(date))) return bad(`Please enter a valid ${name} date.`);
    if (time !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return bad(`Please enter a valid ${name} time.`);
    if (date !== undefined && date !== original[dateKey]) changes[dateKey] = date;
    if (time !== undefined && time !== original[timeKey].slice(0, 5)) changes[timeKey] = time;
    if (changes[dateKey] !== undefined || changes[timeKey] !== undefined) {
      const at = parseLondonLocalDateTime(changes[dateKey] ?? original[dateKey], changes[timeKey] ?? original[timeKey]);
      if (!at) return bad(`Please enter a valid ${name} date and time.`);
      if (at.getTime() <= now.getTime()) return bad(`The new ${name} time must be in the future.`);
    }
  }
  // The browser's place id is never taken: the new address itself is measured on the server, so the price
  // always belongs to the address the owner sees.
  for (const [key, name] of [["pickupLabel", "pickup address"], ["dropoffLabel", "destination"]] as const) {
    const value = str(key, 300);
    if (value === undefined || value === text(original[key])) continue;
    if (value.length < 3) return bad(`Please choose a ${name} from the suggestions.`);
    changes[key] = value;
  }
  const next = applyBookingChange(original, changes);
  if (text(next.pickupLabel).toLowerCase() === text(next.dropoffLabel).toLowerCase()) return bad("Pickup and destination can't be the same.");
  if (next.returnJourney && next.returnDate && next.returnTime) {
    const out = parseLondonLocalDateTime(next.tripDate, next.tripTime);
    const back = parseLondonLocalDateTime(next.returnDate, next.returnTime);
    if (out && back && back.getTime() <= out.getTime()) return bad("The return journey must be after the outbound journey.");
  }
  for (const [key, min, max, error] of [
    ["passengers", 1, BOOKING_CHANGE_MAX_PASSENGERS, "Please choose a valid number of passengers."],
    ["suitcases", 0, BOOKING_CHANGE_MAX_SUITCASES, "Please choose a valid number of suitcases."],
    ["childSeats", 0, BOOKING_CHANGE_MAX_CHILD_SEATS, "Please choose a valid number of child seats."],
  ] as const) {
    if (input[key] === undefined) continue;
    const n = Number(input[key]);
    if (!Number.isInteger(n) || n < min || n > max) return bad(error);
    if (n !== original[key]) changes[key] = n;
  }
  for (const [key, max] of [["flightNumber", 16], ["returnFlightNumber", 16]] as const) {
    if (key === "returnFlightNumber" && !original.returnJourney) continue;
    const value = str(key, max)?.toUpperCase();
    if (value !== undefined && value !== text(original[key]).toUpperCase()) changes[key] = value;
  }
  const seatNotes = str("childSeatNotes", 200);
  if (seatNotes !== undefined && seatNotes !== text(original.childSeatNotes)) changes.childSeatNotes = seatNotes;
  const mobile = str("mobileNumber", 32);
  if (mobile !== undefined && mobile !== text(original.mobileNumber)) {
    if (mobile.replace(/\D/g, "").length < 7) return bad("Please enter a valid mobile number.");
    changes.mobileNumber = mobile;
  }
  const other = input.otherRequirements === undefined ? "" : text(input.otherRequirements).slice(0, 600);
  if (other) changes.otherRequirements = other;

  if (!Object.keys(changes).length) return bad("These details match your current booking, so there is nothing to change.");
  return { ok: true, changes };
}

export function bookingChangeStatusLabel(status: BookingChangeStatus): string {
  switch (status) {
    case "pending":
      return "Pending approval";
    case "alternative_proposed":
      return "Alternative offered";
    case "awaiting_payment":
      return "Approved, payment needed";
    case "applying":
      return "Being confirmed";
    case "finalised":
      return "Confirmed";
    case "rejected":
      return "Not approved";
    case "declined":
      return "Alternative declined";
    case "withdrawn":
      return "Withdrawn";
    case "expired":
      return "Expired";
  }
}

/** What the customer is told under the status. Always clear about which details stand. */
export function bookingChangeCustomerMessage(request: Pick<BookingChangeRequest, "status" | "rejectionReason">): string {
  switch (request.status) {
    case "pending":
      return BOOKING_CHANGE_RECEIVED_MESSAGE;
    case "alternative_proposed":
      return "We can’t do exactly what you asked, but we can offer the arrangements below. Your original booking stays confirmed unless you accept them.";
    case "awaiting_payment":
      return "We’ve approved your change. Your original booking stays confirmed and unchanged until the extra payment below is made.";
    case "applying":
      return "We’re confirming your change now. Please check back in a moment.";
    case "finalised":
      return "Your change is confirmed. We’ve emailed your updated booking confirmation.";
    case "rejected":
      return `We’re sorry, we can’t make this change. Your original booking remains confirmed and unchanged.${request.rejectionReason ? ` ${request.rejectionReason}` : ""}`;
    case "declined":
      return "You declined the alternative we offered. Your original booking remains confirmed and unchanged.";
    case "withdrawn":
      return "You withdrew this request. Your original booking remains confirmed and unchanged.";
    case "expired":
      return "This request has expired. Your original booking remains confirmed and unchanged.";
  }
}

const HOUR = 3_600_000;
/** The next pickup on the booking as it stands: the outbound one, or the return once that has gone. */
export function nextConfirmedPickup(j: Pick<BookingChangeJourney, "tripDate" | "tripTime" | "returnJourney" | "returnDate" | "returnTime">, now = new Date()): Date | null {
  const pickups = [parseLondonLocalDateTime(j.tripDate, j.tripTime), j.returnJourney && j.returnDate && j.returnTime ? parseLondonLocalDateTime(j.returnDate, j.returnTime) : null];
  return pickups.find((d): d is Date => Boolean(d && d.getTime() > now.getTime())) ?? null;
}

/** A request waits until the confirmed pickup it is about, and no longer. */
export function pendingChangeExpiry(original: BookingChangeJourney, now = new Date()): string {
  return (nextConfirmedPickup(original, now) ?? now).toISOString();
}

/** An extra payment, or an answer to an alternative: 24 hours, or the confirmed pickup if that is sooner. */
export const CHANGE_OFFER_HOURS = 24;
export function changeOfferExpiry(original: BookingChangeJourney, now = new Date()): string {
  return new Date(Math.min(now.getTime() + CHANGE_OFFER_HOURS * HOUR, Date.parse(pendingChangeExpiry(original, now)))).toISOString();
}

/** The time being asked for has itself gone by while the request was waiting. */
export function requestedTimeHasPassed(original: BookingChangeJourney, changes: BookingChangeFields, now = new Date()): boolean {
  const next = applyBookingChange(original, changes);
  const gone = (date: string, time: string) => (parseLondonLocalDateTime(date, time)?.getTime() ?? 0) <= now.getTime();
  return Boolean(
    ((changes.tripDate !== undefined || changes.tripTime !== undefined) && gone(next.tripDate, next.tripTime)) ||
      ((changes.returnDate !== undefined || changes.returnTime !== undefined) && gone(next.returnDate, next.returnTime)),
  );
}

/** Moves the pickup, so the customer is asked to agree that the cancellation deadline stays. */
export function movesThePickup(changes: BookingChangeFields): boolean {
  return changes.tripDate !== undefined || changes.tripTime !== undefined;
}

export function generateBookingChangeId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export const money = (gbp: number) => `£${(Math.round(gbp * 100) / 100).toFixed(2)}`;
