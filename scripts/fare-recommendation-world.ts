/**
 * The made-up world behind the Smart Quote Stage 2 checks: the real Worker (index.ts), the real website calculator
 * and the real durable class, with invented settings, routes, events and customers. No network, no live data.
 * Used by check-fare-recommendation.ts and the browser review (fare-recommendation-review-server.ts).
 */
import type { BespokeQuoteRecord } from "../shared/bespoke-quote";
import { bookingJobKey, type BookingJobRecord } from "../shared/booking-job";
import { fareDecisionKey, type FareDecisionRecord } from "../shared/fare-recommendation";
import { defaultOwnerPricingSettings, type OwnerPricingSettings } from "../shared/owner-pricing-config";
import { BespokeQuoteCoordinator } from "../workers/addresses/src/bespoke-quote-coordinator";
import worker from "../workers/addresses/src/index";

export const OWNER = "test-owner-key";
/** What a check can change. */
export const world = {
  clock: Date.parse("2026-12-16T12:00:00Z"),
  routesDown: false,
  homeRoutesDown: false,
  /** Multiplies every road distance, so a remembered route can be told from a new one. */
  roadFactor: 1,
  /** Runs once, just before the next road route is answered. */
  onNextRoute: null as (() => void) | null,
};
export const RealDate = Date;
export class ClockDate extends RealDate {
  constructor(...a: unknown[]) {
    if (a.length === 0) super(world.clock);
    else super(...(a as [string]));
  }
  static now() {
    return world.clock;
  }
}
globalThis.Date = ClockDate as DateConstructor;

// ---------------------------------------------------------------- made-up world
export const POINTS: Array<[RegExp, number, number]> = [
  [/city hall/i, 54.5966, -5.9301], [/armagh/i, 54.3503, -6.6528], [/croke park/i, 53.3607, -6.2512],
  [/slieve donard/i, 54.2136, -5.8886], [/portrush/i, 55.2003, -6.6335], [/ardglass/i, 54.2606, -5.6062],
  [/bangor/i, 54.6653, -5.6689], [/lisburn/i, 54.5162, -6.058], [/hotel/i, 54.6, -5.92],
  [/dublin airport/i, 53.4264, -6.2499], [/belfast international/i, 54.6575, -6.2158], [/belfast city airport/i, 54.6181, -5.8725],
];
export const calls = { route: 0, places: 0 };
export const externalWrites: string[] = [];
export const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input as RequestInfo, init);
  const url = new URL(request.url);
  if (url.hostname.endsWith("googleapis.com")) {
    calls.places += 1;
    const body = request.method === "POST" ? ((await request.json()) as { textQuery?: string; input?: string }) : {};
    const q = body.textQuery ?? body.input ?? url.searchParams.get("address") ?? "";
    const hit = POINTS.find(([re]) => re.test(q));
    if (!hit) return Response.json({ places: [], results: [], status: "ZERO_RESULTS" });
    return Response.json({ places: [{ id: "x", formattedAddress: q, location: { latitude: hit[1], longitude: hit[2] } }], results: [{ geometry: { location: { lat: hit[1], lng: hit[2] } } }], status: "OK" });
  }
  if (url.pathname.includes("/route/v1/driving/")) {
    calls.route += 1;
    world.onNextRoute?.();
    world.onNextRoute = null;
    if (world.routesDown) return new Response("down", { status: 503 });
    const [a, b] = decodeURIComponent(url.pathname).split("/driving/")[1]!.split(";").map((p) => p.split(",").map(Number));
    if (world.homeRoutesDown && [a, b].some((p) => Math.abs(p![1]! - 54.66598) < 1e-4)) return Response.json({ code: "NoRoute", routes: [] });
    const km = Math.hypot((a![1]! - b![1]!) * 111, (a![0]! - b![0]!) * 111 * Math.cos((54.5 * Math.PI) / 180)) * 1.25 * world.roadFactor;
    return Response.json({ code: "Ok", routes: [{ distance: km * 1000, duration: km * 50 }] });
  }
  externalWrites.push(`${request.method} ${url.origin}${url.pathname}`);
  return new Response("blocked", { status: 500 });
}) as typeof fetch;

const metadata = new Map<string, unknown>();
export const data = new Map<string, string>();
export const writes: string[] = [];
export const kv = {
  async get(key: string | string[], type?: unknown): Promise<unknown> {
    if (Array.isArray(key)) return new Map(await Promise.all(key.map(async (k) => [k, await kv.get(k, type)] as const)));
    const v = data.get(key) ?? null;
    const json = type === "json" || (type && typeof type === "object" && (type as { type?: string }).type === "json");
    return v !== null && json ? JSON.parse(v) : v;
  },
  async getWithMetadata(key: string, type?: unknown) {
    return { value: await kv.get(key, type), metadata: null };
  },
  async put(key: string, value: string, options?: { metadata?: unknown }) {
    if (options?.metadata) metadata.set(key, options.metadata);
    writes.push(key);
    data.set(key, value);
  },
  async delete(key: string) {
    writes.push(`delete ${key}`);
    data.delete(key);
  },
  async list(o: { prefix?: string } = {}) {
    return { keys: [...data.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name, metadata: metadata.get(name) })), list_complete: true, cursor: "" };
  },
};
export const bespoke = new Map<string, BespokeQuoteRecord>();
export const doActions: string[] = [];
/** The real durable class on an in-memory store that is slow enough to expose a lost update. */
export const decisions = new Map<string, { object: BespokeQuoteCoordinator; storage: Map<string, unknown>; alarm: number | null }>();
export function decisionObject(name: string) {
  let entry = decisions.get(name);
  if (!entry) {
    const storage = new Map<string, unknown>();
    const slow = () => new Promise((done) => setTimeout(done, 1));
    let chain: Promise<unknown> = Promise.resolve();
    const made = { storage, alarm: null as number | null, object: null as unknown as BespokeQuoteCoordinator };
    made.object = new BespokeQuoteCoordinator({
      storage: {
        async get(k: string) { await slow(); return structuredClone(storage.get(k)); },
        async put(k: string, v: unknown) { await slow(); storage.set(k, structuredClone(v)); },
        async setAlarm(at: number) { made.alarm = at; },
        async deleteAll() { storage.clear(); },
      },
      blockConcurrencyWhile<T>(fn: () => Promise<T>) {
        const next = chain.then(fn);
        chain = next.catch(() => undefined);
        return next;
      },
    } as unknown as DurableObjectState);
    decisions.set(name, (entry = made));
  }
  return entry;
}
export const storedDecision = (source: "website_request" | "bespoke", ref: string) => decisions.get(fareDecisionKey(source, ref))?.storage.get("fare-decision") as FareDecisionRecord | undefined;
export const ns = {
  idFromName: (name: string) => name,
  get: (name: string) => ({
    async fetch(url: string, init?: RequestInit) {
      doActions.push(new URL(url).pathname.slice(1));
      if (name.startsWith("fare-decision:")) return decisionObject(name).object.fetch(new Request(url, init));
      return Response.json({ record: bespoke.get(name.replace(/^quote:/, "")) ?? null, notifications: [] });
    },
  }),
};
export const env: Record<string, unknown> = {
  OWNER_ACCESS_KEY: OWNER, DRIVER_ACCESS_KEY: "test-driver-key", GOOGLE_PLACES_API_KEY: "test", QUOTE_RECEIPT_SECRET: "test",
  TRACKING_STORE: kv, BESPOKE_QUOTE_COORDINATOR: ns, EVENTS_HUB_PUBLIC: "1", OWNER_FARE_RECOMMENDATIONS: "1", QUOTE_MONITORING_ENABLED: "1",
};
/** Work the Worker finishes after answering. Each call waits for it, so none of it lands in the next test. */
const background: Promise<unknown>[] = [];
export const ctx = { waitUntil: (p: Promise<unknown>) => void background.push(p), passThroughOnException() {} };
// Quote monitoring (once its fix is in) pauses 1.5 seconds before it starts. Not worth waiting for here.
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((f: () => void, ms?: number, ...a: unknown[]) => realTimeout(f, ms === 1_500 ? 1 : ms, ...a)) as typeof setTimeout;

export function settings(patch: (s: OwnerPricingSettings) => void = () => {}): OwnerPricingSettings {
  const s = defaultOwnerPricingSettings();
  s.version = 10;
  s.updatedAt = "2026-12-01T09:00:00.000Z";
  s.bfsMinimumSaloonFareGbp = 38;
  s.estate.upliftGbp = 10;
  s.minibus = { ...s.minibus, publicEnabled: true, requestQuote: true, multiplier: 1.25 };
  s.executive = { ...s.executive, multiplier: 1.3, minimumFareGbp: 75, requestQuote: true };
  s.returnDiscount = { rate: 0.05 };
  // Not the built-in fees, so a forgotten setting shows up.
  s.terminalAccess = { bfsGbp: 7, bhdGbp: 6 };
  s.meetGreet = { bfsGbp: 18, bhdGbp: 17, dubGbp: 19 };
  s.dublinAirportFareAdjustment = { rate: -0.075 };
  s.evening = { enabled: true, surchargeRate: 0.14, startMinutes: 1080, endMinutes: 1320 };
  s.night = { ...s.night, enabled: true, surchargeRate: 0.14, startMinutes: 1320, endMinutes: 1080 };
  s.weekend = { ...s.weekend, enabled: true, surchargeRate: 0.14, days: [0, 6] };
  s.christmas = { enabled: true, surchargeRate: 1, startMonthDay: "12-24", endMonthDay: "12-27" };
  s.specialDateFares = [{ name: "New Year", enabled: true, start: "2026-12-31T00:00", end: "2027-01-01T23:59", annual: true, direction: "all", venue: "", rate: 1 }];
  // Invented drive-to-pickup figures.
  s.profitability = { ...s.profitability, positioningChargeEnabled: true, positioningFreeMiles: 5, positioningRatePerMileGbp: 0.4, positioningA2aEnabled: true, positioningA2aFreeMiles: 20, positioningA2aRatePerMileGbp: 0.3 };
  patch(s);
  return s;
}
/** Saved with no pause, so the calculator's 10-second copy is still the old one. */
export const saveSettingsNow = (s: OwnerPricingSettings) => void data.set("owner:pricing-settings", JSON.stringify(s));
export function saveSettings(s: OwnerPricingSettings) {
  saveSettingsNow(s);
  world.clock += 11 * 60_000; // past the calculator's own settings and route caches
}

export type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export async function call(path: string, body?: unknown, headers: Record<string, string> = { "X-Owner-Key": OWNER }): Promise<{ status: number; body: Json; text: string }> {
  const r = await worker.fetch(
    new Request(`https://worker.test${path}`, { method: body === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json", Origin: "https://www.myairporttaxini.co.uk", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    env as never, ctx as never,
  );
  await Promise.all(background.splice(0));
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : {}, text };
}
export const recommend = (source: string, reference: string, overrides?: unknown) => call("/owner/fare-recommendation", { source, reference, ...(overrides ? { overrides } : {}) });

export const CH = "Belfast City Hall, Donegall Square, Belfast";
export const DUB = "Dublin Airport (DUB), Dublin, Ireland";
export const BFS = "Belfast International Airport (BFS)";
export const BHD = "George Best Belfast City Airport (BHD)";

export function request(ref: string, category: "event" | "business_class", journey: Partial<BespokeQuoteRecord["journey"]>, extra: Partial<BespokeQuoteRecord> = {}): string {
  bespoke.set(ref, {
    schemaVersion: 1, reference: ref, category, status: "NEW", version: 1, createdAt: "2026-12-16T09:00:00Z", updatedAt: "2026-12-16T09:00:00Z",
    customer: { name: "Sample Customer", email: "sample@example.com", phone: "07700 900111" },
    journey: { pickupAddress: CH, destinationAddress: "Croke Park, Jones' Road, Dublin 3", date: "2027-08-21", time: "14:00", returnJourney: false, passengers: 4, additionalStops: [], groupVehicleRequested: false, ...journey },
    ...(category === "event" ? { event: { title: "Sample Concert", date: "2027-08-21", venue: "Croke Park" } } : { serviceType: "corporate" as const }),
    consent: { termsAcceptedAt: "2026-12-16T09:00:00Z", termsVersion: "t", privacyAcknowledged: true },
    owner: { availability: "unknown" }, quoteHistory: [], payments: [], history: [], dedupeFingerprint: "x", ...extra,
  } as BespokeQuoteRecord);
  return ref;
}
export function job(id: string, patch: Partial<BookingJobRecord>): string {
  data.set(bookingJobKey(id), JSON.stringify({
    id, createdAt: "2026-12-16T09:00:00Z", status: "awaiting_payment", kind: "booking-request", customerName: "Sample", customerEmail: "s@example.com", customerMobile: "07700900111",
    tripLabel: "Transfer", pickupLabel: CH, dropoffLabel: DUB, returnJourney: false, tripDate: "2027-01-14", tripTime: "10:00", passengers: 2, suitcases: 2, vehicle: "Saloon", isAirportTrip: true, ...patch,
  }));
  return id;
}
