/**
 * WhatsApp Message Centre: the list of automatic WhatsApp messages, their switches, the emergency
 * stop and the cost figures (owner approval, 20 Dec 2026). Light and pure: used by the Worker and by
 * the dashboard.
 *
 * Owner rules this module keeps:
 * - First deployment changes nothing: a message with no saved switch is ON, exactly as today.
 * - Essential booking and driver messages can only be switched off with a typed confirmation.
 * - The emergency stop needs a typed confirmation and says exactly what it stops.
 * - Prices and allowances are never built in. Figures come from the owner's own saved rates, each
 *   with where it came from. "Actual" figures are what WhatsApp itself reported on each message.
 */

export type CentreGroup = "Bookings" | "Driver updates" | "Airport and reminders" | "Quotes" | "Reviews and tips" | "Phone assistant";

export type CentreMessage = {
  /** Approved Meta template name (without _v2). */
  name: string;
  label: string;
  group: CentreGroup;
  when: string;
  /** Booking and driver messages customers rely on: switching off needs a typed confirmation. */
  essential: boolean;
  /** Has a personalised picture card when that feature is installed (separate draft PR). */
  pictureCard: boolean;
  /** Meta pricing category of the approved template. */
  category: "utility" | "marketing";
};

export const CENTRE_MESSAGES: readonly CentreMessage[] = [
  { name: "mat_booking_confirmed", label: "Booking confirmed", group: "Bookings", when: "Payment completed", essential: true, pictureCard: true, category: "utility" },
  { name: "mat_add_flight_number", label: "Flight number request", group: "Bookings", when: "Airport collection booked without a flight number", essential: true, pictureCard: true, category: "utility" },
  { name: "mat_driver_details", label: "Driver details", group: "Driver updates", when: "A driver accepts the job", essential: true, pictureCard: true, category: "utility" },
  { name: "mat_driver_on_the_way_live", label: "Driver on the way", group: "Driver updates", when: "Driver taps On the way", essential: true, pictureCard: true, category: "utility" },
  { name: "mat_driver_on_the_way", label: "Driver on the way (older wording)", group: "Driver updates", when: "Used only if the newer wording is unavailable", essential: true, pictureCard: true, category: "utility" },
  { name: "mat_driver_arrived", label: "Driver arrived", group: "Driver updates", when: "Driver taps Arrived (address pickup)", essential: true, pictureCard: true, category: "utility" },
  { name: "mat_driver_arrived_airport", label: "Driver arrived (airport)", group: "Driver updates", when: "Driver taps Arrived (airport pickup)", essential: true, pictureCard: true, category: "utility" },
  { name: "mat_airport_pickup", label: "Airport collection directions", group: "Airport and reminders", when: "Before an airport collection", essential: true, pictureCard: true, category: "utility" },
  { name: "mat_journey_reminder", label: "Journey reminder", group: "Airport and reminders", when: "Before an address pickup", essential: true, pictureCard: true, category: "utility" },
  { name: "mat_web_quote_link", label: "Website quote link", group: "Quotes", when: "Customer asks the website to send their quote", essential: false, pictureCard: false, category: "utility" },
  { name: "mat_quote_link", label: "Phone quote link", group: "Quotes", when: "Olivia promises a quote link on a call", essential: false, pictureCard: false, category: "utility" },
  { name: "mat_call_followup", label: "Call follow-up", group: "Phone assistant", when: "After a phone call without a booking", essential: false, pictureCard: false, category: "utility" },
  { name: "mat_review_request", label: "Review request", group: "Reviews and tips", when: "After a completed journey", essential: false, pictureCard: false, category: "marketing" },
  { name: "mat_tip_request", label: "Tip request", group: "Reviews and tips", when: "After a completed journey without a tip", essential: false, pictureCard: false, category: "utility" },
];

export const CENTRE_GROUPS: readonly CentreGroup[] = ["Bookings", "Driver updates", "Airport and reminders", "Quotes", "Phone assistant", "Reviews and tips"];

export function centreMessage(name: string): CentreMessage | undefined {
  return CENTRE_MESSAGES.find((m) => m.name === name);
}

/** What the emergency stop stops, and what it leaves running (shown before it is confirmed). */
export const EMERGENCY_STOP_STOPS = [
  "Every automatic WhatsApp template message listed here (bookings, driver updates, reminders, quotes, reviews, tips)",
  "Quote follow-ups and Save our details",
  "Personalised picture cards (nothing is drawn while stopped)",
];
export const EMERGENCY_STOP_KEEPS = [
  "The WhatsApp assistant still answers customers who message you",
  "Messages you type yourself in WhatsApp",
  "Bookings, payments and every email",
  "Your own owner alerts (booking approval)",
];
export const EMERGENCY_STOP_CONFIRM_WORD = "STOP";

export type CentreRates = {
  currency: "GBP";
  /** Per delivered message, as on the owner's WhatsApp invoice or Meta's rate card. Null = not set. */
  utility: number | null;
  marketing: number | null;
  service: number | null;
  /** Free service messages a month per number (Meta pricing page). Null = not set. */
  freeServicePerMonth: number | null;
  /** Provider's monthly fee (360dialog), in GBP as invoiced. Null = not set. */
  providerMonthly: number | null;
  /** Where the owner took these from, and when. */
  source: string;
  checkedAt: string | null;
};

export const EMPTY_RATES: CentreRates = {
  currency: "GBP",
  utility: null,
  marketing: null,
  service: null,
  freeServicePerMonth: null,
  providerMonthly: null,
  source: "",
  checkedAt: null,
};

export type CentreSettings = {
  /** Only messages switched OFF are listed; everything else is ON (today's behaviour). */
  off: Record<string, true>;
  emergencyStop: { on: boolean; at: string | null; reason: string };
  rates: CentreRates;
};

export const DEFAULT_CENTRE_SETTINGS: CentreSettings = { off: {}, emergencyStop: { on: false, at: null, reason: "" }, rates: EMPTY_RATES };

function rate(value: unknown, max: number): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= max ? Math.round(n * 10000) / 10000 : null;
}

export function parseCentreRates(raw: unknown): CentreRates {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    currency: "GBP",
    utility: rate(v.utility, 1),
    marketing: rate(v.marketing, 1),
    service: rate(v.service, 1),
    freeServicePerMonth: (() => {
      const n = rate(v.freeServicePerMonth, 100000);
      return n === null ? null : Math.floor(n);
    })(),
    providerMonthly: rate(v.providerMonthly, 1000),
    source: typeof v.source === "string" ? v.source.slice(0, 200) : "",
    checkedAt: typeof v.checkedAt === "string" ? v.checkedAt.slice(0, 40) : null,
  };
}

/** Anything unreadable keeps today's behaviour: every message on, no stop. */
export function parseCentreSettings(raw: unknown): CentreSettings {
  if (!raw || typeof raw !== "object") return { off: {}, emergencyStop: { ...DEFAULT_CENTRE_SETTINGS.emergencyStop }, rates: { ...EMPTY_RATES } };
  const v = raw as { off?: unknown; emergencyStop?: unknown; rates?: unknown };
  const off: Record<string, true> = {};
  if (v.off && typeof v.off === "object") {
    for (const [name, value] of Object.entries(v.off as Record<string, unknown>)) if (value === true && centreMessage(name)) off[name] = true;
  }
  const stop = (v.emergencyStop && typeof v.emergencyStop === "object" ? v.emergencyStop : {}) as Record<string, unknown>;
  return {
    off,
    emergencyStop: {
      on: stop.on === true,
      at: typeof stop.at === "string" ? stop.at : null,
      reason: typeof stop.reason === "string" ? stop.reason.slice(0, 200) : "",
    },
    rates: parseCentreRates(v.rates),
  };
}

/** Whether an automatic template may be sent. Unknown names (e.g. owner alerts) are never blocked. */
export function centreAllowsTemplate(settings: CentreSettings, name: string): boolean {
  const message = centreMessage(name);
  if (!message) return true;
  if (settings.emergencyStop.on) return false;
  return settings.off[name] !== true;
}

export type DeliveryStatus = "accepted" | "sent" | "delivered" | "read" | "failed";

const ORDER: Record<DeliveryStatus, number> = { accepted: 0, sent: 1, delivered: 2, read: 3, failed: 4 };

/** Delivery reports can arrive out of order: never go back from read to delivered. Failed always wins. */
export function nextDeliveryStatus(current: DeliveryStatus, update: DeliveryStatus): DeliveryStatus {
  if (current === "failed") return "failed";
  return ORDER[update] > ORDER[current] ? update : current;
}

export type BillRecord = { category: string; billable: boolean; type: string };

export type UsageSummary = {
  /** Messages WhatsApp reported a price for this month, by category. */
  actual: Record<string, { billable: number; free: number }>;
  /** Using the owner's saved rates; null where a rate is not set. */
  estimate: {
    byCategory: Record<string, number | null>;
    meta: number | null;
    provider: number | null;
    total: number | null;
    missing: string[];
  };
  /** Service messages counted against the free allowance (null if the allowance is not set). */
  freeService: { used: number; allowance: number | null };
};

/**
 * Month figures from the pricing WhatsApp sent with each message. "Actual" counts are WhatsApp's own
 * billable flags; money is only ever an estimate from the owner's saved rates.
 */
export function summariseUsage(bills: BillRecord[], rates: CentreRates): UsageSummary {
  const actual: UsageSummary["actual"] = {};
  for (const bill of bills) {
    const key = bill.category || "unknown";
    actual[key] ??= { billable: 0, free: 0 };
    if (bill.billable) actual[key]!.billable += 1;
    else actual[key]!.free += 1;
  }
  const rateFor = (category: string): number | null =>
    category === "utility" ? rates.utility : category === "marketing" ? rates.marketing : category === "service" ? rates.service : null;
  const byCategory: Record<string, number | null> = {};
  const missing: string[] = [];
  let meta: number | null = 0;
  for (const [category, counts] of Object.entries(actual)) {
    const r = rateFor(category);
    if (counts.billable === 0) {
      byCategory[category] = 0;
      continue;
    }
    if (r === null) {
      byCategory[category] = null;
      missing.push(category);
      meta = null;
      continue;
    }
    byCategory[category] = Math.round(counts.billable * r * 10000) / 10000;
    if (meta !== null) meta += byCategory[category]!;
  }
  if (meta !== null) meta = Math.round(meta * 100) / 100;
  const provider = rates.providerMonthly;
  if (provider === null) missing.push("provider monthly fee");
  const service = actual.service ?? { billable: 0, free: 0 };
  return {
    actual,
    estimate: { byCategory, meta, provider, total: meta !== null && provider !== null ? Math.round((meta + provider) * 100) / 100 : null, missing },
    freeService: { used: service.free, allowance: rates.freeServicePerMonth },
  };
}

/** A made-up value for each part of a template, for owner tests (no real customer, booking or number). */
export function fictionalTemplateParams(name: string): { body: string[]; button?: string } {
  const first = "Alex";
  const when = "Thu 14 Jan at 05:30";
  switch (name) {
    case "mat_booking_confirmed":
      return { body: [first, "MAT-0000", when, "Belfast City Hall, Belfast", "Dublin Airport"], button: "lookup" };
    case "mat_add_flight_number":
      return { body: [first, "MAT-0000", when], button: "lookup" };
    case "mat_driver_on_the_way_live":
      return { body: [first] };
    case "mat_driver_on_the_way":
      return { body: [first, "Belfast City Hall, Belfast", "05:30"] };
    case "mat_driver_details":
      return { body: [first, when, "Sam", "07700 900000", "Black Skoda Superb, reg AB12 ***"] };
    case "mat_driver_arrived":
      return { body: [first, "Belfast City Hall, Belfast"] };
    case "mat_driver_arrived_airport":
      return { body: [first, "Dublin Airport", "Test only: no directions needed."], button: "airports/dublin/" };
    case "mat_airport_pickup":
      return { body: [first, when, "Dublin Airport", "Test only: no directions needed."], button: "airports/dublin/" };
    case "mat_journey_reminder":
      return { body: [first, when, "Belfast City Hall, Belfast", "Dublin Airport"] };
    case "mat_web_quote_link":
      return { body: ["Belfast City Hall to Dublin Airport", when, "£0.00 (test)", "Thu 14 Jan"], button: "test" };
    case "mat_quote_link":
      return { body: [first, "Belfast City Hall to Dublin Airport", when, "£0.00 (test)", "2 hours"], button: "test" };
    case "mat_call_followup":
      return { body: [first, "Test only"] };
    case "mat_review_request":
      return { body: [first, "Thu 14 Jan"] };
    case "mat_tip_request":
      return { body: [first], button: "test" };
    default:
      return { body: [] };
  }
}

/** The last four digits only: the dashboard never receives a customer's full number. */
export function maskedPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 4 ? `•••${digits.slice(-4)}` : "•••";
}
