/**
 * EmailLedger Durable Object: one instance per send key ("email:<sendKey>").
 * Holds the Email Centre record and the exact provider request, and applies every
 * status change atomically, so two Workers can never send the same email twice and
 * a reconciliation always repeats the identical request.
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

  private async get(includePayload: boolean): Promise<Response> {
    const record = await this.ctx.storage.get<EmailRecord>("record");
    if (!record) return json({ error: "Not found" }, 404);
    const payload = includePayload ? await this.ctx.storage.get<string>("payload") : undefined;
    return json({ record, ...(payload ? { payload } : {}) });
  }
}
