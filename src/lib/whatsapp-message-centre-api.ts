import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import { parseCentreSettings, type CentreMessage, type CentreRates, type CentreSettings } from "../../shared/whatsapp-message-centre";

export type CentreMessageRow = CentreMessage & { on: boolean; approval: string; preview: string };
export type CentreOverview = {
  settings: CentreSettings;
  messages: CentreMessageRow[];
  ownerTestReady: boolean;
  whatsAppConnected: boolean;
  audit: { at: string; change: string }[];
};
export type CentreHistoryRow = {
  id: string;
  at: string;
  name: string;
  phone: string;
  first?: string;
  status: "accepted" | "sent" | "delivered" | "read" | "failed";
  error?: string;
  test?: true;
  retryOf?: string;
  retried?: string;
  header?: "picture" | "banner" | "text";
  headerNote?: string;
  pictureMs?: number;
  prepared?: true;
  deliveredAt?: string;
  readAt?: string;
};
export type CentreUsage = {
  month: string;
  perMessage: Record<string, { sent: number; delivered: number; read: number; failed: number }>;
  actual: Record<string, { billable: number; free: number }>;
  estimate: { byCategory: Record<string, number | null>; meta: number | null; provider: number | null; total: number | null; missing: string[] };
  freeService: { used: number; allowance: number | null };
  reportedMessages: number;
};

export class CentreError extends Error {
  constructor(message: string, readonly needsConfirm: string[] = []) {
    super(message);
  }
}

async function call<T>(ownerKey: string, path: string, init: { method?: "GET" | "POST"; body?: unknown } = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(resolveWorkerBaseUrl() + "/owner/whatsapp-centre/" + path, {
      method: init.method ?? "GET",
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() },
      cache: "no-store",
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch {
    throw new CentreError("Can't reach the server right now. Nothing was changed; please try again in a minute.");
  }
  if (response.status === 401) throw new CentreError("Unauthorized");
  const payload = (await response.json().catch(() => null)) as (T & { error?: string; needsConfirm?: string[] }) | null;
  if (!response.ok || !payload) throw new CentreError(payload?.error ?? "Something went wrong.", payload?.needsConfirm ?? []);
  return payload;
}

export async function fetchCentreOverview(ownerKey: string): Promise<CentreOverview> {
  const p = await call<CentreOverview>(ownerKey, "messages");
  return { ...p, settings: parseCentreSettings(p.settings) };
}
export function saveCentreSwitches(ownerKey: string, off: Record<string, true>, confirmEssential: string[]) {
  return call<{ changes: string[] }>(ownerKey, "messages", { method: "POST", body: { off, confirmEssential } });
}
export function saveCentreRates(ownerKey: string, rates: CentreRates) {
  return call<{ changes: string[] }>(ownerKey, "messages", { method: "POST", body: { rates } });
}
export function setCentreEmergencyStop(ownerKey: string, on: boolean, confirm: string, reason: string) {
  return call<{ changes: string[]; warning?: string }>(ownerKey, "emergency-stop", { method: "POST", body: { on, confirm, reason } });
}
export function fetchCentreHistory(ownerKey: string, q: { q: string; status: string; from: string; to: string }) {
  const params = new URLSearchParams(Object.entries(q).filter(([, v]) => v));
  return call<{ rows: CentreHistoryRow[] }>(ownerKey, `history?${params.toString()}`);
}
export function fetchCentreUsage(ownerKey: string, month: string) {
  return call<CentreUsage>(ownerKey, `usage?month=${encodeURIComponent(month)}`);
}
export function sendCentreTest(ownerKey: string, name: string) {
  return call<{ message: string }>(ownerKey, "test", { method: "POST", body: { name } });
}
export function retryCentreMessage(ownerKey: string, id: string) {
  return call<{ message: string }>(ownerKey, "retry", { method: "POST", body: { id } });
}

/**
 * Picture card switches live with the picture card feature (its own draft PR). When that feature is
 * not installed this returns null and the Centre says so.
 */
export async function fetchPictureCardSwitches(ownerKey: string): Promise<{ mode: string; kinds: Record<string, boolean> } | null> {
  try {
    const response = await fetch(resolveWorkerBaseUrl() + "/owner/whatsapp-centre/picture-cards", {
      headers: { Accept: "application/json", "X-Owner-Key": ownerKey.trim() },
      cache: "no-store",
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { settings?: { mode?: string; kinds?: Record<string, boolean> } };
    return payload.settings ? { mode: payload.settings.mode ?? "off", kinds: payload.settings.kinds ?? {} } : null;
  } catch {
    return null;
  }
}
export async function savePictureCardSwitch(ownerKey: string, mode: string, kinds: Record<string, boolean>) {
  const response = await fetch(resolveWorkerBaseUrl() + "/owner/whatsapp-centre/picture-cards", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() },
    body: JSON.stringify({ settings: { mode, kinds } }),
  });
  if (!response.ok) throw new CentreError("Could not save the picture card switch.");
}
