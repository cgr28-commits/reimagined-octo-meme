import { TIP_LINK_INVALID_MESSAGE } from "../../shared/journey-tip";
import type { TapEventName, TapMetricsSnapshot } from "../../shared/tap-page";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import { parseTapWifiOwnerSettings, parseTapWifiSettings, type TapWifiOwnerSettings, type TapWifiSettings } from "../../shared/tap-wifi";

export type TapTipPageState =
  | { ok: true; state: "paid"; amountGbp: number; tipToken?: string }
  | {
      ok: true;
      state: "open";
      tipToken?: string;
      paymentNotCompleted?: boolean;
      paymentUrl?: string;
      paymentInProgress?: boolean;
      pendingAmountGbp?: number;
      message?: string;
    }
  | { ok: false; error: string };

async function readTipResponse(response: Response): Promise<TapTipPageState> {
  const payload = (await response.json().catch(() => null)) as
    | (TapTipPageState & { tipToken?: string })
    | { error?: string }
    | null;
  if (
    payload &&
    typeof payload === "object" &&
    "ok" in payload &&
    payload.ok === true &&
    "state" in payload &&
    (payload.state === "paid" || payload.state === "open")
  ) {
    return payload;
  }
  if (response.status === 404) {
    return { ok: false, error: TIP_LINK_INVALID_MESSAGE };
  }
  const error =
    payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
      ? payload.error
      : "";
  return {
    ok: false,
    error: error || "We couldn’t start that tip just now. Please try again.",
  };
}

export async function fetchTapTipStatus(token: string): Promise<TapTipPageState> {
  const response = await fetch(
    `${resolveWorkerBaseUrl()}/tap/tip/status?t=${encodeURIComponent(token)}`,
    {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
    },
  );
  return readTipResponse(response);
}

export async function createTapTipCheckout(
  amountGbp: number,
  token?: string,
): Promise<TapTipPageState> {
  const response = await fetch(`${resolveWorkerBaseUrl()}/tap/tip/checkout`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    cache: "no-store",
    body: JSON.stringify({
      amountGbp,
      ...(token ? { token } : {}),
    }),
  });
  return readTipResponse(response);
}

/** Fire-and-forget anonymous event. Never blocks the UI. */
export function trackTapEvent(event: TapEventName): void {
  if (typeof window === "undefined") return;
  void fetch(`${resolveWorkerBaseUrl()}/tap/event`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    cache: "no-store",
    keepalive: true,
    body: JSON.stringify({ event }),
  }).catch(() => {
    // Metrics are best-effort.
  });
}

export async function fetchOwnerTapMetrics(
  ownerKey: string,
): Promise<{ ok: true; metrics: TapMetricsSnapshot }> {
  const response = await fetch(`${resolveWorkerBaseUrl()}/owner/tap-metrics`, {
    method: "GET",
    headers: {
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    cache: "no-store",
  });
  const payload = (await response.json().catch(() => null)) as
    | { ok?: boolean; metrics?: TapMetricsSnapshot; error?: string }
    | null;
  if (!response.ok || !payload?.ok || !payload.metrics) {
    throw new Error(payload?.error || "Could not load Tap & Scan metrics");
  }
  return { ok: true, metrics: payload.metrics };
}


export async function fetchPublicTapWifi(): Promise<TapWifiSettings | null> {
  try {
    const response = await fetch(resolveWorkerBaseUrl() + "/tap/wifi", { cache: "no-store" });
    if (!response.ok) return null;
    const payload = await response.json();
    const wifi = parseTapWifiSettings(payload?.wifi);
    return wifi?.enabled ? wifi : null;
  } catch {
    return null;
  }
}

export type TapWifiInviteReportRow = {
  status: "scheduled" | "sending" | "queued" | "sent" | "skipped" | "failed";
  channel?: "email" | "whatsapp";
  reference: string;
  leg: "outbound" | "return";
  collectedAt: string;
  dueAt: string;
  updatedAt: string;
  reason?: string;
  reasonLabel?: string;
  error?: string;
};

export type OwnerTapWifiResponse = {
  wifi: TapWifiOwnerSettings;
  invites: TapWifiInviteReportRow[];
  templateStatus: string;
};

async function ownerTapWifi(ownerKey: string, settings?: TapWifiOwnerSettings): Promise<OwnerTapWifiResponse> {
  const response = await fetch(resolveWorkerBaseUrl() + "/owner/tap-wifi", {
    method: settings ? "POST" : "GET",
    headers: { Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() },
    cache: "no-store",
    ...(settings ? { body: JSON.stringify(settings) } : {}),
  });
  const payload = await response.json().catch(() => null);
  const wifi = parseTapWifiOwnerSettings(payload?.wifi);
  if (!response.ok || !wifi) throw new Error(payload?.error || "Could not load or save guest Wi-Fi settings.");
  return {
    wifi,
    invites: Array.isArray(payload?.invites) ? payload.invites : [],
    templateStatus: typeof payload?.templateStatus === "string" ? payload.templateStatus : "",
  };
}

export const fetchOwnerTapWifi = (ownerKey: string) => ownerTapWifi(ownerKey);
export const saveOwnerTapWifi = (ownerKey: string, settings: TapWifiOwnerSettings) => ownerTapWifi(ownerKey, settings);

/** Owner-only: submit the guest Wi-Fi WhatsApp template (mat_guest_wifi only) to Meta. */
export async function submitOwnerTapWifiTemplate(ownerKey: string): Promise<{ ok: boolean; status: string; detail: string }> {
  const response = await fetch(resolveWorkerBaseUrl() + "/owner/tap-wifi/template", {
    method: "POST",
    headers: { Accept: "application/json", "X-Owner-Key": ownerKey.trim() },
    cache: "no-store",
  });
  const payload = await response.json().catch(() => null);
  if (response.status === 401) throw new Error("Unauthorized");
  return {
    ok: Boolean(payload?.ok),
    status: typeof payload?.status === "string" ? payload.status : "unknown",
    detail: typeof payload?.detail === "string" ? payload.detail : payload?.error || "Could not submit the template.",
  };
}

/** Owner-only controlled test: the real Wi-Fi invitation email to the business mailbox only. */
export async function sendOwnerTapWifiTestEmail(ownerKey: string): Promise<{ ok: boolean; status: string; to: string; error?: string }> {
  const response = await fetch(resolveWorkerBaseUrl() + "/owner/tap-wifi/test-email", {
    method: "POST",
    headers: { Accept: "application/json", "X-Owner-Key": ownerKey.trim() },
    cache: "no-store",
  });
  const payload = await response.json().catch(() => null);
  if (response.status === 401) throw new Error("Unauthorized");
  return {
    ok: Boolean(payload?.ok),
    status: typeof payload?.status === "string" ? payload.status : "unknown",
    to: typeof payload?.to === "string" ? payload.to : "",
    ...(payload?.error ? { error: String(payload.error) } : {}),
  };
}
