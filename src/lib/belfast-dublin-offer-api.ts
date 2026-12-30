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
import { parseBelfastDublinOfferSettings, readBelfastDublinOfferChoices, type BelfastDublinOfferChoices, type BelfastDublinOfferSettings } from "../../shared/belfast-dublin-offer";

export type { BelfastDublinOfferChoices };
export type BelfastDublinOfferReport = {
  settings: BelfastDublinOfferSettings;
  /** The shared offers table and its key are there. */
  serverReady: boolean;
  /** The same, and the timer that sends the WhatsApp offer. */
  whatsappReady: boolean;
  /** His verified mobile is set, for "Owner only". */
  ownerReady: boolean;
  audit: { at: string; change: string }[];
};

const ROUTE = "belfast-dublin-offer";

export const belfastDublinOfferChoices = ({ website, whatsapp, percent }: BelfastDublinOfferChoices): BelfastDublinOfferChoices => ({ website, whatsapp, percent });
export const sameBelfastDublinOfferChoices = (a: BelfastDublinOfferChoices, b: BelfastDublinOfferChoices): boolean => a.website === b.website && a.whatsapp === b.whatsapp && a.percent === b.percent;

/** The settings as the server states them, or null when its reply doesn't state them all. Never guessed as "Off". */
const stated = (raw: unknown): BelfastDublinOfferSettings | null => (readBelfastDublinOfferChoices(raw) ? parseBelfastDublinOfferSettings(raw) : null);

export async function fetchBelfastDublinOffer(ownerKey: string): Promise<BelfastDublinOfferReport> {
  const reply = await readOwnerPanel(ownerPanelUrl(ROUTE), ownerPanelHeaders(ownerKey));
  const settings = reply.status === 200 ? stated(reply.payload?.settings) : null;
  if (!settings) throw new Error(ownerPanelReadProblem(reply));
  const payload = reply.payload as unknown as Partial<BelfastDublinOfferReport>;
  return {
    settings,
    serverReady: payload.serverReady === true,
    whatsappReady: payload.whatsappReady === true,
    ownerReady: payload.ownerReady === true,
    audit: Array.isArray(payload.audit) ? payload.audit : [],
  };
}

export function saveBelfastDublinOffer(ownerKey: string, shown: BelfastDublinOfferSettings, choices: BelfastDublinOfferChoices, onChecking?: () => void): Promise<OwnerPanelSave<BelfastDublinOfferReport>> {
  const sent = belfastDublinOfferChoices(choices);
  return saveOwnerPanelSettings<BelfastDublinOfferSettings, BelfastDublinOfferReport>({
    read: () => fetchBelfastDublinOffer(ownerKey),
    behind: (saved) => ownerPanelReadingIsBehind(saved.updatedAt, shown.updatedAt),
    changedElsewhere: (saved) => !sameBelfastDublinOfferChoices(saved, shown),
    send: () => sendOwnerPanelSave(ownerPanelUrl(ROUTE), ownerPanelHeaders(ownerKey), { settings: sent }),
    confirmed: (payload) => {
      const saved = payload.ok === true ? stated(payload.settings) : null;
      return saved !== null && sameBelfastDublinOfferChoices(saved, sent) ? saved : null;
    },
    savedMessage: (payload) => (typeof payload.change === "string" && payload.change && payload.change !== "No change" ? `Saved. ${payload.change}` : "Saved."),
    holdsSent: (saved) => sameBelfastDublinOfferChoices(saved, sent),
    onChecking,
  });
}
