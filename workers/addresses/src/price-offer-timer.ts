/**
 * The three-minute wait before the WhatsApp price offer (#1398). A timer and nothing else: it holds no
 * offer and decides nothing. Who may have an offer, and who has had one, is only ever answered by the
 * promotional_offers table that the website offer uses too (promotional-offer-store.ts).
 *
 * Runs inside the existing WhatsAppReplyRunner Durable Object, in an instance of its own for each customer
 * ("price-offer:<number>"), so a waiting offer never delays that customer's replies.
 */
export type PriceOfferJob = {
  kind: "whatsapp-price-offer";
  phone: string;
  /** The full-price quotation the customer objected to. */
  quoteId: string;
  objectionAt: string;
  dueAt: string;
  /** When the answer was first due, if this is a later wait for a quiet moment (#1455). */
  firstDueAt?: string;
  /** Times the customer's runner could not be reached. */
  attempts?: number;
  /** Times WhatsApp certainly refused the answer. */
  refusals?: number;
};
/** Not handed over: tried again this soon, this many times. After that, the customer's next message or the quote reminder answers it. */
const RETRY_MS = 30_000;
const MAX_ATTEMPTS = 5;

export function isPriceOfferJob(value: unknown): value is PriceOfferJob {
  const job = value as Partial<PriceOfferJob> | null;
  return job?.kind === "whatsapp-price-offer" && [job.phone, job.quoteId, job.objectionAt, job.dueAt].every((v) => typeof v === "string" && v !== "");
}

type RunnerEnv = { WHATSAPP_REPLY_RUNNER?: DurableObjectNamespace };
const DUE = "offer:due";

/** Set the timer. False: it could not be set, so no check may be promised. */
export async function schedulePriceOffer(env: RunnerEnv, job: PriceOfferJob): Promise<boolean> {
  try {
    const ns = env.WHATSAPP_REPLY_RUNNER;
    const res = await ns?.get(ns.idFromName(`price-offer:${job.phone}`)).fetch("https://whatsapp-runner/offer/schedule", { method: "POST", body: JSON.stringify(job) });
    return res?.ok === true;
  } catch (err) {
    console.error(JSON.stringify({ event: "price_offer_timer_error", error: err instanceof Error ? err.message : String(err) }));
    return false;
  }
}

/** One wait for a customer: a later objection, to a newer quotation, takes the place of an earlier one. */
export async function acceptPriceOfferTimer(storage: Pick<DurableObjectStorage, "put" | "setAlarm">, request: Request): Promise<Response> {
  const job = await request.json().catch(() => null);
  if (!isPriceOfferJob(job)) return new Response("bad request", { status: 400 });
  await storage.put(DUE, job);
  await storage.setAlarm(Date.parse(job.dueAt));
  return Response.json({ ok: true });
}

/**
 * The timer's alarm: hands the due job to the customer's own reply runner, which answers that customer
 * one message at a time, so an offer never overlaps a reply. True when this alarm was the timer's.
 */
export async function runDuePriceOffer(storage: Pick<DurableObjectStorage, "list" | "delete" | "setAlarm" | "put">, env: RunnerEnv): Promise<boolean> {
  const job = (await storage.list<PriceOfferJob>({ prefix: DUE, limit: 1 })).get(DUE);
  if (!job) return false;
  if (Date.parse(job.dueAt) > Date.now()) {
    await storage.setAlarm(Date.parse(job.dueAt));
    return true;
  }
  // Removed first. Handed over again only when the runner did not say it had it; a repeat finds the answer already given.
  await storage.delete(DUE);
  let handedOver = false;
  try {
    const runner = env.WHATSAPP_REPLY_RUNNER?.get(env.WHATSAPP_REPLY_RUNNER.idFromName(job.phone));
    const queued = await runner?.fetch("https://whatsapp-runner/enqueue", { method: "POST", body: JSON.stringify(job) });
    handedOver = queued?.ok === true;
    if (!handedOver) console.error(JSON.stringify({ event: "price_offer_not_queued", status: queued?.status ?? null }));
  } catch (err) {
    console.error(JSON.stringify({ event: "price_offer_not_queued", error: err instanceof Error ? err.message : String(err) }));
  }
  const attempts = (job.attempts ?? 0) + 1;
  // Never over a newer objection's own timer.
  if (!handedOver && attempts < MAX_ATTEMPTS && !(await storage.list({ prefix: DUE, limit: 1 })).size) {
    await storage.put(DUE, { ...job, attempts });
    await storage.setAlarm(Date.now() + RETRY_MS);
  }
  return true;
}
