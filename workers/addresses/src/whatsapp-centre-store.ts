/**
 * WhatsApp Message Centre storage used on the send paths (light: no template code, so the template
 * sender can import it without a cycle). Owner approval, 20 Dec 2026.
 */
import type { WhatsAppStatusUpdate } from "../shared/whatsapp-cloud";
import {
  centreMessage,
  maskedPhone,
  nextDeliveryStatus,
  parseCentreSettings,
  type BillRecord,
  type CentreSettings,
  type DeliveryStatus,
} from "../shared/whatsapp-message-centre";

export const CENTRE_SETTINGS_KEY = "whatsapp:centre:settings";
export const CENTRE_AUDIT_KEY = "whatsapp:centre:audit";
export const LOG_PREFIX = "whatsapp:centre:log:";
export const ID_PREFIX = "whatsapp:centre:id:";
export const BILL_PREFIX = "whatsapp:centre:bill:";
export const KEEP_SECONDS = 60 * 60 * 24 * 400;
export const AUDIT_LIMIT = 100;

export type CentreEnv = import("./whatsapp-templates").WhatsAppTemplateEnv & {
  OWNER_APPROVAL_WHATSAPP?: string;
  /** Holds the emergency stop and resend claims in strongly consistent storage (WhatsAppReplyRunner). */
  WHATSAPP_REPLY_RUNNER?: DurableObjectNamespace;
};

/** The one Durable Object instance that holds the Centre's stop state and resend claims. */
export const CENTRE_OBJECT_NAME = "whatsapp-centre";
const CENTRE_OBJECT_TIMEOUT_MS = 1500;

export type CentreLogMeta = {
  id: string;
  at: string;
  name: string;
  phone: string;
  first?: string;
  status: DeliveryStatus;
  error?: string;
  test?: true;
  retryOf?: string;
  retried?: string;
  updatedAt?: string;
  /** What the message went with (20 Dec 2026): its picture, the logo banner, or text only. */
  header?: CentreHeader;
  /** Why it did not go with its picture (or why text only). */
  headerNote?: string;
  /** How long the picture took, in milliseconds (or finding a prepared one). */
  pictureMs?: number;
  /** The picture was prepared in advance. */
  prepared?: true;
  deliveredAt?: string;
  readAt?: string;
};

export type CentreHeader = "picture" | "banner" | "text";

export type CentreLogValue = {
  to: string;
  body: string[];
  button?: string;
  branded: boolean;
  /** What the message is about, so a manual resend can be checked against the booking now. */
  context?: import("./whatsapp-message-check").MessageContext;
};

export function monthOf(iso: string): string {
  return iso.slice(0, 7);
}

export function logKey(at: string, id: string): string {
  // Newest first within a month.
  const inverted = String(9_999_999_999_999 - Date.parse(at)).padStart(13, "0");
  return `${LOG_PREFIX}${monthOf(at)}:${inverted}:${id}`;
}


export async function readCentreSettings(store: KVNamespace | undefined): Promise<CentreSettings> {
  if (!store) return parseCentreSettings(null);
  try {
    return parseCentreSettings(await store.get(CENTRE_SETTINGS_KEY, "json"));
  } catch {
    return parseCentreSettings(null);
  }
}

/** null when the settings can't be read (as opposed to "never saved", which is today's behaviour). */
export async function readCentreSettingsStrict(store: KVNamespace | undefined): Promise<CentreSettings | null> {
  if (!store) return null;
  try {
    return parseCentreSettings(await store.get(CENTRE_SETTINGS_KEY, "json"));
  } catch {
    return null;
  }
}

async function centreObject(env: CentreEnv, path: string, init?: RequestInit): Promise<Response | null> {
  const ns = env.WHATSAPP_REPLY_RUNNER;
  if (!ns) return null;
  try {
    const stub = ns.get(ns.idFromName(CENTRE_OBJECT_NAME));
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), CENTRE_OBJECT_TIMEOUT_MS));
    return await Promise.race([stub.fetch(`https://whatsapp-runner${path}`, init), timeout]);
  } catch {
    return null;
  }
}

/** The emergency stop as held in the Durable Object: true/false, or null when it can't be reached. */
export async function readStopFromObject(env: CentreEnv): Promise<boolean | null> {
  const res = await centreObject(env, "/centre/stop");
  if (!res || !res.ok) return null;
  const body = (await res.json().catch(() => null)) as { on?: unknown } | null;
  return typeof body?.on === "boolean" ? body.on : null;
}

export async function writeStopToObject(env: CentreEnv, stop: { on: boolean; at: string; reason: string }): Promise<boolean> {
  const res = await centreObject(env, "/centre/stop", { method: "POST", body: JSON.stringify(stop) });
  return Boolean(res?.ok);
}

/**
 * One-time claim in the Durable Object (atomic: one instance, one request at a time). true = this
 * caller holds it; false = someone already did, or the object can't be reached (fail closed).
 */
export async function claimOnce(env: CentreEnv, key: string): Promise<boolean> {
  const res = await centreObject(env, "/centre/claim", { method: "POST", body: JSON.stringify({ key }) });
  return res?.status === 200;
}

export type SendDecision = { allowed: true } | { allowed: false; why: "emergency_stop" | "switched_off" | "state_unknown" };

/**
 * May this automatic message go? (owner review, 20 Dec 2026)
 * - The emergency stop is read from the Durable Object (strongly consistent: takes effect at once
 *   everywhere). If that can't be reached, from KV. If neither can be read, the stop's state is
 *   unknown: essential booking and driver messages still go (a customer at the airport must not lose
 *   their driver update), everything else is held.
 * - A message's own switch comes from KV; unreadable is treated the same way.
 * - Unsaved settings are today's behaviour: everything on.
 */
export async function centreSendDecision(env: CentreEnv, name: string, essential: boolean): Promise<SendDecision> {
  const [objectStop, settings] = await Promise.all([readStopFromObject(env), readCentreSettingsStrict(env.TRACKING_STORE)]);
  const stopped = objectStop ?? settings?.emergencyStop.on ?? null;
  if (stopped === true) return { allowed: false, why: "emergency_stop" };
  if (settings?.off[name]) return { allowed: false, why: "switched_off" };
  if (stopped === null || settings === null) return essential ? { allowed: true } : { allowed: false, why: "state_unknown" };
  return { allowed: true };
}

/** For automatic non-template messages (follow-ups, Save our details): held unless known to be running. */
export async function whatsAppAutomaticMessagesHeld(env: CentreEnv): Promise<boolean> {
  const decision = await centreSendDecision(env, "", false);
  return !decision.allowed;
}

/** Called after WhatsApp accepted a template message. Never throws. */
export async function recordCentreSend(
  store: KVNamespace | undefined,
  input: {
    messageId?: string;
    name: string;
    to: string;
    body: string[];
    button?: string;
    branded: boolean;
    test?: boolean;
    retryOf?: string;
    context?: import("./whatsapp-message-check").MessageContext;
    /** Defaults: banner when branded, else text. */
    header?: CentreHeader;
    headerNote?: string;
    pictureMs?: number;
    prepared?: boolean;
  },
  now: Date = new Date(),
): Promise<void> {
  if (!store || !input.messageId) return;
  try {
    const at = now.toISOString();
    const key = logKey(at, input.messageId);
    const first = (input.body[0] ?? "").trim().split(/\s+/)[0] ?? "";
    const meta: CentreLogMeta = {
      id: input.messageId,
      at,
      name: input.name,
      phone: maskedPhone(input.to),
      ...(first && centreMessage(input.name)?.name !== "mat_web_quote_link" ? { first: first.slice(0, 20) } : {}),
      status: "accepted",
      ...(input.test ? { test: true as const } : {}),
      ...(input.retryOf ? { retryOf: input.retryOf } : {}),
      header: input.header ?? (input.branded ? "banner" : "text"),
      ...(input.headerNote ? { headerNote: input.headerNote.slice(0, 80) } : {}),
      ...(typeof input.pictureMs === "number" && Number.isFinite(input.pictureMs) ? { pictureMs: Math.round(input.pictureMs) } : {}),
      ...(input.prepared ? { prepared: true as const } : {}),
    };
    const value: CentreLogValue = {
      to: input.to,
      body: input.body,
      ...(input.button ? { button: input.button } : {}),
      branded: input.branded,
      ...(input.context ? { context: input.context } : {}),
    };
    await store.put(key, JSON.stringify(value), { metadata: meta, expirationTtl: KEEP_SECONDS });
    await store.put(`${ID_PREFIX}${input.messageId}`, key, { expirationTtl: KEEP_SECONDS });
  } catch (err) {
    console.error(JSON.stringify({ event: "whatsapp_centre_log_error", error: err instanceof Error ? err.message : String(err) }));
  }
}

export async function readLog(store: KVNamespace, key: string): Promise<{ meta: CentreLogMeta; value: CentreLogValue } | null> {
  const got = await store.getWithMetadata<CentreLogMeta>(key, "text");
  if (!got.value || !got.metadata) return null;
  return { meta: got.metadata, value: JSON.parse(got.value) as CentreLogValue };
}

/**
 * A delivery report from the webhook: moves a logged template message on (never backwards), and keeps
 * WhatsApp's own pricing for every message we sent (one record per message). Never throws.
 */
export async function recordCentreStatus(
  store: KVNamespace | undefined,
  update: WhatsAppStatusUpdate,
  failure?: { error?: string; code?: number },
): Promise<void> {
  if (!store) return;
  try {
    if (update.pricing) {
      const at = update.timestamp ? new Date(update.timestamp * 1000).toISOString() : new Date().toISOString();
      const billKey = `${BILL_PREFIX}${monthOf(at)}:${update.id}`;
      // One record per message (a message's sent and delivered reports carry the same pricing).
      if (!(await store.get(billKey))) {
        const bill: BillRecord = { category: update.pricing.category, billable: update.pricing.billable, type: update.pricing.type };
        await store.put(billKey, "1", { metadata: bill, expirationTtl: KEEP_SECONDS });
      }
    }
    if (update.status === "sent") return;
    const key = await store.get(`${ID_PREFIX}${update.id}`);
    if (!key) return;
    const entry = await readLog(store, key);
    if (!entry) return;
    const status = nextDeliveryStatus(entry.meta.status, update.status);
    if (status === entry.meta.status) return;
    const error = status === "failed" ? `${failure?.error ?? "Delivery failed"}${failure?.code ? ` (code ${failure.code})` : ""}`.slice(0, 200) : undefined;
    const reportedAt = update.timestamp ? new Date(update.timestamp * 1000).toISOString() : new Date().toISOString();
    const meta: CentreLogMeta = {
      ...entry.meta,
      status,
      ...(error ? { error } : {}),
      // Read implies delivered: a read report that arrives first stands in for both.
      ...((status === "delivered" || status === "read") && !entry.meta.deliveredAt ? { deliveredAt: reportedAt } : {}),
      ...(status === "read" && !entry.meta.readAt ? { readAt: reportedAt } : {}),
      updatedAt: new Date().toISOString(),
    };
    await store.put(key, JSON.stringify(entry.value), { metadata: meta, expirationTtl: KEEP_SECONDS });
  } catch (err) {
    console.error(JSON.stringify({ event: "whatsapp_centre_status_error", error: err instanceof Error ? err.message : String(err) }));
  }
}

