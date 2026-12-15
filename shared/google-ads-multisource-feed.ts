/**
 * Google Ads multi-source conversions: a second daily HTTPS file that supplements the existing
 * "Paid Booking" website-tag conversion action (owner decision, 5 Dec 2026).
 *
 * One row per eligible paid booking, keyed by the permanent MAT booking reference, which is the
 * exact transaction_id the website tag sends (verifiedPurchase in finalize-paid-checkout.ts).
 * Google matches rows to tag conversions by that ID, so a booking counts once whether or not the
 * customer reached the confirmation page; an unmatched row recovers a conversion the tag missed.
 *
 * This file never touches the existing PAID BOOKING-SERVER feed (google-ads-offline-feed.ts).
 *
 * Rules
 * - Only Stripe-verified paid bookings (checkout cs_…), never tests or amendment fixtures.
 * - Only bookings carrying a consented click ID (GCLID, GBRAID or WBRAID). Click IDs are stored
 *   only after the visitor accepted measurement cookies; "skipped_no_consent" records are never
 *   listed. No email, phone, IP or address is exported.
 * - Only bookings paid on or after the owner-set start date (no historical import), and within
 *   the last 55 days (Google applies value updates up to 55 days back).
 * - Value = money kept from the verified online payment, in pounds (GBP), i.e. the online amount
 *   paid minus refunds. Partial refunds lower the value.
 * - A cancelled or fully refunded booking is listed with value 0 only if an earlier file already
 *   listed it with a positive value, so the update corrects an existing conversion and a
 *   cancellation never creates a new one.
 */
import type { PaidBookingRecord } from "./paid-booking-record";

export const MULTISOURCE_FEED_LOOKBACK_DAYS = 55;

export const MULTISOURCE_FEED_HEADERS = [
  "Transaction ID",
  "Conversion Time",
  "Conversion Value",
  "Conversion Currency",
  "GCLID",
  "GBRAID",
  "WBRAID",
  "Ad User Data",
  "Ad Personalization",
] as const;

export type MultisourceFeedRow = {
  transactionId: string;
  conversionTime: string;
  value: number;
  currency: string;
  gclid: string;
  gbraid: string;
  wbraid: string;
};

/** What earlier files listed: transaction ID → last value sent. */
export type MultisourceExportLedger = Record<string, { firstListedAt: string; lastValue: number }>;

export type MultisourceFeedRecord = Pick<
  PaidBookingRecord,
  | "paymentReference"
  | "customerReference"
  | "checkoutId"
  | "createdAt"
  | "status"
  | "amount"
  | "currency"
  | "onlineAmountPaid"
  | "originalAmount"
  | "amountRefunded"
  | "attribution"
  | "isRefundTest"
  | "isAmendmentTestFixture"
  | "cancelledAt"
  | "refundedAt"
  | "operationalStatus"
  | "paymentStatus"
> & { googleAdsPaidConversionStatus?: string };

const CLICK_ID = /^[A-Za-z0-9_-]{10,300}$/;
const PAID_STATUSES = new Set(["confirmed", "partially_refunded", "refunded_active", "refunded", "cancelled"]);

const pence = (gbp: number) => Math.round(gbp * 100);

export function formatMultisourceTime(iso: string): string | null {
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return null;
  return `${time.toISOString().slice(0, 19).replace("T", " ")}+0000`;
}

/** The exact transaction_id the website tag sends for this booking. */
export function multisourceTransactionId(record: Pick<MultisourceFeedRecord, "customerReference" | "paymentReference">): string {
  return record.customerReference?.trim() || record.paymentReference.trim();
}

/** Online money kept, in pounds: verified online payment minus refunds (never below 0). */
export function multisourceValueGbp(record: MultisourceFeedRecord): number {
  const paid = [record.onlineAmountPaid, record.originalAmount, record.amount].find(
    (v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0,
  );
  if (!paid) return 0;
  const refunded = typeof record.amountRefunded === "number" && Number.isFinite(record.amountRefunded) ? record.amountRefunded : 0;
  return Math.max(0, pence(paid) - pence(refunded)) / 100;
}

function cancelledOrFullyRefunded(record: MultisourceFeedRecord): boolean {
  return (
    Boolean(record.cancelledAt) ||
    record.operationalStatus === "cancelled" ||
    record.paymentStatus === "fully_refunded" ||
    record.status === "refunded" ||
    record.status === "cancelled"
  );
}

export function multisourceRowFor(
  record: MultisourceFeedRecord,
  opts: { nowMs: number; startIso: string | null; ledger: MultisourceExportLedger },
): MultisourceFeedRow | null {
  if (!opts.startIso) return null; // not switched on: no rows at all
  if (record.isRefundTest || record.isAmendmentTestFixture) return null;
  if (!/^cs_(live|test)_/.test(String(record.checkoutId ?? ""))) return null; // Stripe-verified only
  if (/^cs_test_/.test(String(record.checkoutId))) return null; // never sandbox payments
  if (!PAID_STATUSES.has(String(record.status))) return null;
  if (record.googleAdsPaidConversionStatus === "skipped_no_consent") return null;

  const created = Date.parse(record.createdAt);
  if (!Number.isFinite(created)) return null;
  if (created < Date.parse(opts.startIso)) return null; // no historical import
  const age = opts.nowMs - created;
  if (age < 0 || age > MULTISOURCE_FEED_LOOKBACK_DAYS * 86_400_000) return null;

  const gclid = record.attribution?.gclid?.trim() ?? "";
  const gbraid = record.attribution?.gbraid?.trim() ?? "";
  const wbraid = record.attribution?.wbraid?.trim() ?? "";
  const ids = { gclid: CLICK_ID.test(gclid) ? gclid : "", gbraid: CLICK_ID.test(gbraid) ? gbraid : "", wbraid: CLICK_ID.test(wbraid) ? wbraid : "" };
  if (!ids.gclid && !ids.gbraid && !ids.wbraid) return null;

  const transactionId = multisourceTransactionId(record);
  if (!transactionId) return null;
  const conversionTime = formatMultisourceTime(record.createdAt);
  if (!conversionTime) return null;

  let value = cancelledOrFullyRefunded(record) ? 0 : multisourceValueGbp(record);
  if (value <= 0) {
    // Correct an existing conversion only; a cancellation never creates a new one.
    if (!(opts.ledger[transactionId]?.lastValue > 0)) return null;
    value = 0;
  }
  return {
    transactionId,
    conversionTime,
    value,
    currency: (record.currency || "GBP").toUpperCase(),
    ...ids,
  };
}

export function multisourceRows(
  records: MultisourceFeedRecord[],
  opts: { nowMs: number; startIso: string | null; ledger: MultisourceExportLedger },
): MultisourceFeedRow[] {
  const byId = new Map<string, MultisourceFeedRow>();
  for (const record of records) {
    const row = multisourceRowFor(record, opts);
    if (row && !byId.has(row.transactionId)) byId.set(row.transactionId, row);
  }
  return [...byId.values()].sort((a, b) => a.conversionTime.localeCompare(b.conversionTime));
}

function csvField(value: string): string {
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function buildMultisourceCsv(rows: MultisourceFeedRow[]): string {
  const lines = [
    MULTISOURCE_FEED_HEADERS.join(","),
    ...rows.map((row) =>
      [
        row.transactionId,
        row.conversionTime,
        row.value.toFixed(2),
        row.currency,
        row.gclid,
        row.gbraid,
        row.wbraid,
        // Click IDs are stored only after the visitor accepted measurement cookies.
        "Granted",
        "Granted",
      ]
        .map(csvField)
        .join(","),
    ),
  ];
  return `${lines.join("\r\n")}\r\n`;
}

/** Ledger after a successful fetch: remembers what each ID was last sent as. */
export function updateMultisourceLedger(
  ledger: MultisourceExportLedger,
  rows: MultisourceFeedRow[],
  nowIso: string,
): MultisourceExportLedger {
  const next: MultisourceExportLedger = { ...ledger };
  for (const row of rows) {
    next[row.transactionId] = { firstListedAt: ledger[row.transactionId]?.firstListedAt ?? nowIso, lastValue: row.value };
  }
  // Forget entries older than the window (plus a week) to keep the ledger small.
  const cutoff = Date.parse(nowIso) - (MULTISOURCE_FEED_LOOKBACK_DAYS + 7) * 86_400_000;
  for (const [id, entry] of Object.entries(next)) if (Date.parse(entry.firstListedAt) < cutoff) delete next[id];
  return next;
}
