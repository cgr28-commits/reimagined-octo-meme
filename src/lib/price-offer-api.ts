import {
  ownerPanelHeaders,
  ownerPanelReadingIsBehind,
  ownerPanelReadProblem,
  ownerPanelUrl,
  readOwnerPanel,
  saveOwnerPanelSettings,
  sendOwnerPanelSave,
  type OwnerPanelSave,
} from "@/lib/owner-panel-fetch";
import { parsePriceOfferSettings, type PriceOfferSettings } from "../../shared/price-offer-settings";

export type PriceOfferResults = { issued: number; booked: number; savingGbp: number; revenueGbp: number };
export type PriceOfferReport = {
  settings: PriceOfferSettings;
  ownerReady: boolean;
  /** The timer, the shared offers table and its key are all there. */
  serverReady: boolean;
  audit: { at: string; change: string }[];
  /** Null when the figures could not be read. */
  results: PriceOfferResults | null;
};
export type PriceOfferChoices = Pick<PriceOfferSettings, "whatsapp" | "quickReminder">;

const ROUTE = "price-offer";

export const priceOfferChoices = ({ whatsapp, quickReminder }: PriceOfferChoices): PriceOfferChoices => ({ whatsapp, quickReminder });
export const samePriceOfferChoices = (a: PriceOfferChoices, b: PriceOfferChoices): boolean => a.whatsapp === b.whatsapp && a.quickReminder === b.quickReminder;

/** The switches as the server states them, or null when its reply doesn't state both. */
function statedSettings(raw: unknown): PriceOfferSettings | null {
  if (!raw || typeof raw !== "object") return null;
  const { whatsapp, quickReminder } = raw as Record<string, unknown>;
  const complete = typeof whatsapp === "string" && ["off", "owner", "on"].includes(whatsapp) && typeof quickReminder === "string" && ["off", "on"].includes(quickReminder);
  return complete ? parsePriceOfferSettings(raw) : null;
}

export async function fetchPriceOffer(ownerKey: string): Promise<PriceOfferReport> {
  const reply = await readOwnerPanel(ownerPanelUrl(ROUTE), ownerPanelHeaders(ownerKey));
  const settings = reply.status === 200 ? statedSettings(reply.payload?.settings) : null;
  if (!settings) throw new Error(ownerPanelReadProblem(reply));
  const payload = reply.payload as unknown as PriceOfferReport;
  return {
    settings,
    ownerReady: payload.ownerReady === true,
    serverReady: payload.serverReady === true,
    audit: Array.isArray(payload.audit) ? payload.audit : [],
    results: payload.results && typeof payload.results.issued === "number" ? payload.results : null,
  };
}

export function savePriceOffer(ownerKey: string, shown: PriceOfferSettings, choices: PriceOfferChoices, onChecking?: () => void): Promise<OwnerPanelSave<PriceOfferReport>> {
  const sent = priceOfferChoices(choices);
  return saveOwnerPanelSettings<PriceOfferSettings, PriceOfferReport>({
    read: () => fetchPriceOffer(ownerKey),
    behind: (saved) => ownerPanelReadingIsBehind(saved.updatedAt, shown.updatedAt),
    changedElsewhere: (saved) => !samePriceOfferChoices(saved, shown),
    send: () => sendOwnerPanelSave(ownerPanelUrl(ROUTE), ownerPanelHeaders(ownerKey), { settings: sent }),
    confirmed: (payload) => {
      const saved = payload.ok === true ? statedSettings(payload.settings) : null;
      return saved !== null && samePriceOfferChoices(saved, sent) ? saved : null;
    },
    savedMessage: (payload) => (typeof payload.change === "string" && payload.change && payload.change !== "No change" ? `Saved. ${payload.change}` : "Saved."),
    holdsSent: (saved) => samePriceOfferChoices(saved, sent),
    onChecking,
  });
}
