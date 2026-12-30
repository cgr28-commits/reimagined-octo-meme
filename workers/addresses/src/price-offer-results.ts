/** What the 10% price offers (#1398) came to, for the owner: amounts only, never who. */
import type { QuickQuoteRecord } from "../shared/quick-quote";

const RESULT_PREFIX = "price-offer:result:";
const RESULT_KEEP_SECONDS = 60 * 60 * 24 * 400;

type ResultMeta = { at: string; originalPence: number; savingPence: number; booked?: true };
export type PriceOfferResults = { days: number; issued: number; booked: number; discountGbp: number; bookedGbp: number };

export async function recordPriceOfferResult(store: KVNamespace, record: QuickQuoteRecord, booked: boolean): Promise<void> {
  const offer = record.priceOffer;
  if (!offer) return;
  const originalPence = Math.round(offer.originalAmount * 100);
  const metadata: ResultMeta = { at: record.createdAt, originalPence, savingPence: Math.round((record.discountAmount ?? 0) * 100), ...(booked ? { booked: true as const } : {}) };
  await store.put(`${RESULT_PREFIX}${record.id}`, "1", { metadata, expirationTtl: RESULT_KEEP_SECONDS });
}

/** The last 30 days. */
export async function priceOfferResults(store: KVNamespace, now = new Date()): Promise<PriceOfferResults> {
  const total: PriceOfferResults = { days: 30, issued: 0, booked: 0, discountGbp: 0, bookedGbp: 0 };
  let cursor: string | undefined;
  do {
    const page = await store.list<ResultMeta>({ prefix: RESULT_PREFIX, cursor, limit: 1000 });
    for (const { metadata: m } of page.keys) {
      if (!m || now.getTime() - Date.parse(m.at) > total.days * 86_400_000) continue;
      total.issued += 1;
      if (!m.booked) continue;
      total.booked += 1;
      total.discountGbp += m.savingPence / 100;
      total.bookedGbp += (m.originalPence - m.savingPence) / 100;
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  total.discountGbp = Math.round(total.discountGbp * 100) / 100;
  total.bookedGbp = Math.round(total.bookedGbp * 100) / 100;
  return total;
}
