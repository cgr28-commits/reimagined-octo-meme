/**
 * Sends a queued booking template with its personalised picture card (owner approval, 20 Dec 2026).
 * Runs inside the WhatsAppReplyRunner Durable Object (see whatsapp-template-card-queue.ts).
 *
 * Same approved template, same words, same button: only the header changes from the logo banner to
 * a picture uploaded to WhatsApp (referred to by media id, never a web address).
 *
 * Fallbacks, in order:
 * - No card for this booking, a drawing or upload error, or the time allowed has run out: the banner.
 * - WhatsApp refused the message with the picture (an HTTP answer, so nothing was delivered): sent
 *   once more with the banner.
 * - No answer at all from WhatsApp: nothing more is sent, because it may have arrived.
 */
import { postWhatsAppMessage } from "../shared/whatsapp-cloud";
import { uploadWhatsAppQuotePicture } from "../shared/whatsapp-quote-card-send";
import { renderQuoteCardPng } from "../shared/whatsapp-quote-card";
import { buildBookingCardFacts, sampleBookingCardInput, type BookingCardInput } from "../shared/whatsapp-booking-card";
import { URGENT_PICTURE_CARD_KINDS, isPictureCardKind, type PictureCardKind } from "../shared/whatsapp-picture-cards";
import { checkMessageStillValid } from "./whatsapp-message-check";
import { centreSendDecision, recordCentreSend } from "./whatsapp-centre-store";
import { centreMessage } from "../shared/whatsapp-message-centre";
import { appendWhatsAppChat } from "./whatsapp-chat-log";
import { templateCardClaimValue, type TemplateCardJob } from "./whatsapp-template-card-queue";
import {
  WHATSAPP_BRAND_HEADER_URL,
  brandedTemplateName,
  buildTemplatePayload,
  templateChatText,
  type WhatsAppTemplateEnv,
  type WhatsAppTemplateName,
} from "./whatsapp-templates";

const SENT_MARKER_TTL_SECONDS = 60 * 60 * 24 * 400;
/** Driver updates: the picture gets this long, then the banner goes instead. */
const URGENT_BUDGET_MS = 3000;
const STANDARD_BUDGET_MS = 8000;
/** A driver update that has already waited this long goes straight out with the banner. */
const URGENT_MAX_QUEUE_AGE_MS = 20_000;

export type TemplateCardOutcome = {
  sent: boolean;
  header: "picture" | "banner" | "none";
  skipped?: "claim_changed" | "unanswered_before" | "already_sent" | "no_longer_valid";
  /** Why a message that is no longer right was not sent. */
  reason?: string;
  pictureError?: string;
  error?: string;
  messageId?: string;
};

/** Storage the Durable Object keeps for itself (strongly consistent, unlike KV). */
export type TemplateCardLocalStore = {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
};

function refused(error: string | undefined): boolean {
  return /^HTTP \d{3}/.test(error ?? "");
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | "timeout"> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve("timeout"), Math.max(0, ms));
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function drawAndUpload(
  env: WhatsAppTemplateEnv,
  job: TemplateCardJob,
  current: { booking: unknown; job: unknown },
  fetchImpl: typeof fetch,
): Promise<{ mediaId: string } | { error: string }> {
  const kind = job.source.kind;
  if (!isPictureCardKind(kind)) return { error: "no card for this message" };
  // The booking as just re-checked: the picture shows exactly what the message text says.
  const tracked = (current.job as BookingCardInput["job"]) ?? (job.source.journeyLeg ? { journeyLeg: job.source.journeyLeg } : null);
  const facts = buildBookingCardFacts({
    kind: kind as PictureCardKind,
    booking: (current.booking as BookingCardInput["booking"]) ?? null,
    job: tracked,
    driver: job.source.driver ?? null,
  });
  if (!facts) return { error: "no card for this booking" };
  const png = await renderQuoteCardPng(facts);
  const upload = await uploadWhatsAppQuotePicture(env, png, fetchImpl);
  return upload.ok ? { mediaId: upload.mediaId } : { error: upload.error };
}

function payload(job: TemplateCardJob, header: { mediaId: string } | "banner"): Record<string, unknown> {
  const name = brandedTemplateName(job.name as WhatsAppTemplateName);
  if (header === "banner") return buildTemplatePayload(name, job.bodyParams, job.urlButtonParam, WHATSAPP_BRAND_HEADER_URL);
  const built = buildTemplatePayload(name, job.bodyParams, job.urlButtonParam, WHATSAPP_BRAND_HEADER_URL) as {
    template: { components: Array<Record<string, unknown>> };
  };
  // Same template; the header image is the uploaded picture instead of the banner link.
  built.template.components = built.template.components.map((c) =>
    c.type === "header" ? { type: "header", parameters: [{ type: "image", image: { id: header.mediaId } }] } : c,
  );
  return built as unknown as Record<string, unknown>;
}

export async function sendTemplateCardJob(
  env: WhatsAppTemplateEnv,
  job: TemplateCardJob,
  local: TemplateCardLocalStore,
  options: { now?: () => number; fetchImpl?: typeof fetch } = {},
): Promise<TemplateCardOutcome> {
  const now = options.now ?? (() => Date.now());
  const fetchImpl = options.fetchImpl ?? fetch;
  const store = env.TRACKING_STORE;
  if (!store) return { sent: false, header: "none", error: "no store" };
  const postingKey = `tplcard:posting:${job.markerKey}`;

  // Another path (an inline send, an owner reset) owns this message now: do nothing.
  if ((await store.get(job.markerKey)) !== templateCardClaimValue(job.claim)) return { sent: false, header: "none", skipped: "claim_changed" };
  // A previous attempt got no answer from WhatsApp: it may have arrived, so never again.
  if (await local.get(postingKey)) return { sent: false, header: "none", skipped: "unanswered_before" };
  // Sent already by this runner (strongly consistent, unlike KV): two triggers that both claimed the
  // marker reach the same runner (one per phone), which sends only once.
  const doneKey = `tplcard:done:${job.markerKey}`;
  if (await local.get(doneKey)) return { sent: false, header: "none", skipped: "already_sent" };

  // WhatsApp Message Centre: switched off or emergency stop since the trigger → not sent.
  const centre = centreMessage(job.name);
  if (centre) {
    const decision = await centreSendDecision(env, job.name, centre.essential);
    if (!decision.allowed) {
      await store.delete(job.markerKey);
      return { sent: false, header: "none", skipped: "no_longer_valid", reason: decision.why };
    }
  }

  // Checked again now: a booking cancelled, refunded or changed since the trigger is not sent at all
  // (not with the banner either). The marker is freed so a fresh trigger can send current details.
  const valid = await checkMessageStillValid(env, { context: job.source, to: job.to, purpose: "send" }, new Date(now()));
  if (!valid.ok) {
    await store.delete(job.markerKey);
    console.log(JSON.stringify({ event: "whatsapp_template_suppressed", template: job.name, reason: valid.reason, phoneSuffix: job.to.slice(-4) }));
    return { sent: false, header: "none", skipped: "no_longer_valid", reason: valid.reason };
  }

  const urgent = isPictureCardKind(job.source.kind) && URGENT_PICTURE_CARD_KINDS.has(job.source.kind);
  const started = now();
  const age = started - Date.parse(job.queuedAt);
  let header: { mediaId: string } | "banner" = "banner";
  let pictureError: string | undefined;
  if (urgent && age > URGENT_MAX_QUEUE_AGE_MS) {
    pictureError = "waited too long";
  } else {
    try {
      const drawn = await withTimeout(drawAndUpload(env, job, valid, fetchImpl), urgent ? URGENT_BUDGET_MS : STANDARD_BUDGET_MS);
      if (drawn === "timeout") pictureError = "picture took too long";
      else if ("mediaId" in drawn) header = drawn;
      else pictureError = drawn.error;
    } catch (err) {
      pictureError = err instanceof Error ? err.message : "picture failed";
    }
  }

  await local.put(postingKey, new Date(now()).toISOString());
  let result = await postWhatsAppMessage(env, job.to, payload(job, header), fetchImpl);
  let sentHeader: TemplateCardOutcome["header"] = header === "banner" ? "banner" : "picture";
  if (!result.sent && header !== "banner" && refused(result.error)) {
    pictureError = result.error;
    result = await postWhatsAppMessage(env, job.to, payload(job, "banner"), fetchImpl);
    sentHeader = "banner";
  }

  if (result.sent) {
    await local.put(doneKey, new Date(now()).toISOString());
    await local.delete(postingKey);
    await store.put(job.markerKey, new Date(now()).toISOString(), { expirationTtl: SENT_MARKER_TTL_SECONDS });
    await appendWhatsAppChat(store, job.to, { from: "assistant", text: templateChatText(job.name as WhatsAppTemplateName, job.bodyParams) });
    await recordCentreSend(store, { messageId: result.messageId, name: job.name, to: job.to, body: job.bodyParams, button: job.urlButtonParam, branded: true, context: job.source }, new Date(now()));
    console.log(
      JSON.stringify({ event: "whatsapp_template_sent", template: job.name, branded: true, header: sentHeader, pictureError, phoneSuffix: job.to.slice(-4) }),
    );
    return { sent: true, header: sentHeader, pictureError, messageId: result.messageId };
  }
  console.log(JSON.stringify({ event: "whatsapp_template_failed", template: job.name, error: result.error, phoneSuffix: job.to.slice(-4) }));
  if (refused(result.error)) {
    // Refused, so nothing was delivered: free the marker so the next trigger may try again (as before).
    await local.delete(postingKey);
    await store.delete(job.markerKey);
  } else {
    // No answer: keep the claim and the note, so it is never sent twice.
    await store.put(job.markerKey, `unanswered:${new Date(now()).toISOString()}`, { expirationTtl: SENT_MARKER_TTL_SECONDS });
  }
  return { sent: false, header: "none", pictureError, error: result.error };
}

/** PNG of one message type's card with a made-up booking (POST {kind}). Nothing is sent or stored. */
export async function pictureCardPreviewResponse(request: Request): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { kind?: unknown } | null;
  if (!isPictureCardKind(body?.kind)) return Response.json({ error: "Unknown message" }, { status: 400 });
  const facts = buildBookingCardFacts(sampleBookingCardInput(body.kind));
  if (!facts) return Response.json({ error: "No card for this message" }, { status: 404 });
  const png = await renderQuoteCardPng(facts);
  return new Response(png as unknown as BodyInit, { headers: { "Content-Type": "image/png", "Cache-Control": "no-store" } });
}
