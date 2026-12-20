/**
 * Owner dashboard switch for personalised WhatsApp picture cards (owner approval, 20 Dec 2026).
 *
 *   GET  /owner/whatsapp-centre/picture-cards           settings, message types, recent changes
 *   POST /owner/whatsapp-centre/picture-cards           save { settings: { mode, kinds } }
 *   POST /owner/whatsapp-centre/picture-cards/preview   { kind } -> PNG with a made-up booking
 *
 * Owner key only (checked in index.ts). Saving never sends anything.
 */
import {
  PICTURE_CARDS_SETTINGS_KEY,
  PICTURE_CARD_KINDS,
  PICTURE_CARD_LABELS,
  URGENT_PICTURE_CARD_KINDS,
  isPictureCardKind,
  parsePictureCardSettings,
  type PictureCardSettings,
} from "../shared/whatsapp-picture-cards";
import { readPictureCardSettings } from "./whatsapp-template-card-queue";

export const PICTURE_CARDS_AUDIT_KEY = "whatsapp:picture-cards:audit";
const AUDIT_LIMIT = 50;

export type PictureCardsEnv = {
  TRACKING_STORE?: KVNamespace;
  WHATSAPP_REPLY_RUNNER?: DurableObjectNamespace;
  OWNER_APPROVAL_WHATSAPP?: string;
};

export type PictureCardAuditEntry = { at: string; change: string };

function describeChange(before: PictureCardSettings, after: PictureCardSettings): string {
  const modeName = { off: "Off", owner: "Owner only", on: "On for customers" } as const;
  const parts: string[] = [];
  if (before.mode !== after.mode) parts.push(`Picture cards: ${modeName[before.mode]} → ${modeName[after.mode]}`);
  for (const kind of PICTURE_CARD_KINDS) {
    const was = before.kinds[kind] !== false;
    const now = after.kinds[kind] !== false;
    if (was !== now) parts.push(`${PICTURE_CARD_LABELS[kind]}: ${now ? "on" : "off"}`);
  }
  return parts.join("; ") || "No change";
}

export async function readPictureCardAudit(store: KVNamespace): Promise<PictureCardAuditEntry[]> {
  const raw = (await store.get(PICTURE_CARDS_AUDIT_KEY, "json").catch(() => null)) as unknown;
  return Array.isArray(raw) ? (raw as PictureCardAuditEntry[]).filter((e) => e && typeof e.at === "string" && typeof e.change === "string") : [];
}

export async function savePictureCardSettings(
  store: KVNamespace,
  next: { mode?: unknown; kinds?: unknown },
  now: Date = new Date(),
): Promise<{ settings: PictureCardSettings; change: string }> {
  const before = await readPictureCardSettings(store);
  const parsed = parsePictureCardSettings({ ...next, updatedAt: now.toISOString() });
  const change = describeChange(before, parsed);
  if (change === "No change") return { settings: before, change };
  await store.put(PICTURE_CARDS_SETTINGS_KEY, JSON.stringify(parsed));
  const audit = await readPictureCardAudit(store);
  await store.put(PICTURE_CARDS_AUDIT_KEY, JSON.stringify([{ at: now.toISOString(), change }, ...audit].slice(0, AUDIT_LIMIT)));
  return { settings: parsed, change };
}

export async function handleOwnerPictureCards(request: Request, env: PictureCardsEnv, path: string): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  const store = env.TRACKING_STORE;
  if (!store) return Response.json({ error: "Storage not available" }, { status: 503, headers });

  if (path.endsWith("/preview")) {
    if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405, headers });
    const body = (await request.json().catch(() => null)) as { kind?: unknown } | null;
    if (!isPictureCardKind(body?.kind)) return Response.json({ error: "Unknown message" }, { status: 400, headers });
    if (!env.WHATSAPP_REPLY_RUNNER) return Response.json({ error: "Preview is not available" }, { status: 503, headers });
    try {
      const runner = env.WHATSAPP_REPLY_RUNNER.get(env.WHATSAPP_REPLY_RUNNER.idFromName("cards:preview"));
      return await runner.fetch("https://whatsapp-runner/card-preview", { method: "POST", body: JSON.stringify({ kind: body.kind }) });
    } catch {
      return Response.json({ error: "Preview is not available right now" }, { status: 503, headers });
    }
  }

  if (request.method === "POST") {
    const body = (await request.json().catch(() => null)) as { settings?: { mode?: unknown; kinds?: unknown } } | null;
    const mode = body?.settings?.mode;
    if (mode !== "off" && mode !== "owner" && mode !== "on") return Response.json({ error: "Choose Off, Owner only or On" }, { status: 400, headers });
    const saved = await savePictureCardSettings(store, body!.settings!);
    return Response.json({ ok: true, settings: saved.settings, change: saved.change }, { headers });
  }
  if (request.method !== "GET") return Response.json({ error: "Method not allowed" }, { status: 405, headers });

  const [settings, audit] = await Promise.all([readPictureCardSettings(store), readPictureCardAudit(store)]);
  return Response.json(
    {
      settings,
      kinds: PICTURE_CARD_KINDS.map((kind) => ({ kind, label: PICTURE_CARD_LABELS[kind], urgent: URGENT_PICTURE_CARD_KINDS.has(kind) })),
      ownerReady: Boolean(env.OWNER_APPROVAL_WHATSAPP?.trim()),
      runnerReady: Boolean(env.WHATSAPP_REPLY_RUNNER),
      audit: audit.slice(0, 20),
    },
    { headers },
  );
}
