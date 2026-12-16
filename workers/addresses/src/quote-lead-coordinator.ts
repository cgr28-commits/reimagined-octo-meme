/**
 * Per-fingerprint quote / contact email claim (Cloudflare Durable Object).
 *
 * Storage is strongly consistent. `blockConcurrencyWhile` serialises claim and
 * release so concurrent Worker requests cannot both send the same email.
 * The lock is never held across Resend / operational-email I/O.
 */

export class QuoteLeadCoordinator implements DurableObject {
  constructor(private readonly ctx: DurableObjectState) {}

  async alarm() { await this.ctx.storage.deleteAll(); }

  async fetch(request: Request): Promise<Response> {
    const action = new URL(request.url).pathname.replace(/^\//, "") || "claim";

    // Payment operations use their own hashed object IDs. Claims are persistent:
    // an interrupted external operation is never automatically repeated.
    if (action === "operation-begin" || action === "operation-finish" || action === "operation-release") {
      const body = await request.json() as {token:string; digest:string; result?:unknown; retrySafe?:boolean};
      return this.ctx.blockConcurrencyWhile(async () => {
        type Operation = {token:string; digest:string; result?:unknown; complete?:boolean};
        const existing = await this.ctx.storage.get<Operation>("operation");
        if (action === "operation-release") {
          // Only a finished claim whose stored digest still matches what the caller
          // just inspected is released (its payment page was closed unpaid).
          const released = Boolean(existing?.complete && existing.digest === body.digest);
          if (released) await this.ctx.storage.delete("operation");
          return Response.json({released});
        }
        if (action === "operation-begin") {
          if (existing) return Response.json(existing.complete
            ? {state:"complete", digest:existing.digest, result:existing.result}
            : {state:"busy"});
          await this.ctx.storage.put("operation", {token:body.token,digest:body.digest});
          return Response.json({state:"acquired"});
        }
        if (!existing || existing.token !== body.token) return new Response("Claim mismatch",{status:409});
        if (body.retrySafe) await this.ctx.storage.delete("operation");
        else {
          await this.ctx.storage.put("operation", {...existing,result:body.result,complete:true});
          await this.ctx.storage.setAlarm(Date.now() + 60 * 86400000);
        }
        return Response.json({ok:true});
      });
    }

    // Owner approval of a personal quote (PR #1207 review, 16 Dec 2026): one approval runs at a
    // time per quote request, before any payment page is created. A finished approval with the same
    // digest returns its stored result (a retry sends and creates nothing). An approval that started
    // but never finished (Worker died) can be taken over once its lease has run out.
    if (action === "approval-begin" || action === "approval-finish") {
      const body = (await request.json()) as { token: string; digest?: string; leaseSeconds?: number; result?: unknown; failed?: boolean };
      return this.ctx.blockConcurrencyWhile(async () => {
        type Approval = { token: string; digest: string; startedAt: number; leaseUntil: number; complete?: boolean; result?: unknown };
        const now = Date.now();
        const existing = await this.ctx.storage.get<Approval>("approval");
        if (action === "approval-begin") {
          if (existing && !existing.complete && existing.leaseUntil > now) return Response.json({ state: "busy" });
          if (existing?.complete && existing.digest === body.digest) return Response.json({ state: "complete", result: existing.result });
          const lease = Math.min(Math.max(Number(body.leaseSeconds) || 120, 30), 600);
          await this.ctx.storage.put("approval", { token: body.token, digest: String(body.digest ?? ""), startedAt: now, leaseUntil: now + lease * 1000 });
          await this.ctx.storage.setAlarm(now + 30 * 86400000);
          return Response.json({ state: "acquired" });
        }
        if (!existing || existing.token !== body.token) return new Response("Claim mismatch", { status: 409 });
        if (body.failed) await this.ctx.storage.delete("approval");
        else await this.ctx.storage.put("approval", { ...existing, complete: true, result: body.result });
        return Response.json({ ok: true });
      });
    }

    if (action === "limit") {
      const allowed = await this.ctx.blockConcurrencyWhile(async () => {
        const now = Date.now();
        const current = await this.ctx.storage.get<{ count: number; until: number }>("rate");
        const rate = current && current.until > now ? current : { count: 0, until: now + 3600000 };
        if (rate.count >= 60) return false;
        rate.count++;
        await this.ctx.storage.put("rate", rate);
        await this.ctx.storage.setAlarm(rate.until);
        return true;
      });
      return Response.json({ allowed });
    }
    if (action === "claim") {
      const claimed = await this.ctx.blockConcurrencyWhile(async () => {
        const existing = await this.ctx.storage.get<string>("claimed");
        if (existing) {
          return false;
        }
        await this.ctx.storage.put("claimed", "1");
        if (new URL(request.url).searchParams.get("expires") === "true") {
          await this.ctx.storage.setAlarm(Date.now() + 60 * 86400000);
        }
        return true;
      });
      return Response.json({ claimed });
    }

    // Time-limited claim (automatic email acknowledgements: one per sender per 24 hours).
    // Atomic: simultaneous requests for the same object get exactly one "claimed: true".
    if (action === "hold") {
      const seconds = Math.min(Math.max(Number(new URL(request.url).searchParams.get("seconds")) || 0, 60), 7 * 86400);
      const claimed = await this.ctx.blockConcurrencyWhile(async () => {
        const now = Date.now();
        const until = await this.ctx.storage.get<number>("holdUntil");
        if (typeof until === "number" && until > now) return false;
        await this.ctx.storage.put("holdUntil", now + seconds * 1000);
        await this.ctx.storage.setAlarm(now + seconds * 1000);
        return true;
      });
      return Response.json({ claimed });
    }

    if (action === "peek") {
      const existing = await this.ctx.storage.get<string>("claimed");
      return Response.json({ claimed: Boolean(existing) });
    }

    if (action === "release") {
      await this.ctx.blockConcurrencyWhile(async () => {
        await this.ctx.storage.delete("claimed");
      });
      return Response.json({ released: true });
    }

    return new Response("Not found", { status: 404 });
  }
}

export type QuoteLeadCoordinatorNamespace = DurableObjectNamespace;

export async function coordinatorClaim(
  ns: QuoteLeadCoordinatorNamespace,
  fingerprint: string,
): Promise<boolean> {
  const stub = ns.get(ns.idFromName(fingerprint));
  const response = await stub.fetch(`https://quote-lead-coordinator/claim${fingerprint.startsWith("booking-started:") ? "?expires=true" : ""}`, {
    method: "POST",
  });
  const payload = (await response.json().catch(() => null)) as { claimed?: unknown } | null;
  return payload?.claimed === true;
}

/** Atomic time-limited claim on its own object (name prefix keeps it apart from other claims). */
export async function coordinatorHold(ns: QuoteLeadCoordinatorNamespace, name: string, seconds: number): Promise<boolean> {
  const stub = ns.get(ns.idFromName(name));
  const response = await stub.fetch(`https://quote-lead-coordinator/hold?seconds=${Math.floor(seconds)}`, { method: "POST" });
  const payload = (await response.json().catch(() => null)) as { claimed?: unknown } | null;
  return payload?.claimed === true;
}

export async function coordinatorPeek(
  ns: QuoteLeadCoordinatorNamespace,
  fingerprint: string,
): Promise<boolean> {
  const stub = ns.get(ns.idFromName(fingerprint));
  const response = await stub.fetch("https://quote-lead-coordinator/peek");
  const payload = (await response.json().catch(() => null)) as { claimed?: unknown } | null;
  return payload?.claimed === true;
}

export async function coordinatorRelease(
  ns: QuoteLeadCoordinatorNamespace,
  fingerprint: string,
): Promise<void> {
  const stub = ns.get(ns.idFromName(fingerprint));
  await stub.fetch("https://quote-lead-coordinator/release", { method: "POST" });
}

export type ApprovalBegin = { state: "acquired" } | { state: "busy" } | { state: "complete"; result: unknown };

/** Atomic per-request approval claim (personal quotes). See "approval-begin" above. */
export async function approvalBegin(
  ns: QuoteLeadCoordinatorNamespace,
  name: string,
  input: { token: string; digest: string; leaseSeconds?: number },
): Promise<ApprovalBegin> {
  const stub = ns.get(ns.idFromName(name));
  const response = await stub.fetch("https://quote-lead-coordinator/approval-begin", { method: "POST", body: JSON.stringify(input) });
  if (!response.ok) throw new Error(`approval claim failed (${response.status})`);
  return (await response.json()) as ApprovalBegin;
}

export async function approvalFinish(
  ns: QuoteLeadCoordinatorNamespace,
  name: string,
  input: { token: string; result?: unknown; failed?: boolean },
): Promise<void> {
  const stub = ns.get(ns.idFromName(name));
  await stub.fetch("https://quote-lead-coordinator/approval-finish", { method: "POST", body: JSON.stringify(input) });
}
