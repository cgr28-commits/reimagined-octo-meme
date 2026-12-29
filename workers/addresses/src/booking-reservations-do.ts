/**
 * Booking reservations ledger (Smart Journey Stage 2a) — Cloudflare Durable Object.
 *
 * ONE instance for the whole fleet (idFromName("fleet")), so every driver and every vehicle is
 * decided in the same place: a driver can never be booked twice across vehicle categories, and a
 * reassignment between drivers is a single step. A Durable Object handles one request at a time
 * and its storage is strongly consistent, so every hold / confirm / release decision is made
 * against the true, current state: two customers can never both win the same time or the same
 * empty journey, however close together they press Pay. (A small business's booking traffic is a
 * tiny fraction of what one Durable Object can serve.)
 *
 * The rules live in shared/booking-reservations.ts (pure, unit-tested). This class only loads the
 * state, applies one rule and saves the result. A durable alarm tidies lapsed holds; lapsed holds
 * are ignored by every rule anyway, so the alarm is housekeeping, never a correctness step.
 *
 * Stage 2a: nothing calls this yet from checkout, payment or cancellation. The only route that
 * reaches it is the owner's read-only view (/owner/reservations). Wiring it into the booking flow
 * is Stage 2c, behind its own switch, after owner approval.
 */
import {
  checkReservation,
  decideAttachCheckout,
  decideConfirm,
  decideDiscountStop,
  decideHold,
  decideManualSync,
  decideProcessing,
  decideReassign,
  decideRecordHandover,
  decideRelease,
  decideSameAirportGap,
  decideSourceChanged,
  decideSourceRestored,
  listReservations,
  sweepLedger,
  type DiscountStop,
  type DiscountStopResult,
  type HoldInput,
  type LedgerState,
  type ManualSyncInput,
  type Reservation,
  type SourceChange,
} from "../shared/booking-reservations";
import { normalizeSameAirportGap, type Handover } from "../shared/same-airport-handover";
import { applyJourneysChange, type JourneysChange, type JourneysChangeResult, type JourneysDoc } from "../shared/manual-journeys-store";
import { SJ_MAX_MANUAL_JOURNEYS, type SjManualJourney } from "../shared/smart-journey-records";

const RES_PREFIX = "r:";
const SOURCES_KEY = "invalid-sources";
const VERSIONS_KEY = "driver-versions";
const MANUAL_SYNC_VERSION_KEY = "manual-sync-version";
/** The owner's journeys: one key per journey (a value is limited in size) plus their version. */
const JOURNEY_PREFIX = "mj:";
const JOURNEYS_META_KEY = "mj-meta";
/** The emergency stop for discounted checkouts. Written only by its own operation, never by the general save. */
const STOP_KEY = "discount-stop";
/** The owner's same-airport gap (minutes). Written only by its own operation, never by the general save. */
const SAME_AIRPORT_GAP_KEY = "same-airport-gap";
export const FLEET_LEDGER = "fleet";

export type ReservationOp =
  | ({ op: "hold" } & HoldInput)
  | { op: "attach"; id?: string; idempotencyKey?: string; checkoutId: string; payableUntilMs?: number | null }
  | { op: "check"; id?: string; idempotencyKey?: string; checkoutId?: string }
  | ({ op: "processing" | "confirm" } & PaymentOp)
  | { op: "reassign"; id?: string; idempotencyKey?: string; checkoutId?: string; driver?: string; vehicle?: string; force?: boolean }
  | { op: "release"; id?: string; idempotencyKey?: string; checkoutId?: string; reason?: string; onlyIfHeld?: boolean; onlyIfUnpaid?: boolean }
  | { op: "source_changed"; sourceRef: string; change: SourceChange }
  | { op: "source_restored"; sourceRef: string }
  | { op: "list"; fromMs: number; toMs: number; driver?: string }
  | { op: "sweep" }
  | { op: "journeys_get"; seed?: JourneysDoc | null }
  | { op: "journeys_change"; change: JourneysChange; ifVersion?: number | null; seed?: JourneysDoc | null }
  | ({ op: "manual_sync" } & ManualSyncInput)
  | { op: "discount_stop"; stopped: boolean; note?: string }
  | { op: "discount_stop_get" }
  | { op: "same_airport_gap"; minutes: number }
  | { op: "same_airport_gap_get" }
  | { op: "record_handover"; id: string; startMs: number; endMs: number; handover: Handover | null };

type PaymentOp = {
  id?: string;
  idempotencyKey?: string;
  checkoutId?: string;
  paymentReference: string;
  fallback?: Omit<HoldInput, "holdMs" | "stage" | "ifDriverVersion" | "payableUntilMs">;
};

type Env = { RESERVATIONS_TEST_CLOCK?: string };

export class BookingReservations {
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {}

  private async load(): Promise<LedgerState> {
    const map = await this.state.storage.list<Reservation>({ prefix: RES_PREFIX });
    const invalidSources = (await this.state.storage.get<LedgerState["invalidSources"]>(SOURCES_KEY)) ?? [];
    const driverVersions = (await this.state.storage.get<LedgerState["driverVersions"]>(VERSIONS_KEY)) ?? {};
    const manualSyncVersion = await this.state.storage.get<number>(MANUAL_SYNC_VERSION_KEY);
    const discountStop = (await this.state.storage.get<DiscountStop>(STOP_KEY)) ?? null;
    const gap = await this.state.storage.get<number>(SAME_AIRPORT_GAP_KEY);
    return { reservations: [...map.values()], invalidSources, driverVersions, discountStop, ...(typeof gap === "number" ? { sameAirportGapMinutes: normalizeSameAirportGap(gap) } : {}), ...(typeof manualSyncVersion === "number" ? { manualSyncVersion } : {}) };
  }

  /** The owner's journeys, or null if they were never stored here (the KV copy is then the seed). */
  private async loadJourneys(): Promise<JourneysDoc | null> {
    const meta = await this.state.storage.get<{ version: number }>(JOURNEYS_META_KEY);
    if (!meta) return null;
    const map = await this.state.storage.list<SjManualJourney>({ prefix: JOURNEY_PREFIX });
    const order = (await this.state.storage.get<string[]>(`${JOURNEYS_META_KEY}:order`)) ?? [];
    const items = [...map.values()];
    const rank = new Map(order.map((id, i) => [id, i]));
    items.sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9));
    return { version: meta.version, items };
  }

  /** Writes the journeys that changed and their version; the version is written last. */
  private async saveJourneys(before: JourneysDoc | null, after: JourneysDoc): Promise<void> {
    const prev = new Map((before?.items ?? []).map((j) => [j.id, JSON.stringify(j)]));
    const puts: Record<string, unknown> = {};
    for (const j of after.items) if (prev.get(j.id) !== JSON.stringify(j)) puts[JOURNEY_PREFIX + j.id] = j;
    const keep = new Set(after.items.map((j) => j.id));
    const deletes = (before?.items ?? []).filter((j) => !keep.has(j.id)).map((j) => JOURNEY_PREFIX + j.id);
    const entries = Object.entries(puts);
    for (let i = 0; i < entries.length; i += 100) await this.state.storage.put(Object.fromEntries(entries.slice(i, i + 100)));
    for (let i = 0; i < deletes.length; i += 100) await this.state.storage.delete(deletes.slice(i, i + 100));
    await this.state.storage.put({ [`${JOURNEYS_META_KEY}:order`]: after.items.map((j) => j.id), [JOURNEYS_META_KEY]: { version: after.version } });
  }

  /** Writes only what changed; deletes pruned claims. One atomic batch per request. */
  private async save(before: LedgerState, after: LedgerState): Promise<void> {
    const prev = new Map(before.reservations.map((r) => [r.id, JSON.stringify(r)]));
    const puts: Record<string, unknown> = {};
    for (const r of after.reservations) {
      if (prev.get(r.id) !== JSON.stringify(r)) puts[RES_PREFIX + r.id] = r;
    }
    if (JSON.stringify(before.invalidSources) !== JSON.stringify(after.invalidSources)) puts[SOURCES_KEY] = after.invalidSources;
    if (JSON.stringify(before.driverVersions) !== JSON.stringify(after.driverVersions)) puts[VERSIONS_KEY] = after.driverVersions;
    if (after.manualSyncVersion !== undefined && after.manualSyncVersion !== before.manualSyncVersion) puts[MANUAL_SYNC_VERSION_KEY] = after.manualSyncVersion;
    const keep = new Set(after.reservations.map((r) => r.id));
    const deletes = before.reservations.filter((r) => !keep.has(r.id)).map((r) => RES_PREFIX + r.id);
    // Durable Object storage writes in one call are atomic; batches are kept within its limits.
    const entries = Object.entries(puts);
    for (let i = 0; i < entries.length; i += 100) await this.state.storage.put(Object.fromEntries(entries.slice(i, i + 100)));
    for (let i = 0; i < deletes.length; i += 100) await this.state.storage.delete(deletes.slice(i, i + 100));
  }

  private async scheduleAlarm(state: LedgerState, nowMs: number): Promise<void> {
    const { nextExpiryMs } = sweepLedger(state, nowMs);
    // Lapse holds promptly; otherwise tidy once a day.
    const at = nextExpiryMs ?? nowMs + 24 * 60 * 60_000;
    const current = await this.state.storage.getAlarm();
    if (current === null || current > at || current < nowMs) await this.state.storage.setAlarm(at);
  }

  private now(body: { nowMs?: unknown }): number {
    // Only the isolated test harness may set the clock; production always uses real time.
    if (this.env.RESERVATIONS_TEST_CLOCK === "1" && typeof body.nowMs === "number" && Number.isFinite(body.nowMs)) return body.nowMs;
    return Date.now();
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405 });
    let body: ReservationOp & { nowMs?: number };
    try {
      body = (await request.json()) as ReservationOp & { nowMs?: number };
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400 });
    }
    return this.state.blockConcurrencyWhile(async () => {
      const nowMs = this.now(body);
      const newId = () => crypto.randomUUID().replace(/-/g, "").slice(0, 20);
      const before = await this.load();
      let after = before;
      let result: unknown;
      switch (body.op) {
        case "hold": {
          const d = decideHold(before, body, nowMs, newId);
          after = d.state;
          result = d.result;
          break;
        }
        case "attach": {
          const d = decideAttachCheckout(before, body, body.checkoutId, body.payableUntilMs ?? null, nowMs);
          after = d.state;
          result = d.result;
          break;
        }
        case "check":
          result = checkReservation(before, body, nowMs);
          break;
        case "processing": {
          const d = decideProcessing(before, body, nowMs, newId);
          after = d.state;
          result = d.result;
          break;
        }
        case "confirm": {
          const d = decideConfirm(before, body, nowMs, newId);
          after = d.state;
          result = d.result;
          break;
        }
        case "reassign": {
          const d = decideReassign(before, body, { driver: body.driver, vehicle: body.vehicle, force: body.force === true }, nowMs);
          after = d.state;
          result = d.result;
          break;
        }
        case "release": {
          const d = decideRelease(before, body, body.reason ?? "", nowMs, { onlyIfHeld: body.onlyIfHeld === true, onlyIfUnpaid: body.onlyIfUnpaid === true });
          after = d.state;
          result = d.result;
          break;
        }
        case "source_changed": {
          const d = decideSourceChanged(before, body.sourceRef, body.change, nowMs);
          after = d.state;
          result = d.result;
          break;
        }
        case "source_restored":
          after = decideSourceRestored(before, body.sourceRef);
          result = { ok: true };
          break;
        case "list":
          result = {
            reservations: listReservations(before, body.fromMs, body.toMs, nowMs, body.driver),
            invalidSources: before.invalidSources,
            driverVersions: before.driverVersions,
            discountStop: before.discountStop ?? null,
          };
          break;
        case "discount_stop": {
          // Stored at once under its own key. No claim changes, so the general save below has nothing to write.
          const d = decideDiscountStop(before, body.stopped === true, nowMs, body.note);
          if (d.result.changed) {
            if (d.state.discountStop) await this.state.storage.put({ [STOP_KEY]: d.state.discountStop });
            else await this.state.storage.delete([STOP_KEY]);
          }
          result = d.result;
          break;
        }
        case "discount_stop_get":
          result = { ok: true, stopped: !!before.discountStop, atMs: before.discountStop?.atMs ?? null, changed: false } satisfies DiscountStopResult;
          break;
        case "same_airport_gap": {
          const d = decideSameAirportGap(before, body.minutes);
          await this.state.storage.put({ [SAME_AIRPORT_GAP_KEY]: d.result.minutes });
          result = d.result;
          break;
        }
        case "same_airport_gap_get":
          result = { ok: true, minutes: normalizeSameAirportGap(before.sameAirportGapMinutes) };
          break;
        case "record_handover": {
          const d = decideRecordHandover(before, body, nowMs);
          after = d.state;
          result = d.result;
          break;
        }
        case "sweep": {
          const d = sweepLedger(before, nowMs);
          after = d.state;
          result = { lapsed: d.lapsed, pruned: d.pruned, nextExpiryMs: d.nextExpiryMs, staleProcessing: d.staleProcessing };
          break;
        }
        case "journeys_get":
        case "journeys_change": {
          let doc = await this.loadJourneys();
          let seeded = false;
          if (!doc) {
            // First use: start from the KV copy the Worker passes. Without one, ask for it.
            const seed = body.seed;
            if (!seed || !Array.isArray(seed.items)) return Response.json({ ok: false, code: "needs_seed" });
            doc = { version: Number(seed.version) || 0, items: seed.items };
            seeded = true;
          }
          if (body.op === "journeys_get") {
            if (seeded) await this.saveJourneys(null, doc);
            result = { ok: true, version: doc.version, items: doc.items };
            break;
          }
          const r: JourneysChangeResult = applyJourneysChange(doc, body.change, body.ifVersion, SJ_MAX_MANUAL_JOURNEYS);
          if (r.ok) await this.saveJourneys(seeded ? null : doc, { version: r.version, items: r.items });
          else if (seeded) await this.saveJourneys(null, doc);
          result = r;
          break;
        }
        case "manual_sync": {
          const d = decideManualSync(before, body, nowMs, newId);
          after = d.state;
          result = d.result;
          break;
        }
        default:
          return Response.json({ error: "Unknown operation" }, { status: 400 });
      }
      if (after !== before) {
        await this.save(before, after);
        await this.scheduleAlarm(after, nowMs);
      }
      return Response.json(result);
    });
  }

  async alarm(): Promise<void> {
    await this.state.blockConcurrencyWhile(async () => {
      const nowMs = Date.now();
      const before = await this.load();
      const { state: after } = sweepLedger(before, nowMs);
      await this.save(before, after);
      await this.scheduleAlarm(after, nowMs);
    });
  }
}

/* ---------------------------------------------------------------- client used by the Worker */

export type ReservationsNamespace = DurableObjectNamespace;

/** Calls the fleet ledger. Throws if it cannot be reached (callers decide what fails safe). */
export function reservationLedger(namespace: ReservationsNamespace) {
  const stub = namespace.get(namespace.idFromName(FLEET_LEDGER));
  const call = async <T>(body: Record<string, unknown>): Promise<T> => {
    const response = await stub.fetch("https://booking-reservations/op", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Reservations unavailable (${response.status})`);
    return (await response.json()) as T;
  };
  type Ref = { id?: string; idempotencyKey?: string; checkoutId?: string };
  return {
    hold: (input: HoldInput) => call<ReturnType<typeof decideHold>["result"]>({ op: "hold", ...input }),
    attach: (ref: Ref, checkoutId: string, payableUntilMs: number | null) => call({ op: "attach", ...ref, checkoutId, payableUntilMs }),
    check: (ref: Ref) => call<ReturnType<typeof checkReservation>>({ op: "check", ...ref }),
    processing: (input: PaymentOp) => call<ReturnType<typeof decideProcessing>["result"]>({ op: "processing", ...input }),
    confirm: (input: PaymentOp) => call<ReturnType<typeof decideConfirm>["result"]>({ op: "confirm", ...input }),
    release: (ref: Ref, reason: string, opts: { onlyIfHeld?: boolean; onlyIfUnpaid?: boolean } = {}) => call({ op: "release", ...ref, reason, ...(opts.onlyIfHeld ? { onlyIfHeld: true } : {}), ...(opts.onlyIfUnpaid ? { onlyIfUnpaid: true } : {}) }),
    reassign: (ref: Ref, to: { driver?: string; vehicle?: string; force?: boolean }) => call<ReturnType<typeof decideReassign>["result"]>({ op: "reassign", ...ref, ...to }),
    sourceChanged: (sourceRef: string, change: SourceChange) =>
      call<ReturnType<typeof decideSourceChanged>["result"]>({ op: "source_changed", sourceRef, change }),
    sourceRestored: (sourceRef: string) => call({ op: "source_restored", sourceRef }),
    journeysGet: (seed?: JourneysDoc | null) => call<{ ok: true; version: number; items: SjManualJourney[] } | { ok: false; code: "needs_seed" }>({ op: "journeys_get", ...(seed ? { seed } : {}) }),
    journeysChange: (change: JourneysChange, ifVersion?: number | null, seed?: JourneysDoc | null) =>
      call<JourneysChangeResult | { ok: false; code: "needs_seed" }>({ op: "journeys_change", change, ...(ifVersion !== undefined && ifVersion !== null ? { ifVersion } : {}), ...(seed ? { seed } : {}) }),
    manualSync: (input: ManualSyncInput) => call<ReturnType<typeof decideManualSync>["result"]>({ op: "manual_sync", ...input }),
    /** The emergency stop for discounted checkouts: set (true) or lift (false). Strongly consistent. */
    discountStop: (stopped: boolean, note?: string) => call<DiscountStopResult>({ op: "discount_stop", stopped, ...(note ? { note } : {}) }),
    discountStopState: () => call<DiscountStopResult>({ op: "discount_stop_get" }),
    /** The owner's same-airport gap for claims made from now on (minutes), and reading it back. */
    setSameAirportGap: (minutes: number) => call<{ ok: true; minutes: number; changed: boolean }>({ op: "same_airport_gap", minutes }),
    sameAirportGap: () => call<{ ok: true; minutes: number }>({ op: "same_airport_gap_get" }),
    recordHandover: (input: { id: string; startMs: number; endMs: number; handover: Handover | null }) => call<{ ok: boolean }>({ op: "record_handover", ...input }),
    list: (fromMs: number, toMs: number, driver?: string) =>
      call<{ reservations: ReturnType<typeof listReservations>; invalidSources: LedgerState["invalidSources"]; driverVersions: LedgerState["driverVersions"]; discountStop?: DiscountStop | null }>({
        op: "list",
        fromMs,
        toMs,
        ...(driver ? { driver } : {}),
      }),
  };
}
