/**
 * Personalised WhatsApp picture cards for the booking messages (owner approval, 20 Dec 2026).
 *
 * Light module: settings and the rules about who may get a card. It draws nothing, so the
 * template sender can import it without the picture code.
 *
 * Owner rules this module keeps:
 * - Off until the owner switches it on in the dashboard. "Owner only" sends cards solely to the
 *   verified owner mobile, so he can see them on real messages before customers do.
 * - The approved templates, wording, buttons and triggers do not change: a card only replaces the
 *   logo banner above the same template. The banner is still used whenever a card cannot be made.
 * - Review requests and tip requests keep the banner (they are not booking messages).
 */
export const PICTURE_CARDS_SETTINGS_KEY = "whatsapp:picture-cards:settings";

export type PictureCardKind =
  | "booking_confirmed"
  | "add_flight_number"
  | "journey_reminder"
  | "airport_pickup"
  | "driver_details"
  | "driver_on_the_way"
  | "driver_arrived";

export const PICTURE_CARD_KINDS: readonly PictureCardKind[] = [
  "booking_confirmed",
  "add_flight_number",
  "journey_reminder",
  "airport_pickup",
  "driver_details",
  "driver_on_the_way",
  "driver_arrived",
];

export const PICTURE_CARD_LABELS: Record<PictureCardKind, string> = {
  booking_confirmed: "Booking confirmation",
  add_flight_number: "Flight number request",
  journey_reminder: "Journey reminder",
  airport_pickup: "Airport collection",
  driver_details: "Driver details",
  driver_on_the_way: "Driver on the way",
  driver_arrived: "Driver arrived",
};

/** Driver updates: the customer is waiting for them, so a slow picture never holds them up. */
export const URGENT_PICTURE_CARD_KINDS: ReadonlySet<PictureCardKind> = new Set(["driver_on_the_way", "driver_arrived"]);

export type PictureCardMode = "off" | "owner" | "on";

export type PictureCardSettings = {
  mode: PictureCardMode;
  /** One switch per message; a message not listed follows the main switch. */
  kinds: Partial<Record<PictureCardKind, boolean>>;
  updatedAt: string | null;
};

export const DEFAULT_PICTURE_CARD_SETTINGS: PictureCardSettings = { mode: "off", kinds: {}, updatedAt: null };

export function isPictureCardKind(value: unknown): value is PictureCardKind {
  return typeof value === "string" && (PICTURE_CARD_KINDS as readonly string[]).includes(value);
}

/** Anything unreadable is treated as off. */
export function parsePictureCardSettings(raw: unknown): PictureCardSettings {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_PICTURE_CARD_SETTINGS, kinds: {} };
  const value = raw as { mode?: unknown; kinds?: unknown; updatedAt?: unknown };
  const mode: PictureCardMode = value.mode === "on" || value.mode === "owner" ? value.mode : "off";
  const kinds: Partial<Record<PictureCardKind, boolean>> = {};
  if (value.kinds && typeof value.kinds === "object") {
    for (const [key, on] of Object.entries(value.kinds as Record<string, unknown>)) {
      if (isPictureCardKind(key) && typeof on === "boolean") kinds[key] = on;
    }
  }
  return { mode, kinds, updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : null };
}

function canonicalPhone(value: string | null | undefined): string {
  return String(value ?? "")
    .replace(/[^\d]/g, "")
    .replace(/^00/, "")
    .replace(/^0(?=7)/, "44");
}

/** Whether this message to this phone gets a picture card. */
export function pictureCardAllowed(
  settings: PictureCardSettings,
  kind: PictureCardKind,
  phone: string,
  ownerPhone: string | null | undefined,
): boolean {
  if (settings.mode === "off") return false;
  if (settings.kinds[kind] === false) return false;
  if (settings.mode === "on") return true;
  const owner = canonicalPhone(ownerPhone);
  return /^[1-9]\d{9,14}$/.test(owner) && canonicalPhone(phone) === owner;
}
