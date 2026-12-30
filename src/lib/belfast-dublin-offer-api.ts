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
  /** The two offers' own switches. Null: not known. */
  channels: { website: "off" | "on" | null; whatsapp: "off" | "owner" | "on" | null };
  /** The shared offers table and its key are there. */
  serverReady: boolean;
  audit: { at: string; change: string }[];
};

const ROUTE = "belfast-dublin-offer";

export const belfastDublinOfferChoices = ({ offer, percent }: BelfastDublinOfferChoices): BelfastDublinOfferChoices => ({ offer, percent });
export const sameBelfastDublinOfferChoices = (a: BelfastDublinOfferChoices, b: BelfastDublinOfferChoices): boolean => a.offer === b.offer && a.percent === b.percent;

/** The settings as the server states them, or null when its reply doesn't state both. Never guessed as "Off". */
const stated = (raw: unknown): BelfastDublinOfferSettings | null => (readBelfastDublinOfferChoices(raw) ? parseBelfastDublinOfferSettings(raw) : null);

export async function fetchBelfastDublinOffer(ownerKey: string): Promise<BelfastDublinOfferReport> {
  const reply = await readOwnerPanel(ownerPanelUrl(ROUTE), ownerPanelHeaders(ownerKey));
  const settings = reply.status === 200 ? stated(reply.payload?.settings) : null;
  if (!settings) throw new Error(ownerPanelReadProblem(reply));
  const payload = reply.payload as unknown as Partial<BelfastDublinOfferReport>;
  const website = payload.channels?.website, whatsapp = payload.channels?.whatsapp;
  return {
    settings,
    channels: {
      website: website === "on" || website === "off" ? website : null,
      whatsapp: whatsapp === "on" || whatsapp === "owner" || whatsapp === "off" ? whatsapp : null,
    },
    serverReady: payload.serverReady === true,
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
