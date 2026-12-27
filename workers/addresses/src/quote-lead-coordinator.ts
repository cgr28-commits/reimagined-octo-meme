/**
 * Per-fingerprint quote / contact email claim (Cloudflare Durable Object).
 *
 * Storage is strongly consistent. `blockConcurrencyWhile` serialises claim and
 * release so concurrent Worker requests cannot both send the same email.
 * The lock is never held across Resend / operational-email I/O.
 */

import { handleAvailabilityAuthority, handleFenceAlarm } from "./availability-authority";

export class QuoteLeadCoordinator implements DurableObject {
  constructor(private readonly ctx: DurableObjectState) {}

  /** Every version before 27 Dec 2026 only wipes here. The availability fence relies on that: see availability-authority.ts. */
  async alarm() { if (!(await handleFenceAlarm(this.ctx.storage))) await this.ctx.storage.deleteAll(); }

  async fetch(request: Request): Promise<Response> {
    const action = new URL(request.url).pathname.replace(/^\//, "") || "claim";

    // The owner's availability: the instance "availability-settings" sets no alarm and is kept for good;
    // "availability-fence" ticks by its alarm.
    if (action.startsWith("availability-")) {
      const body = (await request.json()) as Record<string, unknown>;
      return this.ctx.blockConcurrencyWhile(() => handleAvailabilityAuthority(this.ctx.storage, action, body));
    }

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
    //
    // Progress (second review of 16 Dec): once a payment page exists, and again once the email has gone,
    // the approval records it here. If anything fails after that, the claim keeps that progress and a retry
    // of the same approval resumes it: the same payment page, and no second email, so the saved quote always
    // matches what the customer was sent.
    //
    // Unresolved pages (fourth review, 16 Dec): a payment page that was made but never sent, and that the
    // provider has not confirmed closed, is kept here under its own key. It survives a changed price or
    // journey (a new digest), and every approval-begin returns the list, so a new link is only made once
    // each one is settled. Only "approval-unresolved" with remove:true takes one off.
    if (action === "approval-unresolved") {
      const body = (await request.json()) as { checkoutId?: string; remove?: boolean };
      const id = String(body.checkoutId ?? "").trim();
      if (!id) return new Response("checkoutId required", { status: 400 });
      return this.ctx.blockConcurrencyWhile(async () => {
        const list = (await this.ctx.storage.get<string[]>("unresolved")) ?? [];
        const next = body.remove ? list.filter((x) => x !== id) : list.includes(id) ? list : [...list, id];
        await this.ctx.storage.put("unresolved", next);
        await this.ctx.storage.setAlarm(Date.now() + 30 * 86400000);
        return Response.json({ ok: true, unresolved: next });
      });
    }
    if (action === "approval-begin" || action === "approval-finish" || action === "approval-progress") {
      const body = (await request.json()) as { token: string; digest?: string; leaseSeconds?: number; result?: unknown; failed?: boolean; discard?: boolean; progress?: Record<string, unknown> };
      return this.ctx.blockConcurrencyWhile(async () => {
        type Approval = { token: string; digest: string; startedAt: number; leaseUntil: number; complete?: boolean; result?: unknown; progress?: Record<string, unknown> };
        const now = Date.now();
        const existing = await this.ctx.storage.get<Approval>("approval");
        if (action === "approval-begin") {
          if (existing && !existing.complete && existing.leaseUntil > now) return Response.json({ state: "busy" });
          if (existing?.complete && existing.digest === body.digest) return Response.json({ state: "complete", result: existing.result });
          const unresolved = (await this.ctx.storage.get<string[]>("unresolved")) ?? [];
          const lease = Math.min(Math.max(Number(body.leaseSeconds) || 120, 30), 600);
          // The same approval, interrupted after a payment page was made: carry its progress forward.
          const resume = existing && !existing.complete && existing.progress && existing.digest === body.digest ? existing.progress : undefined;
          await this.ctx.storage.put("approval", { token: body.token, digest: String(body.digest ?? ""), startedAt: now, leaseUntil: now + lease * 1000, ...(resume ? { progress: resume } : {}) });
          await this.ctx.storage.setAlarm(now + 30 * 86400000);
          return Response.json(resume ? { state: "resume", progress: resume, unresolved } : { state: "acquired", unresolved });
        }
        if (!existing || existing.token !== body.token) return new Response("Claim mismatch", { status: 409 });
        if (action === "approval-progress") {
          await this.ctx.storage.put("approval", { ...existing, progress: { ...(existing.progress ?? {}), ...(body.progress ?? {}) } });
          return Response.json({ ok: true });
        }
        // A failure before anything was made is forgotten; after that, the progress is kept for the retry.
        // "discard": the approval is over and must not be resumed (for example, it expired before sending).
        if (body.failed) {
          if (existing.progress && !body.discard) await this.ctx.storage.put("approval", { ...existing, leaseUntil: 0 });
          else await this.ctx.storage.delete("approval");
        } else await this.ctx.storage.put("approval", { ...existing, complete: true, result: body.result });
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

export type ApprovalProgress = {
  approvedAt?: string;
  checkout?: { checkoutId: string; checkoutReference: string; paymentUrl: string } | null;
  /** Recorded just before the email call, so an interrupted send is never reported as "not sent". */
  emailAttempted?: boolean;
  emailSent?: boolean;
  emailPayUrl?: string;
  emailError?: string;
};
export type ApprovalBegin =
  | { state: "acquired"; unresolved?: string[] }
  | { state: "resume"; progress: ApprovalProgress; unresolved?: string[] }
  | { state: "busy" }
  | { state: "complete"; result: unknown };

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

/** Adds (or, with remove, takes off) an unsent payment page not yet confirmed closed. Throws on failure. */
export async function approvalUnresolved(
  ns: QuoteLeadCoordinatorNamespace,
  name: string,
  input: { checkoutId: string; remove?: boolean },
): Promise<void> {
  const stub = ns.get(ns.idFromName(name));
  const response = await stub.fetch("https://quote-lead-coordinator/approval-unresolved", { method: "POST", body: JSON.stringify(input) });
  if (!response.ok) throw new Error(`unresolved page not recorded (${response.status})`);
}

/** Records how far an approval got. Throws if it could not be recorded, so nothing further is sent. */
export async function approvalProgress(
  ns: QuoteLeadCoordinatorNamespace,
  name: string,
  input: { token: string; progress: ApprovalProgress },
): Promise<void> {
  const stub = ns.get(ns.idFromName(name));
  const response = await stub.fetch("https://quote-lead-coordinator/approval-progress", { method: "POST", body: JSON.stringify(input) });
  if (!response.ok) throw new Error(`approval progress not recorded (${response.status})`);
}

export async function approvalFinish(
  ns: QuoteLeadCoordinatorNamespace,
  name: string,
  input: { token: string; result?: unknown; failed?: boolean; discard?: boolean },
): Promise<void> {
  const stub = ns.get(ns.idFromName(name));
  await stub.fetch("https://quote-lead-coordinator/approval-finish", { method: "POST", body: JSON.stringify(input) });
}
