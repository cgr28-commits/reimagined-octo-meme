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
  type EmailRecord,
  type EmailTransition,
} from "../shared/email-ledger";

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
  /** Exact JSON body sent to the provider (identical on every attempt). */
  payload: string;
};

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

export class EmailLedger implements DurableObject {
  constructor(private readonly ctx: DurableObjectState) {}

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
        status: "queued",
        createdAt: at,
        updatedAt: at,
        attempts: 0,
        webhookEventIds: [],
        history: [{ at, from: "new", to: "queued", source: "system" }],
      };
      await this.ctx.storage.put("record", record);
      await this.ctx.storage.put("payload", b.payload);
      return json({ created: true, record });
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
    });
  }

  /** Owner alert claimed once per email (whatever its status). */
  private markAlerted(): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const record = await this.ctx.storage.get<EmailRecord>("record");
      if (!record) return json({ error: "Not found" }, 404);
      if (record.ownerAlertedAt) return json({ changed: false, record });
      const next = { ...record, ownerAlertedAt: this.now().toISOString() };
      await this.ctx.storage.put("record", next);
      return json({ changed: true, record: next });
    });
  }

  /** Clears held events that were never linked to an Email Centre email. */
  async alarm(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const linked = await this.ctx.storage.get<string>("early:link");
      if (!linked) await this.ctx.storage.delete("early:events");
    });
  }

  /** Held early events for this email's provider id have been handed over and applied. */
  private markLinked(): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const record = await this.ctx.storage.get<EmailRecord>("record");
      if (!record) return json({ error: "Not found" }, 404);
      if (record.eventsLinkedAt) return json({ changed: false, record });
      const next = { ...record, eventsLinkedAt: this.now().toISOString() };
      await this.ctx.storage.put("record", next);
      return json({ changed: true, record: next });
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
    return json({ record, ...(payload ? { payload } : {}) });
  }
}
