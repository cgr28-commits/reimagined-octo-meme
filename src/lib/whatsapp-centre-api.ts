import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import { parseSaveOurDetailsSettings, type BusinessContactFacts, type SaveOurDetailsSettings } from "../../shared/save-our-details";

export type SaveOurDetailsHistoryRow = {
  id: string;
  at: string;
  /** Masked (•••1234): the dashboard never receives a customer's full number. */
  phone: string;
  firstName?: string;
  reference?: string;
  status: "waiting" | "sent" | "sent_button" | "failed" | "not_sent";
  detail?: string;
  test?: boolean;
  manual?: boolean;
};

export type SaveOurDetailsReport = {
  settings: SaveOurDetailsSettings;
  history: SaveOurDetailsHistoryRow[];
  totals: { sent: number; failed: number };
  waiting: number;
  contact: BusinessContactFacts | null;
  whatsAppConnected: boolean;
};

const PATH = "/owner/whatsapp-centre/save-details";

async function call(ownerKey: string, path: string, init: { method: "GET" | "POST"; body?: unknown }) {
  const response = await fetch(resolveWorkerBaseUrl() + path, {
    method: init.method,
    headers: { Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() },
    cache: "no-store",
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.status === 401) throw new Error("Unauthorized");
  return { ok: response.ok, payload };
}

export async function fetchSaveOurDetails(ownerKey: string): Promise<SaveOurDetailsReport> {
  const { ok, payload } = await call(ownerKey, PATH, { method: "GET" });
  const settings = parseSaveOurDetailsSettings(payload?.settings);
  if (!ok || !settings) throw new Error(String(payload?.error ?? "Could not load Save our details."));
  return {
    settings,
    history: Array.isArray(payload?.history) ? (payload!.history as SaveOurDetailsHistoryRow[]) : [],
    totals: (payload?.totals as SaveOurDetailsReport["totals"]) ?? { sent: 0, failed: 0 },
    waiting: typeof payload?.waiting === "number" ? payload.waiting : 0,
    contact: (payload?.contact as BusinessContactFacts) ?? null,
    whatsAppConnected: payload?.whatsAppConnected === true,
  };
}

export async function saveSaveOurDetails(ownerKey: string, settings: SaveOurDetailsSettings): Promise<SaveOurDetailsSettings> {
  const { ok, payload } = await call(ownerKey, PATH, { method: "POST", body: { settings } });
  const saved = parseSaveOurDetailsSettings(payload?.settings);
  if (!ok || !saved) throw new Error(String(payload?.error ?? "Could not save."));
  return saved;
}

export async function sendSaveOurDetailsTest(ownerKey: string, phone: string): Promise<string> {
  const { ok, payload } = await call(ownerKey, `${PATH}/test`, { method: "POST", body: { phone } });
  if (!ok) throw new Error(String(payload?.error ?? "Test not sent."));
  return String(payload?.message ?? "Test sent");
}

export async function resendSaveOurDetails(ownerKey: string, id: string): Promise<string> {
  const { ok, payload } = await call(ownerKey, `${PATH}/resend`, { method: "POST", body: { id } });
  if (!ok) throw new Error(String(payload?.error ?? "Not resent."));
  return String(payload?.message ?? "Resent");
}
