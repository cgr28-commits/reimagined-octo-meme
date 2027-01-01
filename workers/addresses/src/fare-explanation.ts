/**
 * Owner switches for the fare explanation (#1390), and the figures kept with a quotation for it.
 *
 *   GET  /owner/whatsapp-centre/fare-explanation   settings, whether the owner mobile is set, recent changes
 *   POST /owner/whatsapp-centre/fare-explanation   save { settings: { whatsapp, email, phone, website, whenAbove, dublin, irish } }
 *
 * Owner key only (checked in index.ts). Saving never sends anything. Settings that cannot be read
 * count as off, so a storage problem can only mean today's messages.
 */
import {
  FARE_EXPLANATION_OFF,
  FARE_EXPLANATION_SETTINGS_KEY,
  parseFareExplanationSettings,
  type FareExplanationInForce,
  type FareExplanationSettings,
} from "../shared/fare-explanation-settings";
import type { CityEnd } from "../shared/belfast-dublin-ends";
import type { QuickQuoteFareParts } from "../shared/quick-quote";
import { readEurGbpRate } from "./ecb-rate";
import type { MainQuoteResult } from "./main-quote-pricing";

export const FARE_EXPLANATION_AUDIT_KEY = "fare-explanation:audit";
const AUDIT_LIMIT = 50;

export async function readFareExplanationSettings(store: KVNamespace | undefined): Promise<FareExplanationInForce> {
  if (!store) return { ...FARE_EXPLANATION_OFF };
  try {
    const settings = parseFareExplanationSettings(await store.get(FARE_EXPLANATION_SETTINGS_KEY, "json"));
    // The exchange rate is only read while the Irish figure is on; it is never fetched here.
    return settings.irish === "off" ? settings : { ...settings, eurGbp: await readEurGbpRate(store) };
  } catch {
    return { ...FARE_EXPLANATION_OFF };
  }
}

const figure = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * The calculator's own figures for a quotation, from its reply. A figure it did not give is left
 * out (never zero), so an amount or estimate that rests on it is simply not shown.
 */
export function quickQuoteFareParts(
  quote: Pick<Extract<MainQuoteResult, { ok: true }>, "payload">,
  facts: {
    outboundAccessGbp: number;
    returnAccessGbp: number;
    returnDiscountRate: number;
    wholePoundTotal: boolean;
    travelInFare: boolean;
    /** The city the server resolved each end to when it priced the journey, or null. */
    pickupCity?: CityEnd | null;
    dropoffCity?: CityEnd | null;
  },
): QuickQuoteFareParts {
  const payload = quote.payload;
  const diagnostics = (payload.diagnostics ?? {}) as Record<string, unknown>;
  const optional: Partial<QuickQuoteFareParts> = {
    outboundOneWayBeforeAccessGbp: figure(payload.outboundOneWayBeforeAccessGbp),
    returnOneWayBeforeAccessGbp: figure(payload.returnOneWayBeforeAccessGbp),
    outboundFixedGbp: figure(payload.outboundFixedGbp),
    returnFixedGbp: figure(payload.returnFixedGbp),
    outboundAccessGbp: figure(facts.outboundAccessGbp),
    returnAccessGbp: figure(facts.returnAccessGbp),
    returnDiscountRate: figure(facts.returnDiscountRate),
    routeDistanceKm: figure(diagnostics.distanceKm),
    routeDurationMinutes: figure(diagnostics.routeDurationMinutes),
  };
  for (const key of Object.keys(optional) as (keyof QuickQuoteFareParts)[]) if (optional[key] === undefined) delete optional[key];
  return {
    ...optional,
    wholePoundTotal: facts.wholePoundTotal,
    travelToPickupInFare: facts.travelInFare,
    ...(facts.pickupCity ? { pickupCity: facts.pickupCity } : {}),
    ...(facts.dropoffCity ? { dropoffCity: facts.dropoffCity } : {}),
  };
}

export type FareExplanationAuditEntry = { at: string; change: string };

const MODE_NAMES = { off: "Off", owner: "Owner only", on: "On" } as const;
const CHANNEL_NAMES = { whatsapp: "WhatsApp", email: "Quote saved email", phone: "Phone (Olivia)", website: "Website quote screen" } as const;

function describeChange(before: FareExplanationSettings, after: FareExplanationSettings): string {
  const changes = (["whatsapp", "email", "phone", "website"] as const)
    .filter((channel) => before[channel] !== after[channel])
    .map((channel) => `${CHANNEL_NAMES[channel]}: ${MODE_NAMES[before[channel]]} → ${MODE_NAMES[after[channel]]}`);
  if (before.whenAbove !== after.whenAbove) changes.push(`Meter figure when our fare is higher: ${after.whenAbove === "omit" ? "left out" : "shown"}`);
  if (before.dublin !== after.dublin) changes.push(`Belfast and Dublin illustration: ${{ off: "off", omit: "left out when our fare is higher", show: "always shown" }[after.dublin]}`);
  if (before.irish !== after.irish) changes.push(`Irish meter illustration: ${{ off: "off", omit: "shown if our fare is lower", show: "always shown" }[after.irish]}`);
  return changes.join("; ") || "No change";
}

async function readAudit(store: KVNamespace): Promise<FareExplanationAuditEntry[]> {
  const raw = (await store.get(FARE_EXPLANATION_AUDIT_KEY, "json").catch(() => null)) as unknown;
  return Array.isArray(raw)
    ? (raw as FareExplanationAuditEntry[]).filter((e) => e && typeof e.at === "string" && typeof e.change === "string")
    : [];
}

export async function saveFareExplanationSettings(
  store: KVNamespace,
  next: Record<string, unknown>,
  now: Date = new Date(),
): Promise<{ settings: FareExplanationSettings; change: string }> {
  // Read strictly: if what is saved cannot be read, nothing is written over it.
  const before = parseFareExplanationSettings(await store.get(FARE_EXPLANATION_SETTINGS_KEY, "json"));
  // A dashboard page opened before the website switch existed does not send it. That is not "off": keep the saved choice.
  const website = next.website === undefined ? before.website : next.website;
  // The same for a page opened before the Irish choice existed.
  const irish = next.irish === undefined ? before.irish : next.irish;
  const after = parseFareExplanationSettings({ ...next, website, irish, updatedAt: now.toISOString() });
  const change = describeChange(before, after);
  if (change === "No change") return { settings: before, change };
  await store.put(FARE_EXPLANATION_SETTINGS_KEY, JSON.stringify(after));
  await store.put(FARE_EXPLANATION_AUDIT_KEY, JSON.stringify([{ at: now.toISOString(), change }, ...(await readAudit(store))].slice(0, AUDIT_LIMIT)));
  return { settings: after, change };
}

export async function handleOwnerFareExplanation(
  request: Request,
  env: { TRACKING_STORE?: KVNamespace; OWNER_APPROVAL_WHATSAPP?: string },
): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  const store = env.TRACKING_STORE;
  if (!store) return Response.json({ error: "Storage not available" }, { status: 503, headers });
  if (request.method === "POST") {
    const body = (await request.json().catch(() => null)) as { settings?: Record<string, unknown> } | null;
    const s = body?.settings;
    const valid = s && ["off", "owner", "on"].includes(String(s.whatsapp)) && ["off", "on"].includes(String(s.email)) && ["off", "on"].includes(String(s.phone)) && (s.website === undefined || ["off", "on"].includes(String(s.website))) && ["show", "omit"].includes(String(s.whenAbove)) && ["off", "omit", "show"].includes(String(s.dublin)) && (s.irish === undefined || ["off", "omit", "show"].includes(String(s.irish)));
    if (!valid) return Response.json({ error: "Choose a setting for WhatsApp, email, phone, the website and the meter figure" }, { status: 400, headers });
    const saved = await saveFareExplanationSettings(store, s).catch(() => null);
    if (!saved) return Response.json({ error: "The saved settings could not be reached. Check them before trying again." }, { status: 503, headers });
    return Response.json({ ok: true, settings: saved.settings, change: saved.change }, { headers });
  }
  if (request.method !== "GET") return Response.json({ error: "Method not allowed" }, { status: 405, headers });
  const [{ eurGbp, ...settings }, audit] = await Promise.all([readFareExplanationSettings(store), readAudit(store)]);
  return Response.json(
    { settings, ownerReady: Boolean(env.OWNER_APPROVAL_WHATSAPP?.trim()), audit: audit.slice(0, 20), eurGbp: eurGbp ?? null },
    { headers },
  );
}
