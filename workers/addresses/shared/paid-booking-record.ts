import type { PaidAnotherWay } from "./paid-another-way";
import type { CardBalanceState } from "./deposit-card-balance";
import type { MeetGreetUpgrade } from "./meet-greet-upgrade";
import type { RefundAuditEntry, PaidBookingMoneyStatus } from "./refund-ops";
import type { DateTimeAmendmentAuditEntry } from "./booking-amendment";
import type { AdsAttribution } from "./ads-attribution";
import type { CorrectedPickupMarker, UnsuccessfulPickupMarker } from "./unsuccessful-pickup";
import type { EmptyRunBookingChannel, EmptyRunLegDirection } from "./empty-run-record";

export type PaidBookingStatus = PaidBookingMoneyStatus;

/** Owner/customer audit entry when a paid booking is edited (never silently overwrite history). */
export type PaidBookingEditAuditEntry = {
  changedAt: string;
  field: string;
  previousValue: string;
  newValue: string;
  changedBy: "Owner" | "Customer" | "System";
};

/**
 * Full amendment event (material or schedule) — append-only audit trail.
 * Distinct from per-field editHistory; one entry per confirmed amendment.
 */
export type PaidBookingAmendmentEvent = {
  amendmentId: string;
  changedAt: string;
  changedBy: "Owner" | "Customer" | "System";
  before: Record<string, string | number | boolean | null | undefined>;
  after: Record<string, string | number | boolean | null | undefined>;
  previousFare?: number;
  newFare?: number;
  difference?: number;
  additionalPaymentAmount?: number;
  additionalPaymentReference?: string;
  refundAmount?: number;
  refundReference?: string;
  /** Owner kept a different agreed fare than the authoritative calculation. */
  ownerOverride?: {
    authoritativeFare: number;
    agreedFare: number;
    difference: number;
  };
  reasonNote?: string;
  confirmationEmailSentAt?: string;
  confirmationEmailError?: string;
  /** Idempotency key for payment/refund/email (stable per amendment). */
  idempotencyKey?: string;
};

/** Pending material amendment awaiting extra SumUp payment (higher fare). */
export type PendingBookingAmendment = {
  amendmentId: string;
  createdAt: string;
  /** ISO expiry — unpaid proposals must not be payable after this. */
  expiresAt: string;
  createdBy: "Owner" | "Customer";
  /**
   * When the owner approved this change. Required before a payment page can be made (21 Dec 2026).
   * Only an amendment started before that rule can be without it.
   */
  ownerApprovedAt?: string;
  /** The customer agreed, when asking for the change, that moving the booking keeps its deadline. */
  acceptsCancellationTerms?: boolean;
  proposed: Record<string, string | number | boolean | null | undefined>;
  previousFare: number;
  newFare: number;
  additionalPaymentAmount: number;
  checkoutId?: string;
  checkoutReference?: string;
  paymentUrl?: string;
  idempotencyKey: string;
  status: "awaiting_payment" | "abandoned" | "committed" | "expired";
};

/** Separate SumUp top-up payment for an amendment (never overwrites original paymentReference). */
export type PaidBookingAdditionalPayment = {
  amount: number;
  checkoutId: string;
  /** SumUp transaction / checkout reference for this top-up only. */
  paymentReference: string;
  amendmentId: string;
  paidAt: string;
  transactionId?: string;
  transactionCode?: string;
  /** "card-balance" = the balance on a deposit booking, paid by card link before the journey. */
  kind?: "card-balance";
  /**
   * Set when this payment was refunded against its own SumUp transaction (card balance),
   * outside the main refund engine, which only refunds the booking's first transaction.
   */
  refundedSeparatelyAt?: string;
  refundedSeparatelyGbp?: number;
};

/** Money refunded against extra payments' own transactions (not in amountRefunded). */
export function separatelyRefundedExtraPaymentsGbp(
  record: Pick<PaidBookingRecord, "additionalPayments">,
): number {
  return roundMoneyGbp(
    (record.additionalPayments ?? []).reduce(
      (sum, entry) => sum + (entry.refundedSeparatelyAt ? Number(entry.refundedSeparatelyGbp ?? entry.amount) || 0 : 0),
      0,
    ),
  );
}

export type PaidBookingRecord = {
  /**
   * Explicit booking type. "bespoke" = manually priced Event / Business Class
   * quotation (not an instant airport booking). Airport automations (return-offer
   * emails, airport pickup reminders) skip these. Missing = ordinary booking.
   */
  bookingType?: "bespoke";
  /** Bespoke quotation reference (MATNI-BQ-…) when bookingType is "bespoke". */
  bespokeQuoteReference?: string;
  /**
   * Golf Transfers: journey number / count within one paid golf booking. The master
   * record (journey 1) holds the whole payment; journeys 2+ are separate job records
   * with amount 0 that point at the master, so revenue is counted once.
   */
  golfJourneyNumber?: number;
  golfJourneyCount?: number;
  golfMasterPaymentReference?: string;
  /**
   * Concerts & Events: journey number / count within one paid event booking with more than one
   * journey (for example the trip to a concert and the collection afterwards). The master record
   * (journey 1) holds the whole payment and stays refundable through the normal refund flow.
   * Journeys 2+ are separate job records with amount 0 that carry eventMasterPaymentReference,
   * so revenue is counted once and each journey is assigned to a driver on its own.
   */
  eventJourneyNumber?: number;
  eventJourneyCount?: number;
  /** Journeys 2+ only: the master booking's payment reference. Never set on the master itself. */
  eventMasterPaymentReference?: string;
  /**
   * Golf master booking paid by bank transfer / cash (recorded by the owner), not
   * online. There is no Stripe payment behind it: refunds are made by the owner
   * outside the website.
   */
  manualPayment?: { methods: Array<"bank_transfer" | "cash">; receivedAt: string; references: string[] };
  pickupPlaceId?: string;
  dropoffPlaceId?: string;
  /**
   * Internal / SumUp reconciliation key (transaction code or checkout ref).
   * Not the customer-facing booking reference — see {@link customerReference}.
   */
  paymentReference: string;
  /**
   * Short customer-facing booking reference (MAT-4827).
   * Unique per booking; used on invoices, emails, and Manage Booking lookup.
   */
  customerReference?: string;
  /**
   * Opaque Manage Booking access token (unguessable). Used in email deep-links
   * as /manage-booking?token=… — never derived from MAT-#### or email.
   */
  manageBookingToken?: string;
  checkoutId: string;
  transactionId?: string;
  transactionCode?: string;
  /**
   * Current agreed / journey fare (may differ from money collected while a
   * refund-due or unpaid top-up is outstanding).
   */
  amount: number;
  currency: string;
  /**
   * Display of gross money collected from the customer (original + top-ups).
   * Must not be rewritten to a lower journey fare while refundDueAmount > 0.
   * After refunds, still typically shows gross collected; use amountRefunded
   * for money returned.
   */
  amountPaidLabel: string;
  /**
   * Original checkout amount at first payment (preserved when amendments add
   * top-ups or lower the journey fare). Defaults to first known collected amount.
   */
  originalAmount?: number;
  /** Append-only SumUp top-up payments for higher-fare amendments. */
  additionalPayments?: PaidBookingAdditionalPayment[];
  meetGreetUpgrades?: MeetGreetUpgrade[];
  /** Cumulative GBP already refunded via SumUp (authoritative money state). */
  amountRefunded?: number;
  /**
   * Refund due after a lower-fare amendment when automatic partial refund
   * was not completed — owner must process via refund UI.
   */
  refundDueAmount?: number;
  refundDueReason?: string;
  refundDueAt?: string;
  customerName: string;
  customerEmail: string;
  mobileNumber: string;
  tripLabel: string;
  pickupLabel: string;
  dropoffLabel: string;
  returnJourney: boolean;
  tripDate: string;
  tripTime: string;
  returnDate?: string;
  returnTime?: string;
  /** Snapshot of the original booked schedule (set on first date/time amendment). */
  originalTripDate?: string;
  originalTripTime?: string;
  /** Cancellation deadline already passed when the booking was next moved (shared/cancellation-deadline.ts). */
  nonRefundableSince?: string;
  /** The pickup whose deadline still applies, and whether the customer agreed to that rule. Same file. */
  deadlineTripDate?: string;
  deadlineTripTime?: string;
  deadlineRuleAgreed?: "booking" | "change";
  /** Count of customer self-service material amendments (quota). */
  dateTimeAmendmentCount?: number;
  /** Append-only date/time amendment history (customer + operator). */
  dateTimeAmendmentHistory?: DateTimeAmendmentAuditEntry[];
  /** Append-only full amendment events (material + schedule). */
  amendmentHistory?: PaidBookingAmendmentEvent[];
  /** In-flight higher-fare amendment awaiting extra payment. */
  pendingAmendment?: PendingBookingAmendment | null;
  /** Last automatic/manual updated confirmation attempt. */
  lastUpdatedConfirmationSentAt?: string;
  lastUpdatedConfirmationError?: string;
  lastUpdatedConfirmationAmendmentId?: string;
  /** Full trip details kept for resend / owner lookup. */
  flightNumber?: string;
  returnFlightNumber?: string;
  passengers?: number;
  suitcases?: number;
  childSeats?: number;
  childSeatNotes?: string;
  notes?: string;
  vehicle?: string;
  /**
   * How the customer paid. Missing = historic full online (treat as FULL_ONLINE).
   * DEPOSIT_CASH bookings keep these figures even if admin later disables the option.
   */
  paymentMethod?: "FULL_ONLINE" | "DEPOSIT_CASH" | "DEPOSIT_CARD_BALANCE";
  /** Final agreed fare after discounts and airport charges. */
  totalFare?: number;
  /** Card amount collected through SumUp (deposit or full fare). */
  onlineAmountPaid?: number;
  /** Cash still due to the driver. 0 for full online. */
  cashBalanceDue?: number;
  cashCollected?: boolean;
  cashCollectedAt?: string;
  cashCollectedBy?: string;
  /** DEPOSIT_CARD_BALANCE: card balance link / reminder / payment state. */
  cardBalance?: CardBalanceState;
  /** Snapshot of admin settings used at checkout — never recalculated later. */
  depositPercentUsed?: number;
  depositMinimumUsed?: number;
  journeyDistance?: string;
  journeyDuration?: string;
  isAirportTrip?: boolean;
  airportCode?: string;
  isFromAirport?: boolean;
  /** Customer Express choice — explicit, not inferred from final price. */
  expressDropOffSelected?: boolean;
  expressDropOffFee?: number;
  expressDropOffAirport?: "BFS" | "BHD" | null;
  /** "express" | "free" | "meet-greet" — stored for confirmation/resend clarity. */
  airportAccessOption?: "express" | "free" | "meet-greet" | null;
  outboundExpressDropOffSelected?: boolean;
  returnExpressDropOffSelected?: boolean;
  terminalAccessChoices?: import("./meet-greet").TerminalAccessChoices;
  terminalAccessVisits?: import("./meet-greet").QuotedAirportAccessLeg[];
  outboundAirportAccessOption?: "express" | "free" | "meet-greet" | null;
  returnAirportAccessOption?: "express" | "free" | "meet-greet" | null;
  meetGreetFeeGbp?: number;
  outboundAirportAccessChargeGbp?: number;
  returnAirportAccessChargeGbp?: number;
  /** Dublin Airport arrival terminal for pickup instructions. Never guessed. */
  dublinArrivalTerminal?: "T1" | "T2" | null;
  dublinArrivalTerminalSource?: "flight" | "owner" | "unresolved";
  returnDublinArrivalTerminal?: "T1" | "T2" | null;
  returnDublinArrivalTerminalSource?: "flight" | "owner" | "unresolved";
  termsAcceptedAt?: string;
  termsVersion?: string;
  /** Cancellation / checkout policy version shown beside Terms acceptance. */
  cancellationPolicyVersion?: string;
  /** Consented campaign attribution retained for owner reporting. */
  attribution?: AdsAttribution;
  /** Optional "How did you hear about us?" answer from the booking form. */
  heardAbout?: string;
  /**
   * Server-side Google Ads Paid Booking click conversion (UploadClickConversions).
   * Set only after SumUp PAID finalize attempts an upload — used for idempotency.
   */
  googleAdsPaidConversionSentAt?: string;
  /**
   * Whether the booking confirmation emails were actually sent when the payment was
   * confirmed. Absent on older bookings (treated as sent).
   */
  confirmationEmails?: { customerSent: boolean; ownerSent: boolean; at: string };
  googleAdsPaidConversionOrderId?: string;
  googleAdsPaidConversionStatus?:
    | "sent"
    | "skipped_no_click_id"
    | "skipped_not_configured"
    | "skipped_duplicate"
    | "queued_daily_file"
    | "skipped_daily_file_unsupported"
    | "failed";
  googleAdsPaidConversionLastError?: string;
  googleAdsPaidConversionClickIdType?: "gclid" | "gbraid" | "wbraid";
  trackingToken?: string;
  calendarEventIds: string[];
  /** Per-leg Google Calendar event ids — never cancel the other id. */
  calendarEventIdsByLeg?: {
    outbound?: string;
    return?: string;
  };
  /** Legs cancelled individually while the shared checkout remains. */
  cancelledLegs?: Array<"outbound" | "return">;
  outboundCancelledAt?: string;
  returnCancelledAt?: string;
  /**
   * Combined compatibility status.
   * Prefer operationalStatus + paymentStatus when present.
   */
  status: PaidBookingStatus;
  /** Journey/calendar/tracking state — independent of refund money. */
  operationalStatus?: "confirmed" | "cancelled" | "unsuccessful_pickup";
  /**
   * Journeys closed as an unsuccessful pickup (one per leg). The payment, amendment
   * and journey fields are left exactly as they were; the incident itself is in the database.
   */
  unsuccessfulPickups?: UnsuccessfulPickupMarker[];
  /** Incidents closed by mistake and corrected. The journey is active again; the incident is kept. */
  correctedPickups?: CorrectedPickupMarker[];
  /** SumUp money state — independent of journey cancel. */
  paymentStatus?: "paid" | "partially_refunded" | "fully_refunded";
  createdAt: string;
  refundedAt?: string;
  cancelledAt?: string;
  refundAmountLabel?: string;
  /** Append-only refund / cancellation audit trail (no secrets). */
  refundHistory?: RefundAuditEntry[];
  /** Refunds Stripe accepted and later failed. Already taken off amountRefunded; listed so it happens once. */
  /** Paid to the customer outside Stripe after a refund failed (shared/paid-another-way.ts). Counted in amountRefunded. */
  refundsPaidAnotherWay?: PaidAnotherWay[];
  refundsFailedAtProcessor?: Array<{ id: string; amount: number; at: string }>;
  /** Owner/customer edit history (append-only). */
  editHistory?: PaidBookingEditAuditEntry[];
  /** Personal quote code when this booking used an individually agreed fare. */
  personalQuoteCode?: string;
  /** Website fare before personal quote (audit). */
  standardWebsiteAmount?: number;
  /** Authorised personal-quote fare (audit). */
  personalQuotedAmount?: number;
  /**
   * Owner-only live £1 SumUp refund smoke-test record.
   * Must never appear as a real customer journey / Upcoming Job.
   */
  isRefundTest?: boolean;
  /**
   * Owner-seeded Manage Booking amendment fixture (no SumUp charge).
   * Fully-paid for same-fare amendment tests only — never a live card payment.
   * Must never appear as a real customer journey / Upcoming Job.
   */
  isAmendmentTestFixture?: boolean;
  /** Original paid booking that generated a follow-up return offer. */
  returnOfferOriginalPaymentReference?: string;
  returnOfferSavingGbp?: number;
  /** Email promo code redeemed by this booking (owner reporting + cancellation reinstatement). */
  promoCode?: string;
  promoCodeDiscountRate?: number;
  promoCodeSavingGbp?: number;
  promoEligibleVehicleFareGbp?: number;
  /**
   * Empty Run special price (Phase 0 safety fix): set on bookings paid at the discount, so the
   * owner can see which bookings used it, what the standard fare was, and which booking
   * created the empty journey. Bookings made before the fix have none of these.
   */
  emptyRunSavingGbp?: number;
  emptyRunNormalAmountGbp?: number;
  emptyRunSourceBookingId?: string;
  emptyRunDirection?: EmptyRunLegDirection;
  emptyRunChannel?: EmptyRunBookingChannel;
  emptyRunRecordedAt?: string;
  /** Smart Journey fare (Stage 2c): the agreed price and times. Absent on other bookings. */
  smartJourney?: import("./smart-journey-booking").SmartJourneyBookingFields;
  /**
   * Per-leg fares for return bookings (owner ops / earned revenue).
   * Optional and non-breaking — historic records may omit these.
   * Never invent a 50/50 split when these are missing.
   */
  outboundFare?: number;
  returnFare?: number;
  /** Set when the outbound tracking job is marked completed. */
  outboundCompletedAt?: string;
  /** Set when the return tracking job is marked completed. */
  returnCompletedAt?: string;
  /** Optional pricing snapshot used only to recover persisted per-leg fares. */
  quoteSnapshot?: Record<string, unknown>;
  /**
   * Operational route snapshot captured at quote/payment time.
   * Optional — historic bookings may omit coordinates.
   */
  pickupLat?: number | null;
  pickupLng?: number | null;
  dropoffLat?: number | null;
  dropoffLng?: number | null;
  routeDistanceKm?: number | null;
  routeDurationMinutes?: number | null;
  /** Road time of the return route, when measured separately (16 Dec 2026). */
  returnRouteDurationMinutes?: number | null;
  /** Confirmed Smart Return parent — used if that parent is later cancelled. */
  smartReturnParentPaymentRef?: string;
  smartReturnLinkedFareGbp?: number;
  smartReturnStandaloneMinGbp?: number;
  smartReturnReviewRequired?: boolean;
  smartReturnParentCancelledAt?: string;
};

/** Default driver label when no other driver is assigned (multi-driver capable later). */
export const PRIMARY_DRIVER_LABEL = "Owner / Primary Driver";

export function resolveAssignedDriverLabel(assignedDriverName?: string | null): string {
  const trimmed = assignedDriverName?.trim();
  return trimmed || PRIMARY_DRIVER_LABEL;
}

export function paidBookingRefKey(paymentReference: string): string {
  return `booking:ref:${paymentReference.trim()}`;
}

/** Secondary index: short customer ref MAT-#### → paymentReference. */
export function paidBookingCustomerRefKey(customerReference: string): string {
  return `booking:customer-ref:${customerReference.trim().toUpperCase()}`;
}

/** Secondary index: opaque manage-booking token → paymentReference. */
export function paidBookingManageTokenKey(token: string): string {
  return `booking:manage-token:${token.trim().toLowerCase()}`;
}

/** Secondary index so confirm/webhook can find a paid booking by SumUp checkout id. */
export function paidBookingCheckoutKey(checkoutId: string): string {
  return `booking:checkout:${checkoutId.trim()}`;
}

/** London calendar day index for owner listing of recent SumUp pays. */
export function paidBookingCreatedDayIndexKey(day: string): string {
  return `booking:created:${day.trim()}`;
}

/** London calendar day index by journey/pickup date (Upcoming Jobs). */
export function paidBookingTripDayIndexKey(day: string): string {
  return `booking:trip:${day.trim()}`;
}

/** Append-only index of owner £1 live refund-test payment references. */
export function paidBookingRefundTestIndexKey(): string {
  return "booking:refund-test:index";
}

/** Index of owner-seeded same-fare amendment test fixtures (no SumUp). */
export function paidBookingAmendmentTestIndexKey(): string {
  return "booking:amendment-test:index";
}

/** KV key for a pending material amendment awaiting extra payment. */
export function pendingBookingAmendmentKey(amendmentId: string): string {
  return `pending-amendment:${amendmentId.trim()}`;
}

function roundMoneyGbp(amount: number): number {
  return Math.round(amount * 100) / 100;
}

function parsePaidLabel(label: string | undefined | null): number | null {
  if (!label) return null;
  const match = label.replace(/,/g, "").match(/(\d+(?:\.\d{1,2})?)/);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) && n >= 0 ? roundMoneyGbp(n) : null;
}

/** Current journey / agreed fare on the booking. */
export function journeyFareOf(
  record: Pick<PaidBookingRecord, "amount">,
): number {
  return typeof record.amount === "number" && Number.isFinite(record.amount)
    ? roundMoneyGbp(record.amount)
    : 0;
}

/**
 * Gross money actually collected (original checkout + amendment top-ups).
 * Does not subtract refunds — use {@link netAmountRetainedOf} for that.
 */
export function grossAmountCollectedOf(
  record: Pick<
    PaidBookingRecord,
    "originalAmount" | "amount" | "amountPaidLabel" | "additionalPayments"
  >,
): number {
  const additional = (record.additionalPayments ?? []).reduce(
    (sum, entry) => sum + (Number(entry.amount) || 0),
    0,
  );
  if (
    typeof record.originalAmount === "number" &&
    Number.isFinite(record.originalAmount) &&
    record.originalAmount >= 0
  ) {
    return roundMoneyGbp(record.originalAmount + additional);
  }
  const fromLabel = parsePaidLabel(record.amountPaidLabel);
  if (fromLabel != null && fromLabel > 0) {
    return fromLabel;
  }
  if (typeof record.amount === "number" && record.amount > 0) {
    return roundMoneyGbp(record.amount);
  }
  return 0;
}

export function amountActuallyRefundedOf(
  record: Pick<PaidBookingRecord, "amountRefunded" | "status" | "amount" | "amountPaidLabel" | "originalAmount" | "additionalPayments">,
): number {
  if (typeof record.amountRefunded === "number" && record.amountRefunded >= 0) {
    return roundMoneyGbp(record.amountRefunded);
  }
  if (record.status === "refunded" || record.status === "refunded_active") {
    return grossAmountCollectedOf(record);
  }
  return 0;
}

/** Gross collected minus amount actually refunded via SumUp. */
export function netAmountRetainedOf(
  record: Pick<
    PaidBookingRecord,
    | "originalAmount"
    | "amount"
    | "amountPaidLabel"
    | "additionalPayments"
    | "amountRefunded"
    | "status"
  >,
): number {
  return roundMoneyGbp(
    Math.max(
      0,
      grossAmountCollectedOf(record) -
        amountActuallyRefundedOf(record) -
        separatelyRefundedExtraPaymentsGbp(record),
    ),
  );
}

/**
 * How much more should be refunded so net retained matches the journey fare.
 * Zero when the customer still owes a top-up or accounts already match.
 */
export function refundDueToAlignWithJourneyFare(
  record: Pick<
    PaidBookingRecord,
    | "originalAmount"
    | "amount"
    | "amountPaidLabel"
    | "additionalPayments"
    | "amountRefunded"
    | "status"
  >,
  journeyFare: number = journeyFareOf(record),
): number {
  return roundMoneyGbp(Math.max(0, netAmountRetainedOf(record) - journeyFare));
}

/** Fare note for updated confirmation before a refund has been issued. */
export function buildLowerFareAmendmentFareNote(input: {
  newFare: number;
  refundDue: number;
}): string {
  return (
    `Updated journey price: £${input.newFare.toFixed(2)}\n` +
    `Refund due: £${input.refundDue.toFixed(2)}`
  );
}
