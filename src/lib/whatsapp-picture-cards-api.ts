import { readOwnerPanel, saveOwnerPanel } from "@/lib/owner-panel-fetch";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import {
  parsePictureCardSettings,
  type PictureCardKind,
  type PictureCardMode,
  type PictureCardSettings,
} from "../../shared/whatsapp-picture-cards";

export type PictureCardsReport = {
  settings: PictureCardSettings;
  kinds: { kind: PictureCardKind; label: string; urgent: boolean }[];
  ownerReady: boolean;
  runnerReady: boolean;
  audit: { at: string; change: string }[];
};

const PATH = "/owner/whatsapp-centre/picture-cards";

function headers(ownerKey: string): HeadersInit {
  return { Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() };
}

export async function fetchPictureCards(ownerKey: string): Promise<PictureCardsReport> {
  const response = await readOwnerPanel(resolveWorkerBaseUrl() + PATH, headers(ownerKey));
  if (response.status === 401) throw new Error("Unauthorized");
  const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || !payload) throw new Error(String(payload?.error ?? "Could not load picture cards."));
  return {
    settings: parsePictureCardSettings(payload.settings),
    kinds: Array.isArray(payload.kinds) ? (payload.kinds as PictureCardsReport["kinds"]) : [],
    ownerReady: payload.ownerReady === true,
    runnerReady: payload.runnerReady === true,
    audit: Array.isArray(payload.audit) ? (payload.audit as PictureCardsReport["audit"]) : [],
  };
}

export async function savePictureCards(
  ownerKey: string,
  settings: { mode: PictureCardMode; kinds: PictureCardSettings["kinds"] },
): Promise<string> {
  const response = await saveOwnerPanel(resolveWorkerBaseUrl() + PATH, headers(ownerKey), { settings });
  const payload = (await response.json().catch(() => null)) as { change?: string; error?: string } | null;
  if (!response.ok) throw new Error(payload?.error ?? "Could not save.");
  return payload?.change ?? "Saved.";
}

/** A picture with a made-up booking, as an object URL for an <img>. */
export async function fetchPictureCardPreview(ownerKey: string, kind: PictureCardKind): Promise<string> {
  const response = await fetch(resolveWorkerBaseUrl() + PATH + "/preview", { method: "POST", headers: headers(ownerKey), body: JSON.stringify({ kind }) });
  if (!response.ok || !response.headers.get("Content-Type")?.includes("image/png")) throw new Error("Preview not available right now.");
  return URL.createObjectURL(await response.blob());
}
