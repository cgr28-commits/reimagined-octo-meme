/**
 * Closing unpaid payment pages whose time must not be sold (18 Dec 2026, owner decision).
 *
 * Used when protection grows or is restored over time another customer is still holding with an unpaid
 * page (recovery after an outage, a journey found longer), and by the Smart Journey emergency stop for
 * discounted pages. For each page:
 *   - open      → closed at Stripe, then its hold is released;
 *   - expired   → its hold is released;
 *   - complete  → left alone: the customer has paid or is paying. The payment is honoured and, where it
 *                 clashes, flagged for the owner by the normal payment path;
 *   - unknown   → left as it is and reported (the page lapses by itself; nothing is guessed).
 * Stripe decides a race between "pay" and "close" atomically: a page is either paid or closed, never both.
 */
import { expireStripeCheckoutSession, isStripeCheckoutId, retrieveStripeCheckoutSession } from "../shared/stripe-payments";

export type PageToClose = { id: string; checkoutId: string | null };

export type CloseOutcome = {
  closed: number;
  alreadyPaid: number;
  failed: number;
  /** Holds with no Stripe page (nothing can be paid on them): released. */
  noPage: number;
};

export type PageOps = {
  status: (checkoutId: string) => Promise<"open" | "complete" | "expired" | null>;
  expire: (checkoutId: string) => Promise<void>;
};

export const stripePageOps: PageOps = {
  status: async (checkoutId) => ((await retrieveStripeCheckoutSession(checkoutId)) as { status?: "open" | "complete" | "expired" | null }).status ?? null,
  expire: expireStripeCheckoutSession,
};

type Log = (msg: string) => void;
const defaultLog: Log = (m) => console.warn(`[reservations] ${m}`);

/**
 * `release` gives back the page's hold in the ledger (the wiring passes it; only the wiring talks to the
 * ledger). It must release only a hold: if the payment arrived in the meantime the entry is no longer "held".
 */
export async function closeUnpaidPages(
  pages: PageToClose[],
  release: (id: string) => Promise<boolean>,
  opts: { ops?: PageOps; log?: Log } = {},
): Promise<CloseOutcome> {
  const out: CloseOutcome = { closed: 0, alreadyPaid: 0, failed: 0, noPage: 0 };
  if (!pages.length) return out;
  const ops = opts.ops ?? stripePageOps;
  const log = opts.log ?? defaultLog;
  for (const page of new Map(pages.map((p) => [p.id, p])).values()) {
    try {
      if (!page.checkoutId || !isStripeCheckoutId(page.checkoutId)) {
        if (await release(page.id)) out.noPage++;
        continue;
      }
      let status = await ops.status(page.checkoutId);
      if (status === "open") {
        try {
          await ops.expire(page.checkoutId);
          status = "expired";
        } catch {
          // Stripe refuses to close a page that was paid in that instant: read it again to know which.
          status = await ops.status(page.checkoutId).catch(() => null);
        }
      }
      if (status === "expired") {
        await release(page.id);
        out.closed++;
      } else if (status === "complete") {
        out.alreadyPaid++;
      } else {
        out.failed++;
        log(`close page ${page.checkoutId}: status unknown, left to lapse`);
      }
    } catch (error) {
      out.failed++;
      log(`close page ${page.checkoutId ?? page.id}: ${error instanceof Error ? error.message : error}`);
    }
  }
  return out;
}
