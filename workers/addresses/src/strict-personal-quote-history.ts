/** A pre-upgrade personal-code payment can outlive its short KV reservation.
 * Read the retained pending checkout history before creating a strict hold.
 * No provider writes, no new index or background jobs. The limit is a safety
 * bound, not evidence of absence: incomplete/unknown history never permits a
 * second page. Ordinary non-strict checkout behavior is unchanged.
 */
import { getPendingCheckout } from "./pending-checkout-store";
import { getShortNoticeByReference } from "./short-notice-store";
import { isStripeCheckoutId } from "../shared/stripe-payments";
import { getCheckoutHoldState, checkoutHoldConfirmedUnpaid } from "./stripe-holds";
import { getSumUpCheckout, isSumUpCheckoutPaid } from "../shared/sumup-checkout";
import { normalizePersonalQuoteCode } from "../shared/personal-quote";

export async function earlierPersonalPaymentSafelyClosed(
  store: KVNamespace, code: string, sumUpKey: string,
): Promise<boolean> {
  const normalized = normalizePersonalQuoteCode(code);
  if (!normalized) return false;
  try {
    let cursor: string | undefined;
    let read = 0;
    do {
      const page = await store.list({ prefix: "pending-checkout:", cursor, limit: 50 });
      if ((read += page.keys.length) > 500) return false;
      const records = await Promise.all(page.keys.map(({ name }) => getPendingCheckout(store, name.slice("pending-checkout:".length))));
      // An incomplete KV lookup is not proof that the historical page was closed.
      if (records.some(record => !record)) return false;
      for (const record of records) {
        if (!record) continue;
        // Older hold pending records omitted the code. Resolve the original
        // request, including archived requests whose hold was not yet released.
        const linked = !record.personalQuoteCode && record.shortNoticeReference
          ? await getShortNoticeByReference(store, record.shortNoticeReference) : null;
        if (record.shortNoticeReference && !record.personalQuoteCode && !linked) return false;
        if (normalizePersonalQuoteCode(record.personalQuoteCode ?? linked?.personalQuoteCode ?? "") !== normalized) continue;
        if (record.finalizedAt || record.paymentReference) return false;
        if (isStripeCheckoutId(record.checkoutId)) {
          const state = await getCheckoutHoldState(record.checkoutId);
          if (state.checkoutReference !== record.checkoutReference || !checkoutHoldConfirmedUnpaid(state)) return false;
        } else {
          if (!sumUpKey) return false;
          const state = await getSumUpCheckout(sumUpKey, record.checkoutId);
          if (state.id !== record.checkoutId || state.checkout_reference !== record.checkoutReference ||
            isSumUpCheckoutPaid(state) || !["EXPIRED","CANCELED","CANCELLED"].includes(state.status ?? "")) return false;
        }
      }
      if (page.list_complete) return true;
      if (!page.cursor || page.cursor === cursor) return false;
      cursor = page.cursor;
    } while (cursor);
    return false;
  } catch {
    return false;
  }
}
