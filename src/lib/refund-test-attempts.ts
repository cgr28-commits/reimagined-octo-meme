/**
 * Refund Test (Stripe test mode): one request id per refund attempt.
 *
 * An attempt is created when the owner presses Refund, saved BEFORE the request is sent, and
 * kept with its payment reference and amount (in pence) until the page sees Stripe's answer.
 * It survives a page reload (localStorage). If the reply is lost or times out, Retry sends the
 * same id, so Stripe returns the original refund instead of making a second one. A new id is
 * only made when the owner explicitly starts a separate refund.
 */

export const REFUND_TEST_ATTEMPTS_STORAGE = "matni-refund-test-stripe-attempts-v1";

export type RefundTestAttempt = {
  opId: string;
  reference: string;
  paymentIntentId?: string;
  amountPence: number;
  createdAt: string;
};

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function readAll(storage: StorageLike): Record<string, RefundTestAttempt> {
  try {
    const raw = storage.getItem(REFUND_TEST_ATTEMPTS_STORAGE);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, RefundTestAttempt>) : {};
  } catch {
    return {};
  }
}

function writeAll(storage: StorageLike, all: Record<string, RefundTestAttempt>): void {
  storage.setItem(REFUND_TEST_ATTEMPTS_STORAGE, JSON.stringify(all));
}

export function newRefundTestOpId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The unfinished attempt for this test payment, if any. */
export function pendingRefundTestAttempt(storage: StorageLike, reference: string): RefundTestAttempt | null {
  const attempt = readAll(storage)[reference];
  return attempt && attempt.reference === reference && attempt.opId && Number.isInteger(attempt.amountPence) ? attempt : null;
}

/**
 * The attempt to send now: the saved unfinished one for this payment (a retry), or — only when
 * there is none — a new one for `amountPence`. Saved before anything is sent.
 */
export function attemptToSend(
  storage: StorageLike,
  input: { reference: string; paymentIntentId?: string; amountPence: number },
  makeId: () => string = newRefundTestOpId,
  now: () => Date = () => new Date(),
): RefundTestAttempt {
  const existing = pendingRefundTestAttempt(storage, input.reference);
  if (existing) return existing;
  const attempt: RefundTestAttempt = {
    opId: makeId(),
    reference: input.reference,
    paymentIntentId: input.paymentIntentId,
    amountPence: input.amountPence,
    createdAt: now().toISOString(),
  };
  writeAll(storage, { ...readAll(storage), [input.reference]: attempt });
  return attempt;
}

/** Stripe's answer is known (refund made, or definitely not sent): forget the attempt. */
export function finishRefundTestAttempt(storage: StorageLike, reference: string, opId: string): void {
  const all = readAll(storage);
  if (all[reference]?.opId !== opId) return;
  delete all[reference];
  writeAll(storage, all);
}

/** Owner chose "Start a separate refund": drop the unfinished attempt so the next press is new. */
export function discardRefundTestAttempt(storage: StorageLike, reference: string): void {
  const all = readAll(storage);
  if (!all[reference]) return;
  delete all[reference];
  writeAll(storage, all);
}
