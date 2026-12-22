/**
 * Deposit + Cash payment option.
 * Server/Worker is authoritative. Browser-sent percent/minimum/deposit is ignored.
 * Changing admin settings never recalculates existing or in-progress bookings.
 */

import {
  formatGbpAmount,
  formatGbpAmountExact,
  gbpToPence,
  isWholePoundGbp,
  penceToGbp,
  roundGbp,
} from "./gbp";

export const PAYMENT_METHOD_FULL_ONLINE = "FULL_ONLINE" as const;
export const PAYMENT_METHOD_DEPOSIT_CASH = "DEPOSIT_CASH" as const;

/** Deposit by card now, balance by card link before the journey (see deposit-card-balance.ts). */
export const PAYMENT_METHOD_DEPOSIT_CARD_BALANCE = "DEPOSIT_CARD_BALANCE" as const;

export type PaymentMethod =
  | typeof PAYMENT_METHOD_FULL_ONLINE
  | typeof PAYMENT_METHOD_DEPOSIT_CASH
  | typeof PAYMENT_METHOD_DEPOSIT_CARD_BALANCE;

export const DEFAULT_DEPOSIT_CASH_ENABLED = false;
export const DEFAULT_DEPOSIT_PERCENT = 20;
export const DEFAULT_DEPOSIT_MINIMUM_GBP = 15;

export const MIN_DEPOSIT_PERCENT = 10;
export const MAX_DEPOSIT_PERCENT = 50;
export const MIN_DEPOSIT_MINIMUM_GBP = 5;
export const MAX_DEPOSIT_MINIMUM_GBP = 100;

/** Hide Deposit + Cash when the deposit would cover almost the whole fare. */
export const DEPOSIT_CASH_MAX_SHARE = 0.95;

export type DepositCashSettings = {
  enabled: boolean;
  percent: number;
  minimumGbp: number;
};

export type DepositCashSnapshot = {
  paymentMethod: typeof PAYMENT_METHOD_DEPOSIT_CASH;
  totalFare: number;
  onlineAmountPaid: number;
  cashBalanceDue: number;
  depositPercentUsed: number;
  depositMinimumUsed: number;
};

export type DepositCashQuote = {
  eligible: boolean;
  totalFare: number;
  depositGbp: number;
  cashDueGbp: number;
  percentUsed: number;
  minimumUsed: number;
};

export const DEPOSIT_CASH_CHOOSE_HEADING = "Choose how you'd like to pay";
export const DEPOSIT_CASH_OPTION_LABEL = "Deposit + Cash";
export const DEPOSIT_CASH_BADGE = "Pay less today";
export const DEPOSIT_CASH_SUPPORTING =
  "Secure your booking with a deposit and pay the remaining balance in cash.";
export const FULL_ONLINE_OPTION_LABEL = "Pay in Full Online";
export const FULL_ONLINE_SUPPORTING = "Secure card payment.";
export const DEPOSIT_CASH_SUMMARY_HEADING = "Payment summary";
export const DEPOSIT_CASH_SELECTED_HEADING = "Deposit + Cash selected";
export const PAYMENT_DETAILS_HEADING = "Payment details";
export const SECURE_SUMUP_LINE = "Secure card payment";
export const CASH_SELECTED_CARD_UNAVAILABLE =
  "Card payment is not available for the remaining balance, so please have the cash available before your pickup.";
export const REMAINING_BALANCE_CASH_ONLY =
  "The remaining balance must be paid in cash. Card payment is not available for the remaining balance.";
export const CASH_AGREEMENT_REQUIRED_MESSAGE =
  "Please confirm you understand the remaining balance must be paid in cash and cannot be paid by card.";

/** Display-only two-decimal GBP for Deposit + Cash customer copy. */
export function formatDepositCashGbp(amount: number): string {
  return formatGbpAmountExact(amount);
}

export function defaultDepositCashSettings(): DepositCashSettings {
  return {
    enabled: DEFAULT_DEPOSIT_CASH_ENABLED,
    percent: DEFAULT_DEPOSIT_PERCENT,
    minimumGbp: DEFAULT_DEPOSIT_MINIMUM_GBP,
  };
}

export function parseDepositPercentInput(value: unknown): number | null {
  if (typeof value === "boolean" || value == null) return null;
  const raw =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value.trim())
        : NaN;
  if (!Number.isFinite(raw)) return null;
  const rounded = Math.round(raw);
  if (Math.abs(raw - rounded) > 1e-9) return null;
  if (rounded < MIN_DEPOSIT_PERCENT || rounded > MAX_DEPOSIT_PERCENT) return null;
  return rounded;
}

export function parseDepositMinimumInput(value: unknown): number | null {
  if (typeof value === "boolean" || value == null) return null;
  const raw =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value.trim().replace(/^£/, ""))
        : NaN;
  if (!Number.isFinite(raw)) return null;
  const rounded = roundGbp(raw);
  if (rounded < MIN_DEPOSIT_MINIMUM_GBP || rounded > MAX_DEPOSIT_MINIMUM_GBP) return null;
  return rounded;
}

export function normalizeDepositCashSettings(raw: unknown): DepositCashSettings {
  const defaults = defaultDepositCashSettings();
  if (!raw || typeof raw !== "object") return defaults;
  const input = raw as Partial<DepositCashSettings> & {
    depositCashEnabled?: unknown;
    depositPercent?: unknown;
    depositMinimumGbp?: unknown;
  };
  const percent =
    parseDepositPercentInput(input.percent) ??
    parseDepositPercentInput(input.depositPercent) ??
    defaults.percent;
  const minimumGbp =
    parseDepositMinimumInput(input.minimumGbp) ??
    parseDepositMinimumInput(input.depositMinimumGbp) ??
    defaults.minimumGbp;
  return {
    enabled: input.enabled === true || input.depositCashEnabled === true,
    percent,
    minimumGbp,
  };
}

export function parseDepositCashSettingsInput(raw: unknown): DepositCashSettings {
  if (!raw || typeof raw !== "object") {
    throw new Error("Deposit + Cash settings are required.");
  }
  const input = raw as Record<string, unknown>;
  const enabledRaw = input.enabled ?? input.depositCashEnabled;
  if (enabledRaw !== true && enabledRaw !== false) {
    throw new Error("Deposit + Cash must be enabled or disabled.");
  }
  const percent = parseDepositPercentInput(input.percent ?? input.depositPercent);
  if (percent == null) {
    throw new Error(
      `Deposit percentage must be a whole number between ${MIN_DEPOSIT_PERCENT} and ${MAX_DEPOSIT_PERCENT}.`,
    );
  }
  const minimumGbp = parseDepositMinimumInput(input.minimumGbp ?? input.depositMinimumGbp);
  if (minimumGbp == null) {
    throw new Error(
      `Minimum deposit must be between ${formatGbpAmount(MIN_DEPOSIT_MINIMUM_GBP)} and ${formatGbpAmount(MAX_DEPOSIT_MINIMUM_GBP)}.`,
    );
  }
  return { enabled: enabledRaw === true, percent, minimumGbp };
}

export function isPaymentMethod(value: unknown): value is PaymentMethod {
  return (
    value === PAYMENT_METHOD_FULL_ONLINE ||
    value === PAYMENT_METHOD_DEPOSIT_CASH ||
    value === PAYMENT_METHOD_DEPOSIT_CARD_BALANCE
  );
}

export function normalizePaymentMethod(value: unknown): PaymentMethod {
  if (value === PAYMENT_METHOD_DEPOSIT_CASH) return PAYMENT_METHOD_DEPOSIT_CASH;
  if (value === PAYMENT_METHOD_DEPOSIT_CARD_BALANCE) return PAYMENT_METHOD_DEPOSIT_CARD_BALANCE;
  return PAYMENT_METHOD_FULL_ONLINE;
}

export function isDepositCashPaymentMethod(value: unknown): boolean {
  return value === PAYMENT_METHOD_DEPOSIT_CASH;
}

/**
 * Calculate a deposit from the FINAL fare (after return discount + airport charges).
 * cashDue + deposit always equals the exact total.
 *
 * After the configured percent/minimum base deposit, leftover cash pence are
 * moved into the online deposit so cashBalanceDue is always a whole pound.
 * The total fare is never changed. Existing bookings keep their snapshots.
 */
export function calculateDepositCashQuote(
  finalFareGbp: number,
  settings: DepositCashSettings,
): DepositCashQuote {
  const totalFare = roundGbp(finalFareGbp);
  const percentUsed = settings.percent;
  const minimumUsed = roundGbp(settings.minimumGbp);
  if (!Number.isFinite(totalFare) || totalFare <= 0) {
    return {
      eligible: false,
      totalFare,
      depositGbp: 0,
      cashDueGbp: 0,
      percentUsed,
      minimumUsed,
    };
  }
  const percentAmount = roundGbp((totalFare * percentUsed) / 100);
  const baseDepositGbp = roundGbp(Math.max(percentAmount, minimumUsed));
  const totalPence = gbpToPence(totalFare);
  let depositPence = Math.min(gbpToPence(baseDepositGbp), totalPence);
  let cashPence = totalPence - depositPence;
  const leftoverCashPence = cashPence > 0 ? cashPence % 100 : 0;
  if (leftoverCashPence > 0) {
    depositPence += leftoverCashPence;
    cashPence -= leftoverCashPence;
  }
  if (depositPence > totalPence || cashPence < 0) {
    depositPence = totalPence;
    cashPence = 0;
  }
  const depositGbp = penceToGbp(depositPence);
  const cashDueGbp = penceToGbp(cashPence);
  const eligible =
    cashDueGbp >= 0.01 &&
    isWholePoundGbp(cashDueGbp) &&
    depositPence + cashPence === totalPence &&
    depositGbp + 0.001 < totalFare * DEPOSIT_CASH_MAX_SHARE;
  return {
    eligible,
    totalFare,
    depositGbp,
    cashDueGbp,
    percentUsed,
    minimumUsed,
  };
}

export function snapshotDepositCash(quote: DepositCashQuote): DepositCashSnapshot {
  return {
    paymentMethod: PAYMENT_METHOD_DEPOSIT_CASH,
    totalFare: quote.totalFare,
    onlineAmountPaid: quote.depositGbp,
    cashBalanceDue: quote.cashDueGbp,
    depositPercentUsed: quote.percentUsed,
    depositMinimumUsed: quote.minimumUsed,
  };
}

export function depositCashAmountsMatch(
  snapshot: Pick<DepositCashSnapshot, "totalFare" | "onlineAmountPaid" | "cashBalanceDue">,
): boolean {
  return (
    roundGbp(snapshot.onlineAmountPaid + snapshot.cashBalanceDue) ===
    roundGbp(snapshot.totalFare)
  );
}

export function paidBookingConversionValueGbp(record: {
  totalFare?: number | null;
  amount?: number | null;
}): number {
  if (typeof record.totalFare === "number" && record.totalFare > 0) {
    return roundGbp(record.totalFare);
  }
  if (typeof record.amount === "number" && record.amount > 0) {
    return roundGbp(record.amount);
  }
  return 0;
}

export function remainingCashDueGbp(record: {
  paymentMethod?: string | null;
  cashBalanceDue?: number | null;
  cashCollected?: boolean | null;
}): number {
  if (!isDepositCashPaymentMethod(record.paymentMethod)) return 0;
  if (record.cashCollected === true) return 0;
  const due = Number(record.cashBalanceDue);
  return Number.isFinite(due) && due > 0 ? roundGbp(due) : 0;
}

/**
 * Cash the driver collects on one leg. Return bookings split the balance
 * half each in whole pounds; an odd pound goes on the outbound leg.
 */
export function cashDueForLegGbp(
  cashDueGbp: number,
  returnJourney: boolean,
  leg: "outbound" | "return",
): number {
  const totalPence = gbpToPence(cashDueGbp);
  if (!Number.isFinite(totalPence) || totalPence <= 0) return 0;
  if (!returnJourney) return penceToGbp(totalPence);
  const returnPence = Math.floor(totalPence / 200) * 100;
  return penceToGbp(leg === "return" ? returnPence : totalPence - returnPence);
}

export function journeyReminderCashLine(cashDueGbp: number): string {
  return `Please have ${formatDepositCashGbp(cashDueGbp)} in cash ready for your driver. Card payment is not available for the remaining balance.`;
}

export function cashDueOnTheDayCopy(cashDueGbp: number): string {
  return `Please have ${formatDepositCashGbp(cashDueGbp)} in cash available for your driver on the day.`;
}

export function cashSelectedRemainingSentence(cashDueGbp: number): string {
  return `The remaining ${formatDepositCashGbp(cashDueGbp)} must be paid in cash to your driver on the day.`;
}

export function cashSelectedBody(cashDueGbp: number): string {
  return `${cashSelectedRemainingSentence(cashDueGbp)} ${CASH_SELECTED_CARD_UNAVAILABLE}`;
}

export function cashAgreementLabel(cashDueGbp: number): string {
  return `I understand that the remaining ${formatGbpAmount(cashDueGbp)} must be paid in cash to my driver on the day.`;
}

export function depositPayButtonLabel(depositGbp: number): string {
  return `Pay ${formatDepositCashGbp(depositGbp)} Deposit & Confirm Booking`;
}

export function fullPayButtonLabel(totalGbp: number): string {
  return `Pay ${formatDepositCashGbp(totalGbp)} & Confirm Booking`;
}

export function nothingToPayOnTheDayLabel(): string {
  return "Nothing to pay on the day";
}

export function cashOnTheDayCardLabel(cashDueGbp: number): string {
  return `${formatDepositCashGbp(cashDueGbp)} CASH on the day`;
}

export function todayPayLabel(amountGbp: number): string {
  return `${formatDepositCashGbp(amountGbp)} today`;
}

export function paymentSummaryTotalFareLabel(totalGbp: number): string {
  return `Total fare: ${formatDepositCashGbp(totalGbp)}`;
}

export function paymentSummaryPayTodayDepositLabel(depositGbp: number): string {
  return `Pay today (deposit): ${formatDepositCashGbp(depositGbp)}`;
}

export function paymentSummaryCashDueLabel(cashDueGbp: number): string {
  return `Cash due on the day: ${formatDepositCashGbp(cashDueGbp)}`;
}

export function bookingTotalLabel(totalGbp: number): string {
  return `Booking total: ${formatDepositCashGbp(totalGbp)}`;
}

export function depositPaidOnlineLabel(depositGbp: number): string {
  return `Deposit paid online: ${formatDepositCashGbp(depositGbp)}`;
}

export type PublicDepositCashOffer = {
  enabled: boolean;
  eligible: boolean;
  percent: number;
  minimumGbp: number;
  totalFare: number;
  depositGbp: number;
  cashDueGbp: number;
};

export function publicDepositCashOffer(
  finalFareGbp: number,
  settings: DepositCashSettings,
): PublicDepositCashOffer {
  const quote = calculateDepositCashQuote(finalFareGbp, settings);
  return {
    enabled: settings.enabled === true,
    eligible: settings.enabled === true && quote.eligible,
    percent: quote.percentUsed,
    minimumGbp: quote.minimumUsed,
    totalFare: quote.totalFare,
    depositGbp: quote.depositGbp,
    cashDueGbp: quote.cashDueGbp,
  };
}

/**
 * What the WhatsApp assistant is told about paying, from today's settings. Bookings already made on a deposit
 * keep their own arrangements whatever the switches say.
 */
export function paymentOptionsAssistantNote(settings: { depositCash: { enabled: boolean }; cardBalanceDeposit: { enabled: boolean } } | null): string {
  const existing = "Customers who have already booked with a deposit keep that arrangement and still pay their remaining balance as agreed.";
  if (!settings) {
    return `How new customers pay right now: the options are shown at checkout. Do not promise that a deposit is available. ${existing}`;
  }
  const offered = [
    settings.cardBalanceDeposit.enabled ? "a 20% card deposit with the balance by card later, on journeys at least 30 days ahead where the checkout offers it" : "",
    settings.depositCash.enabled ? "Deposit + Cash, on website instant quotes where the checkout offers it" : "",
  ].filter(Boolean);
  return offered.length
    ? `How new customers pay right now: in full online, or ${offered.join("; or ")}. Do not offer any other deposit. ${existing}`
    : `How new customers pay right now: new online bookings are paid in full when booking. NO deposit option is available, so never offer or suggest one, even if the general information mentions deposits. ${existing}`;
}
