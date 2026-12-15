/**
 * One strongly consistent home for the glasses: settings, pairing codes, paired devices and the
 * prepared journey summary. Every request passes through here, so switching glasses off or removing
 * a pair takes effect on the very next request.
 *
 * The summary is held in memory only. No passenger details are written to this object's storage.
 */
import { DurableObject } from "cloudflare:workers";
import { WRITE_ACTIONS_RELEASED, buildSnapshot } from "../src/core/snapshot";
import type { ActionResult, DenyReason, Snapshot } from "../src/core/contract";
import { approvePairing, authenticate, completePairing, memoryStore, normalizeCode, revokeDevice, startPairing, type SessionStore, type Wearer } from "../src/core/sessions";
import { DEFAULT_GLASSES_SETTINGS, DEMO_GLASSES_SETTINGS, normalizeGlassesSettings, type GlassesSettings } from "../src/core/settings";
import { DEFAULT_SJ_PRICING_SETTINGS } from "../../../shared/smart-journey-pricing";
import type { JourneysRead, MoneyRead } from "./adapt";
import type { Audit, Counters, OwnerState } from "./state";
import { STAGING, type Env } from "./types";

const MIN = 60_000;
/** However often the glasses ask, the booking store is read no more than this. */
export const JOURNEYS_MAX_AGE_MS = 2 * MIN;
export const MONEY_MAX_AGE_MS = 30 * MIN;
/** After a failed read, wait before trying the booking store again. */
const RETRY_AFTER_MS = 20_000;
const LAST_SEEN_WRITE_MS = 10 * MIN;
const ROOM_LIFETIME_MS = 24 * 60 * MIN;
const WINDOW_MS = 10 * MIN;
const LIMITS = { pairStart: 20, approveWrong: 8 } as const;

type Cached<T> = { value: T | null; at: number; failedAt: number; loading: Promise<void> | null };
const empty = <T>(): Cached<T> => ({ value: null, at: 0, failedAt: 0, loading: null });

export class GlassesHub extends DurableObject<Env> {
  private sessions: SessionStore = memoryStore();
  private settings: GlassesSettings = DEFAULT_GLASSES_SETTINGS;
  private ownerHash: string | null = null;
  private audit: Audit[] = [];
  private attempts: Record<keyof typeof LIMITS, number[]> = { pairStart: [], approveWrong: [] };
  private savedSeen = new Map<string, number>();
  private journeys = empty<JourneysRead>();
  private money = empty<MoneyRead>();
  private counters: Counters = { refreshes: 0, journeyReads: 0, moneyReads: 0, storeReads: 0, since: Date.now() };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get(["settings", "pairings", "devices", "owner", "audit"]);
      this.settings = normalizeGlassesSettings(saved.get("settings"));
      this.sessions = {
        pairings: new Map((saved.get("pairings") as [string, never][] | undefined) ?? []),
        devices: new Map((saved.get("devices") as [string, never][] | undefined) ?? []),
      };
      this.ownerHash = (saved.get("owner") as string | undefined) ?? null;
      this.audit = (saved.get("audit") as Audit[] | undefined) ?? [];
    });
  }

  private async save(what?: string) {
    if (what) this.audit = [{ at: Date.now(), what }, ...this.audit].slice(0, 50);
    await this.ctx.storage.put({ settings: this.settings, pairings: [...this.sessions.pairings], devices: [...this.sessions.devices], audit: this.audit });
  }

  private tooMany(kind: keyof typeof LIMITS, count = true): boolean {
    const now = Date.now();
    this.attempts[kind] = this.attempts[kind].filter((t) => now - t < WINDOW_MS);
    if (this.attempts[kind].length >= LIMITS[kind]) return true;
    if (count) this.attempts[kind].push(now);
    return false;
  }

  /* ---------- staging test rooms ---------- */
  /** A private room with invented bookings. Deleted after a day. Does nothing outside staging. */
  async openTestRoom(ownerHash: string): Promise<boolean> {
    if (!STAGING || this.ownerHash) return false;
    this.ownerHash = ownerHash;
    await this.ctx.storage.put("owner", ownerHash);
    await this.ctx.storage.setAlarm(Date.now() + ROOM_LIFETIME_MS);
    const drivers = await this.drivers();
    this.settings = { ...DEMO_GLASSES_SETTINGS, eligibleDriverKeys: drivers.map((d) => d.key) };
    await this.save("Test room opened");
    return true;
  }
  /** Staging lobby only: caps how many test rooms can be opened in a day. */
  async claimTestRoom(limit: number): Promise<boolean> {
    if (!STAGING) return false;
    const day = new Date().toISOString().slice(0, 10);
    const used = (await this.ctx.storage.get<{ day: string; n: number }>("rooms")) ?? { day, n: 0 };
    const n = used.day === day ? used.n : 0;
    if (n >= limit) return false;
    await this.ctx.storage.put("rooms", { day, n: n + 1 });
    return true;
  }
  async alarm() {
    if (!STAGING) return;
    await this.ctx.storage.deleteAll();
    this.sessions = memoryStore();
    this.settings = DEFAULT_GLASSES_SETTINGS;
    this.ownerHash = null;
  }
  async isTestOwner(hash: string): Promise<boolean> {
    return STAGING && this.ownerHash !== null && hash === this.ownerHash;
  }

  /* ---------- owner ---------- */
  private async drivers(): Promise<{ key: string; name: string }[]> {
    return (await this.env.READER.drivers()).map((d) => ({ key: d.key, name: d.name }));
  }
  async ownerState(): Promise<OwnerState> {
    return {
      settings: this.settings,
      devices: [...this.sessions.devices.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((d) => ({ id: d.id, label: d.label, wearer: d.wearer.name, role: d.wearer.role, pairedAt: d.createdAt, lastSeenAt: d.lastSeenAt, revoked: d.revokedAt !== null })),
      drivers: await this.drivers().catch(() => []),
      counters: this.counters,
      audit: this.audit.slice(0, 10),
    };
  }
  async changeSettings(patch: unknown): Promise<void> {
    const known = (patch && typeof patch === "object" ? patch : {}) as Partial<GlassesSettings>;
    this.settings = normalizeGlassesSettings({ ...this.settings, ...known, alerts: { ...this.settings.alerts, ...known.alerts } });
    await this.save("Settings changed");
  }
  async approve(code: string, wearerKey: string): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.tooMany("approveWrong", false)) return { ok: false, error: "Too many wrong codes. Wait 10 minutes." };
    let wearer: Wearer | null = wearerKey === "owner" ? { role: "owner", driverKey: "owner", name: "Owner" } : null;
    if (!wearer) {
      const driver = (await this.drivers()).find((d) => d.key === wearerKey);
      if (!driver) return { ok: false, error: "Choose who the glasses are for." };
      wearer = { role: "driver", driverKey: driver.key, name: driver.name };
    }
    const known = this.sessions.pairings.has(normalizeCode(code));
    const result = approvePairing(this.sessions, this.settings, { code, wearer }, Date.now());
    if (!known) this.tooMany("approveWrong");
    if (result.ok) await this.save(`Pairing approved for ${wearer.name}`);
    return result;
  }
  async revoke(deviceId: string): Promise<boolean> {
    const device = this.sessions.devices.get(deviceId);
    if (!device || !revokeDevice(this.sessions, deviceId, Date.now())) return false;
    await this.save(`${device.wearer.name}'s glasses removed`);
    return true;
  }

  /* ---------- glasses ---------- */
  async pairStart(): Promise<{ code: string; deviceSecret: string; expiresAt: number } | null> {
    if (this.tooMany("pairStart")) return null;
    const started = await startPairing(this.sessions, Date.now());
    await this.save();
    return started;
  }
  async pairCheck(code: string, deviceSecret: string) {
    const result = await completePairing(this.sessions, { code, deviceSecret }, Date.now());
    if (result.state === "paired") await this.save("Glasses signed in");
    return result;
  }
  private async signedIn(token: string | null): Promise<{ ok: true; wearer: Wearer } | { ok: false; reason: DenyReason }> {
    const auth = await authenticate(this.sessions, this.settings, token, Date.now());
    if (!auth.ok) return auth;
    // Remember "last used" without a storage write on every refresh.
    const seen = this.savedSeen.get(auth.device.id) ?? 0;
    if (auth.device.lastSeenAt - seen > LAST_SEEN_WRITE_MS) {
      this.savedSeen.set(auth.device.id, auth.device.lastSeenAt);
      await this.save();
    }
    return { ok: true, wearer: auth.device.wearer };
  }

  /** Many glasses asking at once share one read. */
  private async fresh<T extends { reads: number }>(slot: Cached<T>, maxAge: number, read: () => Promise<T>, counter: "journeyReads" | "moneyReads") {
    const now = Date.now();
    if (now - slot.at < maxAge || now - slot.failedAt < RETRY_AFTER_MS) return;
    slot.loading ??= (async () => {
      const startedAt = Date.now();
      this.counters[counter]++;
      try {
        const value = await read();
        this.counters.storeReads += value.reads;
        slot.value = value;
        slot.at = startedAt;
      } catch (error) {
        slot.failedAt = Date.now();
        console.error("glasses: reading bookings failed", error instanceof Error ? error.message : "unknown");
      } finally {
        slot.loading = null;
      }
    })();
    await slot.loading;
  }

  async snapshot(token: string | null): Promise<{ ok: true; snapshot: Snapshot } | { ok: false; reason: DenyReason } | { ok: false; unavailable: true }> {
    const auth = await this.signedIn(token);
    if (!auth.ok) return auth;
    this.counters.refreshes++;
    const wantsMoney = auth.wearer.role === "owner" && this.settings.showFinancials;
    await Promise.all([
      this.fresh(this.journeys, JOURNEYS_MAX_AGE_MS, async () => (await this.env.READER.journeys()) as JourneysRead, "journeyReads"),
      wantsMoney ? this.fresh(this.money, MONEY_MAX_AGE_MS, async () => (await this.env.READER.money()) as MoneyRead, "moneyReads") : null,
    ]);
    const read = this.journeys.value;
    if (!read) return { ok: false, unavailable: true };
    // A setting may have changed while the bookings were loading.
    const still = await authenticate(this.sessions, this.settings, token, Date.now());
    if (!still.ok) return still;
    return {
      ok: true,
      snapshot: buildSnapshot(
        {
          journeys: read.journeys,
          bookings: this.money.value?.bookings ?? null,
          bookingJobs: this.money.value?.bookingJobs,
          // Other alerts are sent to the iPhone and not stored anywhere yet (Stage 5).
          alerts: [],
          smartJourney: { ownerEnabled: false, offReason: "Not connected until Stage 5", pricing: DEFAULT_SJ_PRICING_SETTINGS, matches: null },
          wifi: read.wifi,
        },
        { wearer: auth.wearer, settings: this.settings, now: new Date(), readAt: new Date(this.journeys.at), writesReleased: WRITE_ACTIONS_RELEASED },
      ),
    };
  }

  /** There is no code path from here to a booking. Stage 6 needs separate approval. */
  async step(token: string | null): Promise<ActionResult | { ok: false; denied: DenyReason }> {
    const auth = await this.signedIn(token);
    if (!auth.ok) return { ok: false, denied: auth.reason };
    return { ok: false, reason: "writes_off", message: "Read only. Use your phone for this." };
  }
}
