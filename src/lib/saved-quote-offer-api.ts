/** Owner Dashboard → Promo Codes → 10% website offer (#1407). Reads and saves like the Message Centre panels. */
import {
  ownerPanelHeaders,
  ownerPanelReadingIsBehind,
  ownerPanelReadProblem,
  readOwnerPanel,
  saveOwnerPanelSettings,
  sendOwnerPanelSave,
  type OwnerPanelSave,
} from "@/lib/owner-panel-fetch";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import { readPromotionalOfferChoices, type PromotionalOfferChoices, type PromotionalOfferSettings } from "../../shared/promotional-offer";

export type SavedQuoteOfferStats = { issued: number; delivered: number; booked: number; waiting: number; savingGbp: number; revenueGbp: number };
export type SavedQuoteOfferReport = { settings: PromotionalOfferSettings; stats: SavedQuoteOfferStats; /** WhatsApp has approved this offer's own message. */ whatsappReady: boolean };

/** Joined each time: the publishing step rewrites any script constant that starts with /owner/ (owner-panel-fetch.ts). */
const url = () => [resolveWorkerBaseUrl(), "owner", "saved-quote-offer"].join("/");
export const savedQuoteOfferChoices = ({ website, minutes, minimumVehicleFareGbp, endsAt }: PromotionalOfferChoices): PromotionalOfferChoices => ({ website, minutes, minimumVehicleFareGbp, endsAt });
export const sameSavedQuoteOfferChoices = (a: PromotionalOfferChoices, b: PromotionalOfferChoices) =>
  a.website === b.website && a.minutes === b.minutes && a.minimumVehicleFareGbp === b.minimumVehicleFareGbp && a.endsAt === b.endsAt;

/** The settings as the server states them, or null when its reply doesn't state them all. Never guessed as "Off". */
function stated(raw: unknown): PromotionalOfferSettings | null {
  const choices = readPromotionalOfferChoices(raw);
  if (!choices) return null;
  const at = (raw as { updatedAt?: unknown }).updatedAt;
  return { ...choices, updatedAt: typeof at === "string" ? at : null };
}

export async function fetchSavedQuoteOffer(ownerKey: string): Promise<SavedQuoteOfferReport> {
  const reply = await readOwnerPanel(url(), ownerPanelHeaders(ownerKey));
  const settings = reply.status === 200 ? stated(reply.payload?.settings) : null;
  if (!settings) throw new Error(typeof reply.payload?.error === "string" && reply.status === 503 ? reply.payload.error : ownerPanelReadProblem(reply));
  const raw = (reply.payload?.stats ?? {}) as Record<string, unknown>;
  const n = (key: string) => (typeof raw[key] === "number" && Number.isFinite(raw[key]) ? (raw[key] as number) : 0);
  return { settings, whatsappReady: reply.payload?.whatsappReady === true, stats: { issued: n("issued"), delivered: n("delivered"), booked: n("booked"), waiting: n("waiting"), savingGbp: n("savingGbp"), revenueGbp: n("revenueGbp") } };
}

export function saveSavedQuoteOffer(ownerKey: string, shown: PromotionalOfferSettings, choices: PromotionalOfferChoices, onChecking?: () => void): Promise<OwnerPanelSave<SavedQuoteOfferReport>> {
  const sent = savedQuoteOfferChoices(choices);
  return saveOwnerPanelSettings<PromotionalOfferSettings, SavedQuoteOfferReport>({
    read: () => fetchSavedQuoteOffer(ownerKey),
    behind: (saved) => ownerPanelReadingIsBehind(saved.updatedAt, shown.updatedAt),
    changedElsewhere: (saved) => !sameSavedQuoteOfferChoices(saved, shown),
    send: () => sendOwnerPanelSave(url(), ownerPanelHeaders(ownerKey), { settings: sent }),
    confirmed: (payload) => {
      const saved = payload.ok === true ? stated(payload.settings) : null;
      return saved && sameSavedQuoteOfferChoices(saved, sent) ? saved : null;
    },
    savedMessage: () => "Saved.",
    holdsSent: (saved) => sameSavedQuoteOfferChoices(saved, sent),
    onChecking,
  });
}
