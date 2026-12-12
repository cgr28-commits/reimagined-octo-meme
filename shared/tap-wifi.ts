/** Passenger hotspot configuration. The live password is entered in the Owner Dashboard, never in source. */
export type TapWifiSettings = { enabled: boolean; ssid: string; password: string };

export const DEFAULT_TAP_WIFI: TapWifiSettings = {
  enabled: false,
  ssid: "My Airport Taxi NI - Guest WIFI",
  password: "",
};

export function parseTapWifiSettings(value: unknown): TapWifiSettings | null {
  if (!value || typeof value !== "object") return null;
  const { enabled, ssid, password } = value as Partial<TapWifiSettings>;
  if (typeof enabled !== "boolean" || typeof ssid !== "string" || typeof password !== "string") return null;
  if (!ssid.trim() || new TextEncoder().encode(ssid).length > 32 || /[\x00-\x1f\x7f]/.test(ssid)) return null;
  if ((enabled || password.length > 0) && !/^[\x20-\x7e]{8,63}$/.test(password)) return null;
  return { enabled, ssid, password };
}

function escapeWifiField(value: string): string {
  return value.replace(/[\\;,":]/g, "\\$&");
}

/** Standard Wi-Fi QR payload for WPA/WPA2-compatible networks; no remote QR service. */
export function tapWifiQrPayload(settings: TapWifiSettings): string {
  return "WIFI:T:WPA;S:" + escapeWifiField(settings.ssid) + ";P:" + escapeWifiField(settings.password) + ";;";
}
