/**
 * Per-booking refund coordinator (Cloudflare Durable Object).
 *
 * Uses Durable Object storage for strongly consistent operation-state.
 * `blockConcurrencyWhile` is used ONLY for short atomic reserve/update of
 * operation state — never held across SumUp, email, or calendar I/O
 * (Cloudflare applies a ~30s timeout and advises against external I/O inside it).
 *
 * Flow:
 * 1. Atomically reserve → processing (intended amount / idempotency / payment ref)
 * 2. Run SumUp + booking persist outside the block
 * 3. onProcessorAccepted → short put of processor_accepted (before email/calendar)
 * 4. Side effects (email/calendar/tracking) outside the block
 * 5. Short put of completed / reconciliation_required / failed
 *
 * Invariant: only one SumUp refund attempt may be authorised at a time per payment.
 * Email/calendar failures must never allow another monetary refund.
 */

import { recordPaidAnotherWay, type PaidAnotherWayResult } from "./paid-another-way";
import { refreshBookingRefunds } from "./refund-status";
import { configureStripe } from "../shared/stripe-payments";
import {
  tellOwnerRefundFailed,
  releaseHeldRefundEmail,
  processBookingRefundOrCancel,
  type ProcessRefundOptions,
  type RefundIssueResult,
} from "./refund-handlers";

export type RefundCoordinatorEnv = {
  STRIPE_SECRET_KEY?: string;
  SUMUP_API_KEY?: string;
  SUMUP_MERCHANT_CODE?: string;
  TRACKING_STORE?: KVNamespace;
  BOOKING_TO_EMAIL?: string;
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?: string;
  GOOGLE_CALENDAR_ID?: string;
  OWNER_ACCESS_KEY?: string;
  DRIVER_ACCESS_KEY?: string;
  RESEND_API_KEY?: string;
  WEB3FORMS_ACCESS_KEY?: string;
  BOOKING_FROM_EMAIL?: string;
  EMAIL?: {
    send(message: {
      to: string;
      from: string | { email: string; name?: string };
      subject: string;
      text?: string;
      replyTo?: string | { email: string; name?: string };
    }): Promise<{ messageId?: string }>;
  };
};

type RefundCoordinatorRequest = ProcessRefundOptions & {
  paymentReference: string;
  /** Must already be verified by the Worker HTTP handler. */
  confirmOwnerKeyVerified: true;
};

type CoordinatorOpState =
  | "processing"
  | "processor_accepted"
  | "completed"
  | "failed"
  | "reconciliation_required";

type StoredRefundOp = {
  paymentReference: string;
  idempotencyKey: string;
  intendedAmount: number | null;
  cancelBooking: boolean;
  actionKind: string;
  state: CoordinatorOpState;
  reservedAt: string;
  updatedAt: string;
  auditId?: string;
  lastResult?: RefundIssueResult;
};

type ReservationOutcome =
  | { kind: "reserved"; op: StoredRefundOp }
  | { kind: "resume"; op: StoredRefundOp }
  | { kind: "already_done"; op: StoredRefundOp }
  | { kind: "busy"; op: StoredRefundOp };

const OP_KEY = "activeRefundOp";

/**
 * One Durable Object instance per payment reference (idFromName).
 * Only one SumUp refund attempt may be authorised at a time for that booking.
 */
export class RefundCoordinator implements DurableObject {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: RefundCoordinatorEnv,
  ) {
    // Durable Objects run outside the Worker's fetch/scheduled handlers, so the
    // Stripe key must be set here too (refunds and hold releases run in here).
    configureStripe(env);
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return Response.json({ ok: false, error: "Method not allowed" }, { status: 405 });
    }

    let body: RefundCoordinatorRequest;
    try {
      body = (await request.json()) as RefundCoordinatorRequest;
    } catch {
      return Response.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
    }

    const paymentReference = body?.paymentReference?.trim() ?? "";
    if (!paymentReference) {
      return Response.json({ ok: false, error: "Missing paymentReference" }, { status: 400 });
    }
    // Only Worker code can reach this address (no public route leads here). An unsuccessful pickup
    // uses it after checking Stripe itself, so one failed attempt can't block the booking for ever.
    if (new URL(request.url).pathname === "/release") return this.releaseFailed(String(body.idempotencyKey ?? "").trim());
    // This store is always up to date, unlike the booking store, which can lag by a minute after a refund.
    if (new URL(request.url).pathname === "/last") {
      const last = await this.ctx.storage.get<StoredRefundOp>(OP_KEY);
      return Response.json({ last: last ? { idempotencyKey: last.idempotencyKey, state: last.state, updatedAt: last.updatedAt } : null });
    }
    if (new URL(request.url).pathname === "/paid-another-way") return this.paidAnotherWay(body);
    if (new URL(request.url).pathname === "/refresh") return this.refreshStatus(paymentReference);
    if (body.confirmOwnerKeyVerified !== true) {
      return Response.json(
        {
          ok: false,
          paymentReference,
          error: "Refund coordinator requires prior server-side owner confirmation.",
        },
        { status: 401 },
      );
    }
    if (!body.confirmOwnerKey?.trim()) {
      return Response.json(
        {
          ok: false,
          paymentReference,
          error: "Re-enter OWNER_ACCESS_KEY to confirm this refund or cancellation.",
        },
        { status: 401 },
      );
    }

    const idempotencyKey = String(body.idempotencyKey ?? "").trim();
    if (!idempotencyKey) {
      return Response.json(
        { ok: false, paymentReference, error: "Missing idempotency key." },
        { status: 400 },
      );
    }

    const intendedAmount =
      body.amount != null && Number.isFinite(Number(body.amount)) ? Number(body.amount) : null;

    // Short atomic reservation only — no external I/O inside this block.
    const reservation = await this.ctx.blockConcurrencyWhile(() =>
      this.reserveOperation({
        paymentReference,
        idempotencyKey,
        intendedAmount,
        cancelBooking: Boolean(body.cancelBooking),
        actionKind: String(body.actionKind ?? ""),
      }),
    );

    if (reservation.kind === "busy") {
      return Response.json(
        {
          ok: false,
          paymentReference,
          error:
            "Another refund operation is already in progress for this booking. Wait and retry — do not issue a duplicate SumUp refund.",
          auditId: reservation.op.auditId,
        },
        { status: 409 },
      );
    }

    if (reservation.kind === "already_done" && reservation.op.lastResult) {
      return Response.json(
        {
          ...reservation.op.lastResult,
          alreadyProcessed: true,
        },
        { status: 200 },
      );
    }

    // External work (SumUp / email / calendar / KV) runs OUTSIDE blockConcurrencyWhile.
    // onProcessorAccepted persists durable state immediately after money success,
    // before side effects — so email/calendar failures cannot unlock another refund.
    let result: RefundIssueResult;
    try {
      result = await processBookingRefundOrCancel(this.env, {
        ...body,
        paymentReference,
        onProcessorAccepted: async ({ auditId }) => {
          await this.ctx.blockConcurrencyWhile(async () => {
            const current =
              (await this.ctx.storage.get<StoredRefundOp>(OP_KEY)) ?? reservation.op;
            if (current.idempotencyKey !== idempotencyKey) return;
            await this.ctx.storage.put(OP_KEY, {
              ...current,
              state: "processor_accepted",
              updatedAt: new Date().toISOString(),
              auditId,
            });
          });
        },
      });
    } catch (error) {
      await this.ctx.blockConcurrencyWhile(async () => {
        const current = (await this.ctx.storage.get<StoredRefundOp>(OP_KEY)) ?? reservation.op;
        if (current.idempotencyKey !== idempotencyKey) return;
        // If money may already have been accepted, keep processor_accepted; else reconcile.
        const nextState: CoordinatorOpState =
          current.state === "processor_accepted"
            ? "processor_accepted"
            : "reconciliation_required";
        await this.ctx.storage.put(OP_KEY, {
          ...current,
          state: nextState,
          updatedAt: new Date().toISOString(),
        });
      });
      return Response.json(
        {
          ok: false,
          paymentReference,
          error:
            error instanceof Error
              ? error.message
              : "Refund coordinator failed — reconciliation required before retry.",
        },
        { status: 502 },
      );
    }

    // Persist terminal / intermediate coordinator state (short block, no I/O).
    await this.ctx.blockConcurrencyWhile(async () => {
      const current = (await this.ctx.storage.get<StoredRefundOp>(OP_KEY)) ?? reservation.op;
      if (current.idempotencyKey !== idempotencyKey) return;

      let state: CoordinatorOpState;
      if (result.ok) {
        state = "completed";
      } else if (result.sumUpRefunded || current.state === "processor_accepted") {
        // Money moved — never clear to a state that would allow another SumUp attempt.
        state = "processor_accepted";
      } else if (result.error?.includes("uncertain") || result.auditId) {
        state = "reconciliation_required";
      } else {
        state = "failed";
      }

      await this.ctx.storage.put(OP_KEY, {
        ...current,
        state,
        updatedAt: new Date().toISOString(),
        auditId: result.auditId ?? current.auditId,
        lastResult: result.ok ? result : current.lastResult,
      });
    });

    const status = result.ok
      ? 200
      : result.error?.includes("OWNER_ACCESS_KEY") || result.error?.includes("Re-enter")
        ? 401
        : 502;

    return Response.json(result, { status });
  }

  /** A record of money already paid outside Stripe. Blocks refunds on this booking while it is saved. */
  private async paidAnotherWay(body: RefundCoordinatorRequest): Promise<Response> {
    await this.refreshing?.catch(() => undefined);
    const result = await this.ctx.blockConcurrencyWhile(async (): Promise<PaidAnotherWayResult> => {
      const op = await this.ctx.storage.get<StoredRefundOp>(OP_KEY);
      if (op?.state === "processing") return { ok: false, status: 409, error: "A refund is being sent on this booking. Wait for it to finish, then try again." };
      const saved = (await this.ctx.storage.get<Parameters<typeof recordPaidAnotherWay>[2]>("paid-another-way")) ?? [];
      return recordPaidAnotherWay(this.env, body as never, saved, (next) => this.ctx.storage.put("paid-another-way", next));
    });
    return Response.json(result, { status: result.ok ? 200 : result.status });
  }

  private refreshing: Promise<Response> | null = null;
  /** Checks refunds with Stripe, one check at a time, never while a refund is being sent. Sends nothing. */
  private async refreshStatus(paymentReference: string): Promise<Response> {
    const op = await this.ctx.storage.get<StoredRefundOp>(OP_KEY);
    if (op?.state === "processing") return Response.json({ error: "busy" }, { status: 409 });
    this.refreshing ??= (async () => {
      const result = await refreshBookingRefunds(this.env, paymentReference);
      if (!result) return Response.json({ error: "Booking not found." }, { status: 404 });
      // Customer refund emails held until Stripe confirmed (owner decision, 16 Dec 2026): sent once on
      // success, dropped on failure. The flag in this store makes a repeat check send nothing.
      for (const e of result.record.refundHistory ?? []) {
        if (e.customerEmailStatus !== "waiting_for_stripe" || (e.processorStatus !== "succeeded" && e.processorStatus !== "failed")) continue;
        const done = `refund-email:${e.id}`;
        if (await this.ctx.storage.get(done)) continue;
        await this.ctx.storage.put(done, true);
        await releaseHeldRefundEmail(this.env, paymentReference, e.id, e.processorStatus);
      }
      for (const f of result.newlyFailed) {
        // This store is always up to date, so the owner is told once even if the booking store is behind.
        const told = `refund-failed:${f.refundId}`;
        if (await this.ctx.storage.get(told)) continue;
        await this.ctx.storage.put(told, true);
        await tellOwnerRefundFailed(this.env, result.record, f);
      }
      const { record, progress } = result;
      return Response.json({ progress, amountRefunded: record.amountRefunded ?? 0, status: record.status, paymentStatus: record.paymentStatus });
    })().finally(() => { this.refreshing = null; });
    return (await this.refreshing).clone() as unknown as Response;
  }

  /** Clears an attempt that ended without a result. Never one that is running or was accepted. */
  private async releaseFailed(idempotencyKey: string): Promise<Response> {
    const released = await this.ctx.blockConcurrencyWhile(async () => {
      const current = await this.ctx.storage.get<StoredRefundOp>(OP_KEY);
      if (!current || !idempotencyKey || current.idempotencyKey !== idempotencyKey) return true;
      if (current.state === "processing" || current.state === "processor_accepted") return false;
      if (current.state === "reconciliation_required") await this.ctx.storage.put(OP_KEY, { ...current, state: "failed", updatedAt: new Date().toISOString() });
      return true;
    });
    return Response.json({ ok: released }, { status: released ? 200 : 409 });
  }

  private async reserveOperation(input: {
    paymentReference: string;
    idempotencyKey: string;
    intendedAmount: number | null;
    cancelBooking: boolean;
    actionKind: string;
  }): Promise<ReservationOutcome> {
    const now = new Date().toISOString();
    const existing = await this.ctx.storage.get<StoredRefundOp>(OP_KEY);
    const isExternalMark = input.actionKind === "mark_external_refund";

    if (existing) {
      const sameKey = existing.idempotencyKey === input.idempotencyKey;
      const inFlight =
        existing.state === "processing" ||
        existing.state === "reconciliation_required" ||
        existing.state === "processor_accepted";

      if (sameKey && existing.state === "completed" && existing.lastResult) {
        return { kind: "already_done", op: existing };
      }

      if (sameKey && inFlight && !isExternalMark) {
        // Same idempotency key may resume / reconcile — never authorise a second SumUp attempt blindly.
        const resumed: StoredRefundOp = {
          ...existing,
          state:
            existing.state === "processor_accepted"
              ? "processor_accepted"
              : "reconciliation_required",
          updatedAt: now,
        };
        await this.ctx.storage.put(OP_KEY, resumed);
        return { kind: "resume", op: resumed };
      }

      if (sameKey && inFlight && isExternalMark && existing.actionKind === "mark_external_refund") {
        // Resume the same external closeout idempotency key.
        const resumed: StoredRefundOp = {
          ...existing,
          state: "processing",
          updatedAt: now,
        };
        await this.ctx.storage.put(OP_KEY, resumed);
        return { kind: "resume", op: resumed };
      }

      if (inFlight && !isExternalMark) {
        // Normal SumUp refunds stay blocked while another op is in flight.
        return { kind: "busy", op: existing };
      }

      // External/manual closeout may supersede a stale/stuck SumUp refund lock.
      // Completed/failed prior ops (any key) also allow a new reservation below.
    }

    const op: StoredRefundOp = {
      paymentReference: input.paymentReference,
      idempotencyKey: input.idempotencyKey,
      intendedAmount: input.intendedAmount,
      cancelBooking: input.cancelBooking,
      actionKind: input.actionKind,
      state: "processing",
      reservedAt: now,
      updatedAt: now,
    };
    await this.ctx.storage.put(OP_KEY, op);
    return { kind: "reserved", op };
  }
}
