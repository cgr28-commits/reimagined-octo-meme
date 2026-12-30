/**
 * One 10% offer to a customer, and one payment page for it (#1398, to be shared with #1407).
 *
 * Runs inside the existing WhatsAppReplyRunner Durable Object, one instance for each customer contact
 * ("price-offer:<code>"), because its storage is the same everywhere at once and handles one request
 * at a time. KV can be up to a minute behind, so two webhooks or two tabs could both see "none yet".
 *
 *   /offer/reserve   the objection was accepted: hold the customer's one offer, and wake up when it is due
 *   /offer/issue     about to send: pending → issued, once
 *   /offer/release   nothing was offered, so the customer still has their one offer
 *   /offer/checkout  begin | ready: one payment page for one offered quotation
 */
import { PRICE_OFFER_CUSTOMER_GAP_MS } from "../shared/price-offer";

type Storage = Pick<DurableObjectStorage, "get" | "put" | "delete" | "setAlarm">;

export type PriceOfferJob = {
  kind: "whatsapp-price-offer";
  phone: string;
  /** The full-price quotation the customer objected to. */
  quoteId: string;
  objectionAt: string;
  dueAt: string;
  ledger: string;
};

export function isPriceOfferJob(value: unknown): value is PriceOfferJob {
  const job = value as Partial<PriceOfferJob> | null;
  return job?.kind === "whatsapp-price-offer" && [job.phone, job.quoteId, job.objectionAt, job.dueAt, job.ledger].every((v) => typeof v === "string" && v !== "");
}

type Entry = { quoteId: string; pickupDate: string; state: "pending" | "issued"; at: string };
type Checkout = { state: "opening"; at: number; attempt: string } | { state: "ready"; checkoutId: string; checkoutReference: string; paymentUrl: string; amountPence: number };

const ENTRIES = "offer:entries";
const DUE = "offer:due";
const checkoutKey = (id: string) => `offer:checkout:${id}`;
/** A held offer whose turn never came (a lost job) stops counting after this. */
const PENDING_LIFE_MS = 30 * 60 * 1000;
/** A payment page takes seconds to open. After this, an attempt that said nothing more has failed. */
const OPENING_LIFE_MS = 60 * 1000;
const KEEP_AFTER_PICKUP_MS = 7 * 24 * 60 * 60 * 1000;

function current(entries: Entry[], now: number): Entry[] {
  return entries.filter((e) =>
    e.state === "pending"
      ? now - Date.parse(e.at) < PENDING_LIFE_MS
      : now - Date.parse(e.at) < PRICE_OFFER_CUSTOMER_GAP_MS || now < Date.parse(`${e.pickupDate}T23:59:59Z`) + KEEP_AFTER_PICKUP_MS,
  );
}

export async function handlePriceOfferLedger(storage: Storage, path: string, request: Request): Promise<Response> {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const text = (key: string) => (typeof body?.[key] === "string" ? (body[key] as string) : "");
  const now = Date.now();
  const quoteId = text("quoteId");
  if (!quoteId) return new Response("bad request", { status: 400 });

  if (path === "/offer/checkout") {
    const key = checkoutKey(quoteId);
    const held = await storage.get<Checkout>(key);
    switch (text("step")) {
      case "begin": {
        if (held?.state === "ready" && held.amountPence === body?.amountPence) return Response.json({ outcome: "existing", ...held });
        if (held?.state === "opening" && now - held.at < OPENING_LIFE_MS) return Response.json({ outcome: "busy" }, { status: 409 });
        const attempt = crypto.randomUUID();
        await storage.put(key, { state: "opening", at: now, attempt } satisfies Checkout);
        return Response.json({ outcome: "granted", attempt });
      }
      case "ready": {
        // Only the attempt that holds the turn may record its page.
        if (held?.state !== "opening" || held.attempt !== text("attempt")) return Response.json({ outcome: "lost" }, { status: 409 });
        await storage.put(key, {
          state: "ready",
          checkoutId: text("checkoutId"),
          checkoutReference: text("checkoutReference"),
          paymentUrl: text("paymentUrl"),
          amountPence: Number(body?.amountPence),
        } satisfies Checkout);
        return Response.json({ outcome: "ready" });
      }
      default:
        return new Response("bad request", { status: 400 });
    }
  }

  const entries = current((await storage.get<Entry[]>(ENTRIES)) ?? [], now);
  const mine = entries.find((e) => e.quoteId === quoteId);

  if (path === "/offer/reserve") {
    const pickupDate = text("pickupDate");
    const job = body?.job;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pickupDate) || !isPriceOfferJob(job)) return new Response("bad request", { status: 400 });
    // The same day's journey with a detail changed is the same journey. Nor a second one within a day.
    if (entries.some((e) => e.pickupDate === pickupDate || e.state === "pending" || now - Date.parse(e.at) < PRICE_OFFER_CUSTOMER_GAP_MS)) {
      return Response.json({ outcome: "already" }, { status: 409 });
    }
    await storage.put(ENTRIES, [...entries, { quoteId, pickupDate, state: "pending", at: new Date(now).toISOString() } satisfies Entry]);
    await storage.put(DUE, job);
    await storage.setAlarm(Date.parse(job.dueAt));
    return Response.json({ outcome: "reserved" });
  }
  if (path === "/offer/issue") {
    if (mine?.state !== "pending") return Response.json({ outcome: "already" }, { status: 409 });
    mine.state = "issued";
    mine.at = new Date(now).toISOString();
    await storage.put(ENTRIES, entries);
    return Response.json({ outcome: "issued" });
  }
  if (path === "/offer/release") {
    await storage.put(ENTRIES, entries.filter((e) => e.quoteId !== quoteId));
    if ((await storage.get<PriceOfferJob>(DUE))?.quoteId === quoteId) await storage.delete(DUE);
    return Response.json({ outcome: "released" });
  }
  return new Response("not found", { status: 404 });
}

/**
 * The ledger's alarm: hands a due offer to the customer's own reply runner, which answers that customer
 * one message at a time, so an offer never overlaps a reply. True when this alarm was the ledger's.
 */
export async function runDuePriceOffer(storage: Pick<DurableObjectStorage, "list" | "delete" | "setAlarm">, env: { WHATSAPP_REPLY_RUNNER?: DurableObjectNamespace }): Promise<boolean> {
  const job = (await storage.list<PriceOfferJob>({ prefix: DUE, limit: 1 })).get(DUE);
  if (!job) return false;
  if (Date.parse(job.dueAt) > Date.now()) {
    await storage.setAlarm(Date.parse(job.dueAt));
    return true;
  }
  // Removed first: handed over at most once.
  await storage.delete(DUE);
  try {
    const runner = env.WHATSAPP_REPLY_RUNNER?.get(env.WHATSAPP_REPLY_RUNNER.idFromName(job.phone));
    const queued = await runner?.fetch("https://whatsapp-runner/enqueue", { method: "POST", body: JSON.stringify(job) });
    if (!queued?.ok) console.error(JSON.stringify({ event: "price_offer_not_queued", status: queued?.status ?? null }));
  } catch (err) {
    console.error(JSON.stringify({ event: "price_offer_not_queued", error: err instanceof Error ? err.message : String(err) }));
  }
  return true;
}
