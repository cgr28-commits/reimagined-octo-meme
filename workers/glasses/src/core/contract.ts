/**
 * What the glasses are allowed to receive. The server builds this; the glasses only draw it.
 * Nothing here carries a phone number, an email address, a payment reference or an access key.
 */
export type GlassesRole = "owner" | "driver";

export const ALERT_KINDS = {
  booking: "New booking",
  short_notice: "Short-notice request",
  cancellation: "Cancellation",
  failed_booking: "Booking not completed",
  failed_payment: "Payment problem",
  olivia: "Phone quote missed",
  golf: "Golf enquiry",
  business_class: "Business Class enquiry",
  unassigned: "No driver assigned",
  customer: "Urgent customer message",
} as const;
export type AlertKind = keyof typeof ALERT_KINDS;

export type DriverAction = "start_tracking" | "arrived_pickup" | "start_journey" | "complete_journey";
export const DRIVER_ACTION_LABELS: Record<DriverAction, string> = {
  start_tracking: "On the way",
  arrived_pickup: "Arrived",
  start_journey: "Customer collected",
  complete_journey: "Journey completed",
};

export type JourneyView = {
  id: string;
  reference: string;
  passengerName: string | null;
  collectAt: string;
  collectFrom: string;
  /** Town or airport only: safe to show while details are hidden. */
  collectArea: string;
  destination: string;
  passengers: number;
  suitcases: number;
  vehicle: string;
  status: string;
  statusLabel: string;
  /** Owner only, and only with financial information switched on. */
  fare: { amount: string; payment: string } | null;
  /** Driver only: their own pay, never the customer fare. */
  driverPay: string | null;
  instructions: string;
  driverName: string | null;
  collection: {
    airport: string;
    flightNumber: string;
    bookedArrival: string | null;
    meetAndGreet: boolean;
    instructions: string;
  } | null;
  controls: { action: DriverAction; label: string }[];
  wifiNote: string | null;
};

export type AlertView = {
  id: string;
  kind: AlertKind;
  title: string;
  detail: string;
  at: string;
  urgent: boolean;
  journeyId: string | null;
};

export type SmartMatchView = {
  id: string;
  rating: "good" | "possible";
  provisional: boolean;
  collectFrom: string;
  destination: string;
  pickupAt: string | null;
  extraMiles: number | null;
  extraMinutes: number | null;
  emptyMilesSaved: number | null;
  /** Null with a reason when the existing rules would not price this journey. */
  fare: { offer: string; normal: string; saving: string; percent: number } | null;
  noFareReason: string | null;
};

export type MoneyView = {
  today: string;
  tomorrowConfirmed: string;
  week: string;
  month: string;
  outstandingCount: number;
  outstandingTotal: string | null;
  completed: { today: number; week: number; month: number };
};

/** A section is either data, switched off, or could not be loaded. Never a silent zero. */
export type Section<T> = { state: "ok"; data: T } | { state: "off"; reason: string } | { state: "failed" };

export type Snapshot = {
  version: 1;
  generatedAt: string;
  role: GlassesRole;
  wearer: string;
  writeEnabled: boolean;
  refreshSeconds: number;
  concealAfterSeconds: number;
  todayConfirmed: number;
  todayRemaining: number;
  nextJourneyId: string | null;
  todayJourneyIds: string[];
  collectionIds: string[];
  journeys: JourneyView[];
  alerts: Section<AlertView[]>;
  smartJourney: Section<SmartMatchView[]>;
  money: Section<MoneyView>;
};

export type DenyReason = "glasses_off" | "revoked" | "expired" | "driver_not_eligible" | "unknown_device";

export type ActionRequest = {
  journeyId: string;
  action: DriverAction;
  /** The status the wearer saw. A change since then stops the action. */
  expectedStatus: string;
  idempotencyKey: string;
  confirmed: boolean;
};
export type ActionResult =
  | { ok: true; duplicate: boolean; status: string; statusLabel: string }
  | { ok: false; reason: "writes_off" | "not_confirmed" | "not_yours" | "status_changed" | "not_allowed"; message: string };
