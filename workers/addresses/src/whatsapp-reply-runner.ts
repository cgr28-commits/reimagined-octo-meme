/**
 * Runs WhatsApp webhook work in a Durable Object alarm (10 Nov 2026).
 *
 * The webhook used to do its work in ctx.waitUntil(), which Cloudflare cuts off 30 seconds after
 * the response. That forced the assistant to answer in a hurry. An alarm can run for minutes, so
 * the assistant can take its time to think. One object per customer number also means a
 * customer's messages are answered one at a time, in the order they were sent.
 *
 * The quote reminder (follow-up) is run here too (20 Dec 2026): the cron hands it to the customer's
 * runner, so the reminder gets the same personal picture as the quotation and never overlaps a reply.
 *
 * The 10% price offer (#1398) also runs here, handed over by its ledger three minutes after the objection.
 *
 * Booking template messages with a picture card are run here too (20 Dec 2026), in a separate object
 * per phone ("cards:<phone>") so they never wait behind the assistant's replies.
 */

import { isWhatsAppFollowUpJob, processWhatsAppWebhook, sendPriceOfferNow, sendWhatsAppFollowUpNow, type WhatsAppEnv } from "./whatsapp-handlers";
import { handlePriceOfferLedger, isPriceOfferJob, runDuePriceOffer } from "./price-offer-ledger";
import { isTemplateCardJob, isTemplateCardPrepareJob } from "./whatsapp-template-card-queue";
import { pictureCardPreviewResponse, prepareJobsAfter, prepareTemplateCard, sendTemplateCardJob } from "./whatsapp-template-cards";

const JOB_PREFIX = "job:";

export class WhatsAppReplyRunner implements DurableObject {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: WhatsAppEnv,
  ) {}

  /** POST /enqueue with the webhook payload: stored, then run by the alarm straight away. */
  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    // WhatsApp Message Centre (one instance, "whatsapp-centre"): the emergency stop and one-time
    // resend claims, in storage that is consistent everywhere at once (20 Dec 2026).
    if (path === "/centre/stop") {
      if (request.method === "POST") {
        const stop = (await request.json().catch(() => null)) as { on?: unknown; at?: unknown; reason?: unknown } | null;
        if (typeof stop?.on !== "boolean") return new Response("bad request", { status: 400 });
        await this.ctx.storage.put("centre:stop", { on: stop.on, at: String(stop.at ?? ""), reason: String(stop.reason ?? "") });
        return Response.json({ ok: true });
      }
      return Response.json((await this.ctx.storage.get("centre:stop")) ?? { on: false });
    }
    if (path === "/centre/claim") {
      const body = (await request.json().catch(() => null)) as { key?: unknown } | null;
      const key = typeof body?.key === "string" && body.key ? `centre:claim:${body.key}` : "";
      if (!key) return new Response("bad request", { status: 400 });
      // Read and write with nothing else in between: a Durable Object runs one request at a time here.
      if (await this.ctx.storage.get(key)) return new Response("claimed", { status: 409 });
      await this.ctx.storage.put(key, new Date().toISOString());
      return new Response("ok", { status: 200 });
    }
    // The 10% price offer (#1398): one offer for a customer and one payment page for it, in an instance of its own.
    if (path.startsWith("/offer/")) return handlePriceOfferLedger(this.ctx.storage, path, request);
    // Owner dashboard preview of a picture card (made-up booking): drawn here, where there is time.
    if (new URL(request.url).pathname === "/card-preview") return pictureCardPreviewResponse(request);
    const payload = await request.text();
    const key = `${JOB_PREFIX}${Date.now().toString().padStart(15, "0")}:${crypto.randomUUID()}`;
    await this.ctx.storage.put(key, payload);
    if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now());
    return new Response("queued", { status: 202 });
  }

  async alarm(): Promise<void> {
    // An offer ledger's own alarm: the due offer goes to that customer's runner. Those instances hold no jobs.
    if (await runDuePriceOffer(this.ctx.storage, this.env)) return;
    // Oldest first; jobs that arrive while this runs are picked up by the next loop.
    for (;;) {
      const jobs = await this.ctx.storage.list<string>({ prefix: JOB_PREFIX, limit: 20 });
      if (jobs.size === 0) return;
      for (const [key, raw] of jobs) {
        // A message that arrived while this batch ran goes before any picture still to be prepared.
        if (key.startsWith(`${JOB_PREFIX}zprep:`)) {
          const waiting = await this.ctx.storage.list<string>({ prefix: JOB_PREFIX, end: `${JOB_PREFIX}zprep:`, limit: 1 });
          if (waiting.size > 0) break;
        }
        // Removed first: a job is never run twice (message ids are deduped as well).
        await this.ctx.storage.delete(key);
        try {
          const job: unknown = JSON.parse(raw);
          // A quote reminder from the cron: drawn here, where there is time to make the personal picture.
          if (isWhatsAppFollowUpJob(job)) await sendWhatsAppFollowUpNow(this.env, job.record, { picture: true });
          else if (isPriceOfferJob(job)) await sendPriceOfferNow(this.env, job);
          else if (isTemplateCardJob(job)) {
            const outcome = await sendTemplateCardJob(this.env, job, this.ctx.storage);
            // The driver updates still to come: their pictures drawn now, after this message has gone.
            for (const prepare of prepareJobsAfter(job, outcome, new Date().toISOString())) {
              // "z" sorts after every timestamp key: a message waiting to go always runs before a picture is prepared.
              await this.ctx.storage.put(`${JOB_PREFIX}zprep:${Date.now().toString().padStart(15, "0")}:${crypto.randomUUID()}`, JSON.stringify(prepare));
            }
          } else if (isTemplateCardPrepareJob(job)) await prepareTemplateCard(this.env, job, this.ctx.storage);
          else await processWhatsAppWebhook(job, this.env, { insideReplyRunner: true });
        } catch (err) {
          console.error(
            JSON.stringify({ event: "whatsapp_runner_error", error: err instanceof Error ? err.message : String(err) }),
          );
        }
      }
    }
  }
}
