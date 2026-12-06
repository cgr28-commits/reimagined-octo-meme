import type { EmailRecord, EmailStatus, EmailSummary } from "../../shared/email-ledger";
import { resolveWorkerBaseUrl } from "./worker-api";

const BASE = resolveWorkerBaseUrl();

function headers(ownerKey: string): HeadersInit {
  return { Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() };
}

async function parse<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

export type EmailCentreQuery = { from?: string; to?: string; q?: string; type?: string; status?: EmailStatus | "attention" | ""; ref?: string; tests?: boolean };

export async function fetchEmailCentre(ownerKey: string, query: EmailCentreQuery) {
  const url = new URL(`${BASE}/owner/email-centre`);
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === "" || v === false) continue;
    url.searchParams.set(k, v === true ? "1" : String(v));
  }
  return parse<{ items: EmailSummary[]; counts: Record<string, number>; types: string[]; from: string; to: string }>(
    await fetch(url.toString(), { headers: headers(ownerKey), cache: "no-store" }),
  );
}

export async function fetchEmailCentreDetail(ownerKey: string, id: string) {
  const url = new URL(`${BASE}/owner/email-centre/detail`);
  url.searchParams.set("id", id);
  return parse<{ record: EmailRecord; html: string | null; booking: Record<string, unknown> | null; retry: { allowed: boolean; mode?: string; reason: string } }>(
    await fetch(url.toString(), { headers: headers(ownerKey), cache: "no-store" }),
  );
}

export async function retryEmailCentre(ownerKey: string, id: string) {
  return parse<{ ok: boolean; status?: EmailStatus; error?: string }>(
    await fetch(`${BASE}/owner/email-centre/retry`, { method: "POST", headers: headers(ownerKey), body: JSON.stringify({ id }) }),
  );
}
