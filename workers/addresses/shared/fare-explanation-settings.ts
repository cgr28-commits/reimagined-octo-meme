/**
 * The owner's switches for the fare explanation (issue #1390). Light on purpose: the owner page and
 * the channels read it without the meter and wording modules. Everything is off by default.
 */
import type { EurGbpRate } from "./irish-taxi-meter";

export const FARE_EXPLANATION_SETTINGS_KEY = "fare-explanation:settings";

export type FareExplanationChannel = "whatsapp" | "email" | "phone" | "website";
/** "owner" (WhatsApp only): sent solely to the owner's verified mobile, so he can try it before customers do. */
export type FareExplanationMode = "off" | "owner" | "on";

export type FareExplanationSettings = {
  whatsapp: FareExplanationMode;
  email: "off" | "on";
  phone: "off" | "on";
  /**
   * The website's quote screen, for the four festive dates only (#1405, owner, 30 Dec 2026). Its own
   * switch: turning another channel on never shows anything on the website, or the other way round.
   */
  website: "off" | "on";
  /**
   * What to do with the meter figure when our fixed fare is above it. "omit" (the
   * default; owner, 29 Dec 2026, 21:29) leaves the figure out in that case only: the fixed price and
   * the four points still go, and nothing is said about a meter. "show" gives it whichever is higher.
   */
  whenAbove: "show" | "omit";
  /**
   * The Belfast and Dublin illustration, on its own (owner, 29 Dec 2026, 22:16): it changes nothing
   * for journeys inside Northern Ireland, and `whenAbove` changes nothing for Dublin. "off": no
   * figure. "omit" (the default): left out when our fixed fare is above it. "show": given either way.
   * A channel still has to be on for anything to be said.
   */
  dublin: "off" | "omit" | "show";
  /**
   * Republic of Ireland meter rates over the same Belfast and Dublin journeys, as an illustration of its own
   * (#1427, owner, 30 Dec 2026). "off" is the default: unlike `dublin`, nothing is shown until he chooses it.
   * It changes nothing about the Northern Ireland figure, and `dublin` changes nothing about this one.
   */
  irish: "off" | "omit" | "show";
  updatedAt: string | null;
};

export const FARE_EXPLANATION_OFF: FareExplanationSettings = { whatsapp: "off", email: "off", phone: "off", website: "off", whenAbove: "omit", dublin: "omit", irish: "off", updatedAt: null };

/** Anything unreadable is off. */
export function parseFareExplanationSettings(raw: unknown): FareExplanationSettings {
  if (!raw || typeof raw !== "object") return { ...FARE_EXPLANATION_OFF };
  const value = raw as Record<string, unknown>;
  const onOff = (mode: unknown): "off" | "on" => (mode === "on" ? "on" : "off");
  return {
    whatsapp: value.whatsapp === "owner" ? "owner" : onOff(value.whatsapp),
    email: onOff(value.email),
    phone: onOff(value.phone),
    website: onOff(value.website),
    whenAbove: value.whenAbove === "show" ? "show" : "omit",
    dublin: value.dublin === "show" || value.dublin === "off" ? value.dublin : "omit",
    irish: value.irish === "show" || value.irish === "omit" ? value.irish : "off",
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : null,
  };
}

/** The settings as the channels read them, with the stored exchange rate when the Irish figure is on. Never saved. */
export type FareExplanationInForce = FareExplanationSettings & { eurGbp?: EurGbpRate | null };

/** The owner's choices about the meter figures, as every channel passes them on. */
export type FareExplanationFigures = Pick<FareExplanationInForce, "whenAbove" | "dublin" | "irish" | "eurGbp">;
export const fareExplanationFigures = ({ whenAbove, dublin, irish, eurGbp }: FareExplanationInForce): FareExplanationFigures => ({ whenAbove, dublin, irish, eurGbp: eurGbp ?? null });

/**
 * A channel that sends stored quotations is on, so they keep the calculator's figures for each journey.
 * The website is not one: its figure goes with the quote reply and nothing is stored for it.
 */
export function fareExplanationInUse(settings: FareExplanationSettings): boolean {
  return settings.whatsapp !== "off" || settings.email !== "off" || settings.phone !== "off";
}

function canonicalPhone(value: string | null | undefined): string {
  return String(value ?? "")
    .replace(/[^\d]/g, "")
    .replace(/^00/, "")
    .replace(/^0(?=7)/, "44");
}

export function fareExplanationAllowedOnWhatsApp(
  settings: FareExplanationSettings,
  phone: string,
  ownerPhone: string | null | undefined,
): boolean {
  return ownerSwitchCovers(settings.whatsapp, phone, ownerPhone);
}

/** An Off / Owner only / On switch, for one customer's number. */
export function ownerSwitchCovers(mode: FareExplanationMode, phone: string, ownerPhone: string | null | undefined): boolean {
  if (mode === "on") return true;
  if (mode !== "owner") return false;
  const owner = canonicalPhone(ownerPhone);
  return /^[1-9]\d{9,14}$/.test(owner) && canonicalPhone(phone) === owner;
}
