/**
 * Hands a booking template message to a Durable Object, where there is time to draw its picture
 * card (owner approval, 20 Dec 2026). Light: no picture code here.
 *
 * Duplicate protection:
 * - The template's sent marker (whatsapp:tpl:<name>:<jobKey>) is claimed with "card:<claim id>"
 *   before the hand-off, so a second trigger, a retry or a cron re-run sees it and sends nothing.
 * - The Durable Object sends only while the marker still holds its own claim, and never sends a
 *   message twice after WhatsApp gave no answer.
 * - Cards use their own runner per phone ("cards:<phone>"), never the chat runner, so a driver
 *   update is not queued behind the assistant's replies.
 */
import { PICTURE_CARDS_SETTINGS_KEY, parsePictureCardSettings, type PictureCardSettings } from "../shared/whatsapp-picture-cards";
import type { MessageContext } from "./whatsapp-message-check";

export const TEMPLATE_CARD_JOB_KIND = "whatsapp-template-card";

/** What the message is about (booking, leg, driver, quoted facts): see whatsapp-message-check.ts. */
export type TemplateCardSource = MessageContext;

export type TemplateCardJob = {
  kind: typeof TEMPLATE_CARD_JOB_KIND;
  /** Approved template name without the _v2 ending. */
  name: string;
  to: string;
  bodyParams: string[];
  urlButtonParam?: string;
  markerKey: string;
  claim: string;
  queuedAt: string;
  source: TemplateCardSource;
};

export const TEMPLATE_CARD_PREPARE_JOB_KIND = "whatsapp-template-card-prepare";

/** Draw and upload a driver-update picture in advance (never sends anything). */
export type TemplateCardPrepareJob = {
  kind: typeof TEMPLATE_CARD_PREPARE_JOB_KIND;
  to: string;
  cardKind: string;
  source: TemplateCardSource;
  queuedAt: string;
};

export function isTemplateCardPrepareJob(value: unknown): value is TemplateCardPrepareJob {
  const job = value as Partial<TemplateCardPrepareJob> | null;
  return Boolean(job && job.kind === TEMPLATE_CARD_PREPARE_JOB_KIND && typeof job.to === "string" && typeof job.cardKind === "string" && job.source && typeof job.source.kind === "string");
}

export function isTemplateCardJob(value: unknown): value is TemplateCardJob {
  const job = value as Partial<TemplateCardJob> | null;
  return Boolean(
    job &&
      job.kind === TEMPLATE_CARD_JOB_KIND &&
      typeof job.name === "string" &&
      typeof job.to === "string" &&
      Array.isArray(job.bodyParams) &&
      typeof job.markerKey === "string" &&
      typeof job.claim === "string" &&
      job.source &&
      typeof job.source.kind === "string",
  );
}

export function templateCardClaimValue(claim: string): string {
  return `card:${claim}`;
}

export function templateCardRunnerName(to: string): string {
  return `cards:${to}`;
}

export async function readPictureCardSettings(store: KVNamespace | undefined): Promise<PictureCardSettings> {
  if (!store) return parsePictureCardSettings(null);
  try {
    return parsePictureCardSettings(await store.get(PICTURE_CARDS_SETTINGS_KEY, "json"));
  } catch {
    return parsePictureCardSettings(null);
  }
}

/** True when the Durable Object accepted the job. False: nothing was queued, send the usual way. */
export async function queueTemplateCard(runnerNamespace: DurableObjectNamespace, job: TemplateCardJob): Promise<boolean> {
  try {
    const runner = runnerNamespace.get(runnerNamespace.idFromName(templateCardRunnerName(job.to)));
    const res = await runner.fetch("https://whatsapp-runner/enqueue", { method: "POST", body: JSON.stringify(job) });
    return res.status === 202;
  } catch (err) {
    console.error(JSON.stringify({ event: "whatsapp_template_card_enqueue_failed", error: err instanceof Error ? err.message : String(err) }));
    return false;
  }
}
