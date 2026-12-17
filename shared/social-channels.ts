/**
 * Social Media Centre — channels (Stage 3 Step 1: read-only connection).
 *
 * One description per channel, so Instagram can be connected later without changing the screens or the
 * route shapes. Step 1 connects Facebook READ-ONLY. Publishing scopes are listed here only so a key that
 * carries them can be recognised and REFUSED; nothing in Step 1 asks for them or uses them.
 */
export type SocialChannel = "facebook" | "instagram";

export type ChannelInfo = {
  label: string;
  /** Needed for the read-only connection. */
  readScopes: readonly string[];
  /** Harmless extras a key may also carry (later reporting / Instagram linking). */
  optionalReadScopes: readonly string[];
  /** Connectable in this stage? Instagram is designed for, not connected. */
  connectable: boolean;
};

export const SOCIAL_CHANNELS: Record<SocialChannel, ChannelInfo> = {
  facebook: { label: "Facebook", readScopes: ["pages_show_list", "pages_read_engagement"], optionalReadScopes: ["read_insights", "instagram_basic"], connectable: true },
  instagram: { label: "Instagram", readScopes: ["instagram_basic"], optionalReadScopes: ["instagram_manage_insights"], connectable: false },
};

/**
 * Meta's Pages API documentation says: "If using a business system user in your API requests, the
 * business_management permission is required." That permission is broader than read-only (it covers the
 * business portfolio's own settings), so it is refused like any other unless the owner approves it, and then
 * only on a system-user key. It never unlocks a publishing, advertising or messaging permission.
 */
export const SYSTEM_USER_EXTRA_SCOPE = "business_management";

/** Any scope that could change something on Facebook or Instagram, spend money or send messages. */
export function isWriteScope(scope: string): boolean {
  return /manage|publish|ads_|messaging|whatsapp|create_|delete|leads_retrieval|commerce|catalog/i.test(scope);
}

export type ConnectionState =
  | "switched-off" // SOCIAL_FACEBOOK_READ is not "1"
  | "not-set-up" // no Page id or key stored on Cloudflare
  | "invalid" // Meta says the key is not valid (expired, revoked, password change)
  | "too-broad" // the key can do more than read: refused, never used
  | "missing-permission" // a required read permission is missing
  | "wrong-page" // the key belongs to another Page
  | "error" // Meta could not be reached or answered unexpectedly
  | "connected"; // read-only, verified

export type ChannelStatus = {
  channel: SocialChannel;
  state: ConnectionState;
  message: string;
  page?: { id: string; name: string; link?: string; followers?: number };
  key?: {
    type: string;
    /** null = Meta says it never expires. */
    expiresAt: string | null;
    /** When Meta stops letting this key read data unless it is renewed (null = no limit given). */
    dataAccessExpiresAt: string | null;
    scopes: string[];
    refusedScopes: string[];
    missingScopes: string[];
    /** Permissions beyond read that the owner has explicitly approved (see SYSTEM_USER_EXTRA_SCOPE). */
    approvedScopes: string[];
  };
  /** Instagram only: the account the owner has named for the business (without the @). Recorded, not connected. */
  account?: string;
  /** Instagram only: whether the Facebook Page reports a linked Instagram professional account. */
  linked?: { known: boolean; id?: string; username?: string };
  checkedAt: string;
};

export type FacebookPostSummary = { id: string; message: string; at: string; url?: string; state: "published" | "scheduled" };

/** Plain-English label for the dashboard. */
export const CONNECTION_LABEL: Record<ConnectionState, string> = {
  "switched-off": "Off",
  "not-set-up": "Not connected",
  invalid: "Key not valid",
  "too-broad": "Key refused",
  "missing-permission": "Permission missing",
  "wrong-page": "Wrong Page",
  error: "Couldn’t check",
  connected: "Connected, read-only",
};

/** An Instagram handle as typed ("@MyAirportTaxiNI") to its plain form, or "" if it isn't a valid handle. */
export function cleanInstagramHandle(value: unknown): string {
  const handle = String(value ?? "").trim().replace(/^@/, "").toLowerCase();
  return /^[a-z0-9._]{1,30}$/.test(handle) ? handle : "";
}

const DAY = 86_400_000;
/** Days left before a key or its data access runs out (null when there is no limit). */
export function daysLeft(iso: string | null | undefined, now: Date): number | null {
  if (!iso) return null;
  return Math.floor((Date.parse(iso) - now.getTime()) / DAY);
}
