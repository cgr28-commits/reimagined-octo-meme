/**
 * BookingChanges Durable Object (owner brief, 21 Dec 2026). Strongly consistent records for two things
 * that must never be decided twice:
 *
 *   instance "requests"         every booking change request, its status and its full history;
 *   instance "offer:<booking>"  who is using one personalised 5% loyalty offer, and whether it is spent.
 *
 * Each action runs to completion before the next starts, so two taps, two browser tabs or a customer and
 * the owner acting together can never both win. It only stores and decides: it never calls Stripe, sends a
 * message or touches a booking. The Worker does that (booking-change-requests.ts, loyalty-offer-claims.ts).
 */
import {
  BOOKING_CHANGE_ACTIVE,
  isBookingChangeActive,
  type BookingChangeAuditEntry,
  type BookingChangeRequest,
  type BookingChangeStatus,
} from "../shared/booking-change";

export const BOOKING_CHANGES_NAME = "requests";
const RETENTION_MS = 400 * 86_400_000;

export type OfferHolder = {
  /** Which checkout or request is using the offer. */
  key: string;
  untilMs: number;
  checkoutId?: string;
  checkoutReference?: string;
};
export type OfferState = { holder?: OfferHolder; redeemedBy?: string; redeemedAt?: string };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export class BookingChanges implements DurableObject {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly ctx: DurableObjectState) {}

  protected now(): Date {
    return new Date();
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async fetch(request: Request): Promise<Response> {
    const action = new URL(request.url).pathname.split("/").pop() ?? "";
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    return this.serial(async () => {
      switch (action) {
        case "submit":
          return json(await this.submit(body.record as BookingChangeRequest));
        case "get":
          return json({ record: (await this.read(String(body.id ?? ""))) ?? null });
        case "for-booking":
          return json({ records: await this.forBooking(String(body.paymentReference ?? "")) });
        case "list":
          return json({ records: await this.list(body.activeOnly === true, Number(body.limit) || 100) });
        case "transition":
          return json(await this.transition(body as TransitionInput));
        case "purge":
          return json({ removed: await this.purge() });
        case "offer-state":
          return json(await this.offer());
        case "offer-hold":
          return json(await this.offerHold(body.holder as OfferHolder, body.replacesKey as string | undefined));
        case "offer-move":
          return json(await this.offerMove(String(body.fromKey ?? ""), body.holder as OfferHolder));
        case "offer-release":
          return json(await this.offerRelease(String(body.key ?? "")));
        case "offer-redeem":
          return json(await this.offerRedeem(String(body.bookingReference ?? "")));
        default:
          return json({ error: "unknown action" }, 404);
      }
    });
  }

  // ── Booking change requests ──────────────────────────────────────────────────────────────────────

  private read(id: string): Promise<BookingChangeRequest | undefined> {
    return id ? this.ctx.storage.get<BookingChangeRequest>(`req:${id}`) : Promise.resolve(undefined);
  }

  private async submit(record: BookingChangeRequest) {
    const activeId = await this.ctx.storage.get<string>(`active:${record.paymentReference}`);
    const active = activeId ? await this.read(activeId) : undefined;
    if (active && isBookingChangeActive(active.status)) {
      return { ok: false as const, code: "active_exists" as const, record: active };
    }
    await this.ctx.storage.put(`req:${record.id}`, record);
    await this.ctx.storage.put(`active:${record.paymentReference}`, record.id);
    await this.ctx.storage.put(`ref:${record.paymentReference}:${record.submittedAt}`, record.id);
    return { ok: true as const, record };
  }

  private async forBooking(paymentReference: string): Promise<BookingChangeRequest[]> {
    if (!paymentReference) return [];
    const ids = [...(await this.ctx.storage.list<string>({ prefix: `ref:${paymentReference}:` })).values()];
    const out: BookingChangeRequest[] = [];
    for (const id of ids) {
      const record = await this.read(id);
      if (record) out.push(record);
    }
    return out.sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
  }

  private async list(activeOnly: boolean, limit: number): Promise<BookingChangeRequest[]> {
    const all = [...(await this.ctx.storage.list<BookingChangeRequest>({ prefix: "req:" })).values()];
    return all
      .filter((r) => !activeOnly || isBookingChangeActive(r.status))
      .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))
      .slice(0, limit);
  }

  /** Moves a request on only if it is still where the caller saw it. Every move is added to its history. */
  private async transition(input: TransitionInput) {
    const record = await this.read(input.id);
    if (!record) return { ok: false as const, code: "not_found" as const };
    if (!input.from.includes(record.status) || (input.version !== undefined && input.version !== record.version)) {
      return { ok: false as const, code: "changed" as const, record };
    }
    const status = input.to ?? record.status;
    const next: BookingChangeRequest = {
      ...record,
      ...(input.patch ?? {}),
      id: record.id,
      paymentReference: record.paymentReference,
      submittedAt: record.submittedAt,
      original: record.original,
      status,
      version: record.version + 1,
      updatedAt: this.now().toISOString(),
      audit: [...record.audit, ...(input.audit ? [{ ...input.audit, at: this.now().toISOString(), status }] : [])],
    };
    await this.ctx.storage.put(`req:${record.id}`, next);
    if (!BOOKING_CHANGE_ACTIVE.includes(status)) await this.ctx.storage.delete(`active:${record.paymentReference}`);
    return { ok: true as const, record: next };
  }

  private async purge(): Promise<number> {
    const cutoff = this.now().getTime() - RETENTION_MS;
    let removed = 0;
    for (const r of await this.list(false, 10_000)) {
      if (isBookingChangeActive(r.status) || Date.parse(r.updatedAt) > cutoff) continue;
      await this.ctx.storage.delete(`req:${r.id}`);
      await this.ctx.storage.delete(`ref:${r.paymentReference}:${r.submittedAt}`);
      removed++;
    }
    return removed;
  }

  // ── One loyalty offer ───────────────────────────────────────────────────────────────────────────

  private async offer(): Promise<OfferState> {
    return (await this.ctx.storage.get<OfferState>("offer")) ?? {};
  }

  private liveHolder(state: OfferState): OfferHolder | undefined {
    return state.holder && state.holder.untilMs > this.now().getTime() ? state.holder : undefined;
  }

  /** `replacesKey`: the earlier checkout the caller has just closed. Anyone else's live hold is refused. */
  private async offerHold(holder: OfferHolder, replacesKey?: string) {
    const state = await this.offer();
    if (state.redeemedBy) return { ok: false as const, code: "redeemed" as const };
    const live = this.liveHolder(state);
    if (live && live.key !== holder.key && live.key !== replacesKey) {
      return { ok: false as const, code: "held" as const, holder: live };
    }
    await this.ctx.storage.put("offer", { ...state, holder });
    return { ok: true as const };
  }

  private async offerMove(fromKey: string, holder: OfferHolder) {
    const state = await this.offer();
    if (state.redeemedBy) return { ok: false as const, code: "redeemed" as const };
    if (state.holder?.key !== fromKey) return { ok: false as const, code: "lost" as const };
    await this.ctx.storage.put("offer", { ...state, holder });
    return { ok: true as const };
  }

  private async offerRelease(key: string) {
    const state = await this.offer();
    if (state.redeemedBy || state.holder?.key !== key) return { ok: false as const };
    await this.ctx.storage.put("offer", { ...state, holder: undefined });
    return { ok: true as const };
  }

  /** Called only after the booking is paid and saved. A repeat for the same booking is harmless. */
  private async offerRedeem(bookingReference: string) {
    const state = await this.offer();
    if (state.redeemedBy) return { ok: state.redeemedBy === bookingReference, redeemedBy: state.redeemedBy };
    await this.ctx.storage.put("offer", { redeemedBy: bookingReference, redeemedAt: this.now().toISOString() } satisfies OfferState);
    return { ok: true, redeemedBy: bookingReference };
  }
}

export type TransitionInput = {
  id: string;
  from: BookingChangeStatus[];
  to?: BookingChangeStatus;
  version?: number;
  patch?: Partial<BookingChangeRequest>;
  audit?: Omit<BookingChangeAuditEntry, "at" | "status">;
};

/** Typed calls to one instance. Throws when the store can't be reached: callers must fail safe. */
export async function callBookingChanges<T>(
  namespace: DurableObjectNamespace | undefined,
  instance: string,
  action: string,
  body: Record<string, unknown> = {},
): Promise<T> {
  if (!namespace) throw new Error("Booking changes store is not configured");
  const response = await namespace
    .get(namespace.idFromName(instance))
    .fetch(`https://booking-changes/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  if (!response.ok) throw new Error(`Booking changes store unavailable (${response.status})`);
  return (await response.json()) as T;
}
