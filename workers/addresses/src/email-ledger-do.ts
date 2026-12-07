/**
 * EmailLedger Durable Object: one instance per send key ("email:<sendKey>").
 * Holds the Email Centre record and the exact provider request, and applies every
 * status change atomically, so two Workers can never send the same email twice and
 * a reconciliation always repeats the identical request.
 *
 * The same class also serves "early:<provider email id>" instances: delivery events
 * that arrive before the email is logged (the provider can report "delivered" before
 * our Worker has recorded the provider's id, or when the reply was lost). They are
 * held here and handed over, once, when the email is linked to that id. One instance
 * per provider id, so holding and linking can never cross each other.
 */

import {
  applyEmailTransition,
  emailIdForSendKey,
  isValidSendKey,
  toEmailIndexRow,
  type EmailRecord,
  type EmailTransition,
} from "../shared/email-ledger";
import { EMAIL_INDEX_NAME } from "./email-index-do";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export type EmailLedgerBegin = {
  sendKey: string;
  type: string;
  to: string;
  toName?: string;
  subject: string;
  ref?: string;
  isTest: boolean;
  /** Do not send after this time (ISO). */
  notAfter?: string;
  /** Exact JSON body sent to the provider (identical on every attempt). */
  payload: string;
  /**
   * What to re-check before a held email is sent (e.g. the short-notice request or saved quote).
   * Stored beside the payload, never in the record the owner list shows.
   */
  relevance?: EmailRelevance;
};

/** Which booking / quotation a held email depends on. */
export type EmailRelevance = { kind: string; ref: string };

/** A signed provider event held until its email is linked. */
export type EarlyEmailEvent = {
  webhookEventId: string;
  type: string;
  createdAt?: string;
  error?: string;
  receivedAt: string;
};

const EARLY_EVENT_LIMIT = 20;
const EARLY_EVENT_TTL_MS = 7 * 86400_000;

/** Index push retry: 1, 2, 4 … 60 minutes. */
const INDEX_RETRY_MS = (n: number) => Math.min(60, 2 ** Math.min(n, 6)) * 60_000;

export class EmailLedger implements DurableObject {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: { EMAIL_INDEX?: DurableObjectNamespace } = {},
  ) {}

  /**
   * Push this email's row to the Email Centre index after every change. Versioned, so
   * pushes that arrive out of order are harmless. If the index cannot be reached
   * (Cloudflare error or quota), the record is marked and an alarm retries with backoff:
   * the index catches up, nothing is lost and nothing needs a scan.
   */
  private async pushIndex(record: EmailRecord): Promise<void> {
    const ns = this.env.EMAIL_INDEX;
    if (!ns) return;
    try {
      const res = await ns.get(ns.idFromName(EMAIL_INDEX_NAME)).fetch("https://email-index/upsert", {
        method: "POST",
        body: JSON.stringify({ row: toEmailIndexRow(record) }),
      });
      if (!res.ok) throw new Error(`index HTTP ${res.status}`);
      if (await this.ctx.storage.get("indexRetries")) await this.ctx.storage.delete("indexRetries");
    } catch {
      const n = ((await this.ctx.storage.get<number>("indexRetries")) ?? 0) + 1;
      await this.ctx.storage.put("indexRetries", n);
      if (typeof this.ctx.storage.setAlarm === "function") await this.ctx.storage.setAlarm(this.now().getTime() + INDEX_RETRY_MS(n - 1));
    }
  }

  protected now(): Date {
    return new Date();
  }

  async fetch(request: Request): Promise<Response> {
    const action = new URL(request.url).pathname.split("/").pop();
    const body = request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {};
    switch (action) {
      case "begin":
        return this.begin(body as unknown as EmailLedgerBegin);
      case "transition":
        return this.transition(body);
      case "mark-alerted":
        return this.markAlerted();
      case "lease":
        return this.lease(body);
      case "lease-release":
        return this.leaseRelease(body);
      case "get":
        return this.get(body.includePayload === true);
      case "early-hold":
        return this.earlyHold(body);
      case "early-link":
        return this.earlyLink(body);
      case "mark-linked":
        return this.markLinked();
      case "reindex":
        return this.reindex();
      default:
        return json({ error: "Unknown action" }, 404);
    }
  }

  private begin(b: EmailLedgerBegin): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (!isValidSendKey(b.sendKey) || typeof b.payload !== "string" || !b.to || !b.subject) return json({ error: "Invalid email" }, 400);
      const existing = await this.ctx.storage.get<EmailRecord>("record");
      if (existing) {
        if (existing.sendKey !== b.sendKey) return json({ error: "Wrong instance" }, 409);
        return json({ created: false, record: existing });
      }
      const at = this.now().toISOString();
      const record: EmailRecord = {
        id: emailIdForSendKey(b.sendKey),
        sendKey: b.sendKey,
        type: String(b.type).slice(0, 60),
        to: String(b.to).slice(0, 254),
        ...(b.toName ? { toName: String(b.toName).slice(0, 100) } : {}),
        subject: String(b.subject).slice(0, 300),
        ...(b.ref ? { ref: String(b.ref).slice(0, 80) } : {}),
        isTest: b.isTest === true,
        ...(typeof b.notAfter === "string" && !Number.isNaN(Date.parse(b.notAfter)) ? { notAfter: new Date(b.notAfter).toISOString() } : {}),
        version: 1,
        status: "queued",
        createdAt: at,
        updatedAt: at,
        attempts: 0,
        webhookEventIds: [],
        history: [{ at, from: "new", to: "queued", source: "system" }],
      };
      const relevance =
        b.relevance && typeof b.relevance.kind === "string" && typeof b.relevance.ref === "string"
          ? { kind: b.relevance.kind.slice(0, 40), ref: b.relevance.ref.slice(0, 200) }
          : undefined;
      await this.ctx.storage.put({ record, payload: b.payload, ...(relevance ? { relevance } : {}) });
      return json({ created: true, record });
    }).then(async (res) => {
      const body = (await res.clone().json()) as { created?: boolean; record?: EmailRecord };
      if (body.created && body.record) await this.pushIndex(body.record);
      return res;
    });
  }

  private transition(body: Record<string, unknown>): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const record = await this.ctx.storage.get<EmailRecord>("record");
      if (!record) return json({ error: "Not found" }, 404);
      const t = body.transition as EmailTransition;
      if (body.expectStatus && record.status !== body.expectStatus) return json({ changed: false, record });
      const next = applyEmailTransition(record, { ...t, at: t.at || this.now().toISOString() });
      if (!next) return json({ changed: false, record });
      await this.ctx.storage.put("record", next);
      return json({ changed: true, record: next });
    }).then(async (res) => {
      const body = (await res.clone().json()) as { changed?: boolean; record?: EmailRecord };
      if (body.changed && body.record) await this.pushIndex(body.record);
      return res;
    });
  }

  /** Owner alert claimed once per email (whatever its status). */
  private markAlerted(): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const record = await this.ctx.storage.get<EmailRecord>("record");
      if (!record) return json({ error: "Not found" }, 404);
      if (record.ownerAlertedAt) return json({ changed: false, record });
      const next = { ...record, ownerAlertedAt: this.now().toISOString(), version: (record.version ?? 0) + 1 };
      await this.ctx.storage.put("record", next);
      return json({ changed: true, record: next });
    }).then(async (res) => {
      const body = (await res.clone().json()) as { changed?: boolean; record?: EmailRecord };
      if (body.changed && body.record) await this.pushIndex(body.record);
      return res;
    });
  }

  /** Retries a failed index push (email records), or clears unlinked early events (early: instances). */
  async alarm(): Promise<void> {
    const record = await this.ctx.storage.get<EmailRecord>("record");
    if (record) {
      if (await this.ctx.storage.get<number>("indexRetries")) await this.pushIndex(record);
      return;
    }
    await this.ctx.blockConcurrencyWhile(async () => {
      const linked = await this.ctx.storage.get<string>("early:link");
      if (!linked) await this.ctx.storage.delete("early:events");
    });
  }

  /** Push the current record to the index again (one-off copy of records made before the index existed). */
  private async reindex(): Promise<Response> {
    const record = await this.ctx.storage.get<EmailRecord>("record");
    if (!record) return json({ error: "Not found" }, 404);
    const current = record.version ? record : { ...record, version: 1 };
    if (!record.version) await this.ctx.storage.put("record", current);
    await this.pushIndex(current);
    return json({ ok: true, record: current });
  }

  /** Held early events for this email's provider id have been handed over and applied. */
  private markLinked(): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const record = await this.ctx.storage.get<EmailRecord>("record");
      if (!record) return json({ error: "Not found" }, 404);
      if (record.eventsLinkedAt) return json({ changed: false, record });
      const next = { ...record, eventsLinkedAt: this.now().toISOString(), version: (record.version ?? 0) + 1 };
      await this.ctx.storage.put("record", next);
      return json({ changed: true, record: next });
    }).then(async (res) => {
      const body = (await res.clone().json()) as { changed?: boolean; record?: EmailRecord };
      if (body.changed && body.record) await this.pushIndex(body.record);
      return res;
    });
  }

  /** Only one attempt at a time; expires so a crashed Worker cannot block it for ever. */
  private lease(body: Record<string, unknown>): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const token = typeof body.token === "string" ? body.token : "";
      const ttlMs = typeof body.ttlMs === "number" ? Math.min(Math.max(body.ttlMs, 5_000), 120_000) : 60_000;
      if (token.length < 8) return json({ error: "Invalid lease" }, 400);
      const now = this.now().getTime();
      const held = await this.ctx.storage.get<{ token: string; until: number }>("lease");
      if (held && held.until > now && held.token !== token) return json({ acquired: false });
      await this.ctx.storage.put("lease", { token, until: now + ttlMs });
      return json({ acquired: true });
    });
  }

  private leaseRelease(body: Record<string, unknown>): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const held = await this.ctx.storage.get<{ token: string; until: number }>("lease");
      if (held && held.token === body.token) await this.ctx.storage.delete("lease");
      return json({ released: true });
    });
  }

  /**
   * Hold an early event. If the email is already linked, nothing is held: the caller
   * applies it straight away to the returned send key.
   */
  private earlyHold(body: Record<string, unknown>): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const linked = await this.ctx.storage.get<string>("early:link");
      if (linked) return json({ held: false, sendKey: linked });
      const e = body.event as EarlyEmailEvent | undefined;
      if (!e || typeof e.webhookEventId !== "string" || !e.webhookEventId || typeof e.type !== "string") return json({ error: "Invalid event" }, 400);
      const events = (await this.ctx.storage.get<EarlyEmailEvent[]>("early:events")) ?? [];
      if (!events.some((x) => x.webhookEventId === e.webhookEventId)) {
        events.push({ ...e, receivedAt: this.now().toISOString() });
        await this.ctx.storage.put("early:events", events.slice(-EARLY_EVENT_LIMIT));
        // Events for emails never sent through the Email Centre (older senders) are cleared after 7 days.
        if (events.length === 1 && typeof this.ctx.storage.setAlarm === "function") {
          await this.ctx.storage.setAlarm(this.now().getTime() + EARLY_EVENT_TTL_MS);
        }
      }
      return json({ held: true, count: Math.min(events.length, EARLY_EVENT_LIMIT) });
    });
  }

  /**
   * Link this provider id to its email (once) and hand over every held event. Events
   * are kept (at most 20): handing them over again is harmless because each event id
   * is applied to the email once, and nothing is lost if the Worker stops half-way.
   */
  private earlyLink(body: Record<string, unknown>): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const sendKey = typeof body.sendKey === "string" ? body.sendKey : "";
      if (!isValidSendKey(sendKey)) return json({ error: "Invalid send key" }, 400);
      const linked = await this.ctx.storage.get<string>("early:link");
      if (linked && linked !== sendKey) return json({ error: "Linked to another email" }, 409);
      if (!linked) await this.ctx.storage.put("early:link", sendKey);
      const events = (await this.ctx.storage.get<EarlyEmailEvent[]>("early:events")) ?? [];
      return json({ linked: true, events });
    });
  }

  private async get(includePayload: boolean): Promise<Response> {
    const record = await this.ctx.storage.get<EmailRecord>("record");
    if (!record) return json({ error: "Not found" }, 404);
    const payload = includePayload ? await this.ctx.storage.get<string>("payload") : undefined;
    const relevance = includePayload ? await this.ctx.storage.get<EmailRelevance>("relevance") : undefined;
    return json({ record, ...(payload ? { payload } : {}), ...(relevance ? { relevance } : {}) });
  }
}
