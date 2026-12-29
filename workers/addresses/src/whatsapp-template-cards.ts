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
 *
 * Prepared pictures (owner approval, 20 Dec 2026, after the 21:02 and 21:29 driver updates went with
 * the banner because the picture took longer than 3 seconds): once a picture card has gone for a
 * booking, this runner draws and uploads the driver-update pictures in advance. They are kept under
 * a fingerprint of exactly what the picture shows, so a driver update uses a prepared picture only
 * when the booking, re-checked at the moment of sending, would draw the very same picture. Anything
 * changed since gives a different fingerprint and a fresh drawing (or the banner).
 */
import { postWhatsAppMessage } from "../shared/whatsapp-cloud";
import { uploadWhatsAppQuotePicture } from "../shared/whatsapp-quote-card-send";
import { renderQuoteCardPng } from "../shared/whatsapp-quote-card";
import { buildBookingCardFacts, sampleBookingCardInput, type BookingCardInput } from "../shared/whatsapp-booking-card";
import { URGENT_PICTURE_CARD_KINDS, isPictureCardKind, pictureCardAllowed, type PictureCardKind } from "../shared/whatsapp-picture-cards";
import type { QuoteCardFacts } from "../shared/whatsapp-quote-card";
import { checkMessageStillValid } from "./whatsapp-message-check";
import { centreSendDecision, recordCentreSend } from "./whatsapp-centre-store";
import { centreMessage } from "../shared/whatsapp-message-centre";
import { appendWhatsAppChat } from "./whatsapp-chat-log";
import {
  TEMPLATE_CARD_PREPARE_JOB_KIND,
  readPictureCardSettings,
  templateCardClaimValue,
  type TemplateCardJob,
  type TemplateCardPrepareJob,
} from "./whatsapp-template-card-queue";
import {
  WHATSAPP_BRAND_HEADER_URL,
  brandedTemplateName,
  buildTemplatePayload,
  templateChatText,
  type WhatsAppTemplateEnv,
  type WhatsAppTemplateName,
} from "./whatsapp-templates";

const SENT_MARKER_TTL_SECONDS = 60 * 60 * 24 * 400;
/** Driver updates: the picture gets this long, then the banner goes instead (3s until 20 Dec 2026). */
export const URGENT_BUDGET_MS = 6000;
export const STANDARD_BUDGET_MS = 8000;
/** WhatsApp keeps uploaded media for 30 days; a prepared picture is reused for at most 7. */
const PREPARED_MEDIA_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PREPARED_PREFIX = "tplcard:media:";
/** A driver update that has already waited this long goes straight out with the banner. */
const URGENT_MAX_QUEUE_AGE_MS = 20_000;

export type TemplateCardOutcome = {
  sent: boolean;
  header: "picture" | "banner" | "none";
  skipped?: "claim_changed" | "unanswered_before" | "already_sent" | "no_longer_valid";
  /** Why a message that is no longer right was not sent. */
  reason?: string;
  pictureError?: string;
  /** How long the picture took (drawing and upload, or finding a prepared one). */
  pictureMs?: number;
  /** The picture was drawn in advance and reused unchanged. */
  prepared?: boolean;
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

/** What the picture would show for this message, from the booking as just re-checked. */
function cardFacts(
  kind: PictureCardKind,
  source: TemplateCardJob["source"],
  current: { booking: unknown; job: unknown },
): QuoteCardFacts | null {
  const tracked = (current.job as BookingCardInput["job"]) ?? (source.journeyLeg ? { journeyLeg: source.journeyLeg } : null);
  return buildBookingCardFacts({
    kind,
    booking: (current.booking as BookingCardInput["booking"]) ?? null,
    job: tracked,
    driver: source.driver ?? null,
  });
}

/** Fingerprint of exactly what a picture shows: the same fingerprint draws the same picture. */
export async function cardFingerprint(facts: QuoteCardFacts): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(facts));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function preparedMedia(local: TemplateCardLocalStore, fingerprint: string, nowMs: number): Promise<string | null> {
  const saved = (await local.get(`${PREPARED_PREFIX}${fingerprint}`)) as { mediaId?: string; at?: number } | undefined;
  if (!saved?.mediaId || typeof saved.at !== "number" || nowMs - saved.at > PREPARED_MEDIA_MAX_AGE_MS) return null;
  return saved.mediaId;
}

async function forgetPreparedMedia(local: TemplateCardLocalStore, mediaId: string): Promise<void> {
  const list = (local as { list?: (o: { prefix: string }) => Promise<Map<string, unknown>> }).list;
  if (!list) return;
  const all = await list.call(local, { prefix: PREPARED_PREFIX });
  for (const [key, value] of all) if ((value as { mediaId?: string })?.mediaId === mediaId) await local.delete(key);
}

async function drawAndUpload(
  env: WhatsAppTemplateEnv,
  kind: string,
  source: TemplateCardJob["source"],
  current: { booking: unknown; job: unknown },
  local: TemplateCardLocalStore,
  fetchImpl: typeof fetch,
  nowMs: number,
): Promise<{ mediaId: string; prepared: boolean } | { error: string }> {
  if (!isPictureCardKind(kind)) return { error: "no card for this message" };
  // The booking as just re-checked: the picture shows exactly what the message text says.
  const facts = cardFacts(kind, source, current);
  if (!facts) return { error: "no card for this booking" };
  const fingerprint = await cardFingerprint(facts);
  const ready = await preparedMedia(local, fingerprint, nowMs);
  if (ready) return { mediaId: ready, prepared: true };
  const png = await renderQuoteCardPng(facts);
  const upload = await uploadWhatsAppQuotePicture(env, png, fetchImpl);
  if (!upload.ok) return { error: upload.error };
  await local.put(`${PREPARED_PREFIX}${fingerprint}`, { mediaId: upload.mediaId, at: nowMs });
  return { mediaId: upload.mediaId, prepared: false };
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
  const jobStarted = now();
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
  const checksMs = started - jobStarted;
  const age = started - Date.parse(job.queuedAt);
  let header: { mediaId: string } | "banner" = "banner";
  let pictureError: string | undefined;
  let prepared = false;
  const budget = urgent ? URGENT_BUDGET_MS : STANDARD_BUDGET_MS;
  if (urgent && age > URGENT_MAX_QUEUE_AGE_MS) {
    pictureError = "waited too long";
  } else {
    try {
      const drawn = await withTimeout(drawAndUpload(env, job.source.kind, job.source, valid, local, fetchImpl, started), budget);
      if (drawn === "timeout") pictureError = `picture took longer than ${budget / 1000} seconds`;
      else if ("mediaId" in drawn) {
        header = { mediaId: drawn.mediaId };
        prepared = drawn.prepared;
      } else pictureError = drawn.error;
    } catch (err) {
      pictureError = err instanceof Error ? err.message : "picture failed";
    }
  }
  const pictureMs = Math.max(0, now() - started);

  await local.put(postingKey, new Date(now()).toISOString());
  const postStarted = now();
  let result = await postWhatsAppMessage(env, job.to, payload(job, header), fetchImpl);
  let sentHeader: TemplateCardOutcome["header"] = header === "banner" ? "banner" : "picture";
  if (!result.sent && header !== "banner" && refused(result.error)) {
    pictureError = result.error;
    // A refused picture is never offered again from the prepared store.
    if (prepared) await forgetPreparedMedia(local, header.mediaId);
    result = await postWhatsAppMessage(env, job.to, payload(job, "banner"), fetchImpl);
    sentHeader = "banner";
  }

  if (result.sent) {
    await local.put(doneKey, new Date(now()).toISOString());
    await local.delete(postingKey);
    await store.put(job.markerKey, new Date(now()).toISOString(), { expirationTtl: SENT_MARKER_TTL_SECONDS });
    await appendWhatsAppChat(store, job.to, { from: "assistant", text: templateChatText(job.name as WhatsAppTemplateName, job.bodyParams) });
    const postMs = Math.max(0, now() - postStarted);
    await recordCentreSend(
      store,
      {
        messageId: result.messageId,
        name: job.name,
        to: job.to,
        body: job.bodyParams,
        button: job.urlButtonParam,
        branded: true,
        context: job.source,
        header: sentHeader === "picture" ? "picture" : "banner",
        ...(pictureError ? { headerNote: pictureError } : {}),
        pictureMs,
        ...(prepared && sentHeader === "picture" ? { prepared: true } : {}),
      },
      new Date(now()),
    );
    console.log(
      JSON.stringify({
        event: "whatsapp_template_sent",
        template: job.name,
        branded: true,
        header: sentHeader,
        pictureError,
        prepared: prepared && sentHeader === "picture",
        // Where the time went (milliseconds): queue wait, checks, picture, posting to WhatsApp.
        queueMs: Math.max(0, jobStarted - Date.parse(job.queuedAt)),
        checksMs,
        pictureMs,
        postMs,
        phoneSuffix: job.to.slice(-4),
      }),
    );
    return { sent: true, header: sentHeader, pictureError, pictureMs, prepared: prepared && sentHeader === "picture", messageId: result.messageId };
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
/**
 * After a picture card has gone: the driver updates still to come for this booking, drawn and uploaded
 * now so they go at once when the driver taps. Nothing is sent here.
 */
export function prepareJobsAfter(job: TemplateCardJob, outcome: TemplateCardOutcome, nowIso: string): TemplateCardPrepareJob[] {
  if (!outcome.sent || !isPictureCardKind(job.source.kind)) return [];
  const kinds: PictureCardKind[] =
    job.source.kind === "driver_arrived" ? [] : job.source.kind === "driver_on_the_way" ? ["driver_arrived"] : ["driver_on_the_way", "driver_arrived"];
  return kinds.map((kind) => ({ kind: TEMPLATE_CARD_PREPARE_JOB_KIND, to: job.to, cardKind: kind, source: { ...job.source, kind }, queuedAt: nowIso }));
}

export type PrepareOutcome = { prepared: boolean; reused?: boolean; skipped?: string; error?: string; ms?: number };

export async function prepareTemplateCard(
  env: WhatsAppTemplateEnv,
  job: TemplateCardPrepareJob,
  local: TemplateCardLocalStore,
  options: { now?: () => number; fetchImpl?: typeof fetch } = {},
): Promise<PrepareOutcome> {
  const now = options.now ?? (() => Date.now());
  const fetchImpl = options.fetchImpl ?? fetch;
  const started = now();
  if (!isPictureCardKind(job.cardKind) || !URGENT_PICTURE_CARD_KINDS.has(job.cardKind)) return { prepared: false, skipped: "not a driver update" };
  // Picture cards switched off (or no longer for this phone) since: nothing drawn.
  const settings = await readPictureCardSettings(env.TRACKING_STORE);
  if (!pictureCardAllowed(settings, job.cardKind, job.to, env.OWNER_APPROVAL_WHATSAPP)) return { prepared: false, skipped: "picture cards off" };
  const valid = await checkMessageStillValid(env, { context: job.source, to: job.to, purpose: "send" }, new Date(started));
  if (!valid.ok) return { prepared: false, skipped: "no longer valid" };
  try {
    const drawn = await drawAndUpload(env, job.cardKind, job.source, valid, local, fetchImpl, started);
    const ms = Math.max(0, now() - started);
    const out: PrepareOutcome = "mediaId" in drawn ? { prepared: true, reused: drawn.prepared, ms } : { prepared: false, error: drawn.error, ms };
    console.log(JSON.stringify({ event: "whatsapp_template_card_prepared", kind: job.cardKind, ...out, phoneSuffix: job.to.slice(-4) }));
    return out;
  } catch (err) {
    return { prepared: false, error: err instanceof Error ? err.message : "picture failed" };
  }
}

export async function pictureCardPreviewResponse(request: Request): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { kind?: unknown } | null;
  if (!isPictureCardKind(body?.kind)) return Response.json({ error: "Unknown message" }, { status: 400 });
  const facts = buildBookingCardFacts(sampleBookingCardInput(body.kind));
  if (!facts) return Response.json({ error: "No card for this message" }, { status: 404 });
  const png = await renderQuoteCardPng(facts);
  return new Response(png as unknown as BodyInit, { headers: { "Content-Type": "image/png", "Cache-Control": "no-store" } });
}
