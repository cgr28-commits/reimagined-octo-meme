import { readOwnerPanel, saveOwnerPanel } from "@/lib/owner-panel-fetch";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import { parseFareExplanationSettings, type FareExplanationSettings } from "../../shared/fare-explanation-settings";

export type FareExplanationReport = {
  settings: FareExplanationSettings;
  ownerReady: boolean;
  audit: { at: string; change: string }[];
};

const PATH = "/owner/whatsapp-centre/fare-explanation";

function headers(ownerKey: string): HeadersInit {
  return { Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() };
}

export async function fetchFareExplanation(ownerKey: string): Promise<FareExplanationReport> {
  const response = await readOwnerPanel(resolveWorkerBaseUrl() + PATH, headers(ownerKey));
  if (response.status === 401) throw new Error("Unauthorized");
  const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || !payload) throw new Error(String(payload?.error ?? "Could not load the fare explanation switches."));
  return {
    settings: parseFareExplanationSettings(payload.settings),
    ownerReady: payload.ownerReady === true,
    audit: Array.isArray(payload.audit) ? (payload.audit as FareExplanationReport["audit"]) : [],
  };
}

export async function saveFareExplanation(ownerKey: string, settings: Pick<FareExplanationSettings, "whatsapp" | "email" | "phone" | "whenAbove" | "dublin">): Promise<string> {
  const response = await saveOwnerPanel(resolveWorkerBaseUrl() + PATH, headers(ownerKey), { settings });
  const payload = (await response.json().catch(() => null)) as { change?: string; error?: string } | null;
  if (!response.ok) throw new Error(payload?.error ?? "Could not save.");
  return payload?.change === "No change" ? "No change." : `Saved. ${payload?.change ?? ""}`.trim();
}
