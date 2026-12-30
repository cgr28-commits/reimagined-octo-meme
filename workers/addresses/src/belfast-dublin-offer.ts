/**
 * The owner's Belfast ⇄ Dublin offer switches and percentage, Worker side (#1419).
 *
 *   GET  /owner/whatsapp-centre/belfast-dublin-offer   the choices, what is ready, recent changes
 *   POST /owner/whatsapp-centre/belfast-dublin-offer   save { settings: { website, whatsapp, percent } }
 *
 * Owner key only (checked in index.ts). Saving never sends anything, changes no fare, and never changes or ends
 * an offer a customer already has: those keep the percentage, price and deadline they were issued with.
 */
import {
  BELFAST_DUBLIN_OFFER_OFF,
  BELFAST_DUBLIN_OFFER_SETTINGS_KEY,
  parseBelfastDublinOfferSettings,
  readBelfastDublinOfferChoices,
  type BelfastDublinOfferChoices,
  type BelfastDublinOfferSettings,
} from "../shared/belfast-dublin-offer";
import { promoDb, type PromoEnv } from "./promo-store";
import { readPromotionalOfferSettings } from "./promotional-offer-store";

export const BELFAST_DUBLIN_OFFER_AUDIT_KEY = "belfast-dublin-offer:audit";

/** For both offers. Settings that are missing or can't be read are off, so there is no offer on this route. */
export async function readBelfastDublinOfferSettings(store: KVNamespace | undefined): Promise<BelfastDublinOfferSettings> {
  if (!store) return { ...BELFAST_DUBLIN_OFFER_OFF };
  try {
    return parseBelfastDublinOfferSettings(await store.get(BELFAST_DUBLIN_OFFER_SETTINGS_KEY, "json"));
  } catch {
    return { ...BELFAST_DUBLIN_OFFER_OFF };
  }
}

type AuditEntry = { at: string; change: string };
async function readAudit(store: KVNamespace): Promise<AuditEntry[]> {
  const raw = (await store.get(BELFAST_DUBLIN_OFFER_AUDIT_KEY, "json").catch(() => null)) as unknown;
  return Array.isArray(raw) ? (raw as AuditEntry[]).filter((e) => e && typeof e.at === "string" && typeof e.change === "string") : [];
}

const NAMES = { off: "Off", owner: "Owner only", on: "On" } as const;

export async function saveBelfastDublinOfferSettings(store: KVNamespace, next: BelfastDublinOfferChoices, now = new Date()): Promise<{ settings: BelfastDublinOfferSettings; change: string }> {
  // Read strictly: if what is saved cannot be read, nothing is written over it.
  const before = parseBelfastDublinOfferSettings(await store.get(BELFAST_DUBLIN_OFFER_SETTINGS_KEY, "json"));
  const change = [
    before.website !== next.website ? `Website: ${NAMES[before.website]} → ${NAMES[next.website]}` : "",
    before.whatsapp !== next.whatsapp ? `WhatsApp: ${NAMES[before.whatsapp]} → ${NAMES[next.whatsapp]}` : "",
    before.percent !== next.percent ? `Discount: ${before.percent}% → ${next.percent}%` : "",
  ].filter(Boolean).join("; ");
  if (!change) return { settings: before, change: "No change" };
  const after: BelfastDublinOfferSettings = { website: next.website, whatsapp: next.whatsapp, percent: next.percent, updatedAt: now.toISOString() };
  await store.put(BELFAST_DUBLIN_OFFER_SETTINGS_KEY, JSON.stringify(after));
  await store.put(BELFAST_DUBLIN_OFFER_AUDIT_KEY, JSON.stringify([{ at: now.toISOString(), change }, ...(await readAudit(store))].slice(0, 50)));
  return { settings: after, change };
}

export function isOwnerBelfastDublinOfferPath(pathname: string): boolean {
  return pathname === "/owner/whatsapp-centre/belfast-dublin-offer" || pathname === "/api/owner/whatsapp-centre/belfast-dublin-offer";
}

export async function handleOwnerBelfastDublinOffer(request: Request, env: { TRACKING_STORE?: KVNamespace; OWNER_APPROVAL_WHATSAPP?: string; WHATSAPP_REPLY_RUNNER?: DurableObjectNamespace } & PromoEnv): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  const store = env.TRACKING_STORE;
  if (!store) return Response.json({ error: "Storage not available" }, { status: 503, headers });
  if (request.method === "POST") {
    const body = (await request.json().catch(() => null)) as { settings?: unknown } | null;
    const choices = readBelfastDublinOfferChoices(body?.settings);
    if (!choices) return Response.json({ error: "Choose a setting for the website and WhatsApp, and a whole percentage from 1 to 10" }, { status: 400, headers });
    const saved = await saveBelfastDublinOfferSettings(store, choices).catch(() => null);
    if (!saved) return Response.json({ error: "The saved settings could not be reached. Check them before trying again." }, { status: 503, headers });
    return Response.json({ ok: true, settings: saved.settings, change: saved.change }, { headers });
  }
  if (request.method !== "GET") return Response.json({ error: "Method not allowed" }, { status: 405, headers });
  const db = env.PROMO_HASH_SECRET?.trim() ? promoDb(env) : null;
  const [settings, audit, tables] = await Promise.all([
    readBelfastDublinOfferSettings(store),
    readAudit(store),
    db ? readPromotionalOfferSettings(db).then(() => true, () => false) : false,
  ]);
  return Response.json(
    { settings, serverReady: tables, whatsappReady: tables && Boolean(env.WHATSAPP_REPLY_RUNNER), ownerReady: Boolean(env.OWNER_APPROVAL_WHATSAPP?.trim()), audit: audit.slice(0, 20) },
    { headers },
  );
}
