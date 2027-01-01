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
import { usableEurGbpRate, type EurGbpRate } from "../../shared/irish-taxi-meter";
import { parseFareExplanationSettings, type FareExplanationSettings } from "../../shared/fare-explanation-settings";

export type FareExplanationReport = {
  settings: FareExplanationSettings;
  ownerReady: boolean;
  audit: { at: string; change: string }[];
  /** The stored euro rate the Irish figure uses, when it is on and the rate is recent enough. */
  eurGbp: EurGbpRate | null;
};
/** The seven choices the panel sends. */
export type FareExplanationChoices = Pick<FareExplanationSettings, "whatsapp" | "email" | "phone" | "website" | "whenAbove" | "dublin" | "irish">;

const ROUTE = "fare-explanation";

export const fareExplanationChoices = ({ whatsapp, email, phone, website, whenAbove, dublin, irish }: FareExplanationChoices): FareExplanationChoices => ({ whatsapp, email, phone, website, whenAbove, dublin, irish });

export function sameFareExplanationChoices(a: FareExplanationChoices, b: FareExplanationChoices): boolean {
  return a.whatsapp === b.whatsapp && a.email === b.email && a.phone === b.phone && a.website === b.website && a.whenAbove === b.whenAbove && a.dublin === b.dublin && a.irish === b.irish;
}

/**
 * The switches as the server states them, or null when its reply doesn't state every one. The shared
 * parser reads anything unclear as "off", which is right for sending but would let this page show
 * "Off" for a reply it could not read.
 */
function statedSettings(raw: unknown): FareExplanationSettings | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const oneOf = (field: unknown, allowed: readonly string[]) => typeof field === "string" && allowed.includes(field);
  const complete =
    oneOf(value.whatsapp, ["off", "owner", "on"]) &&
    oneOf(value.email, ["off", "on"]) &&
    oneOf(value.phone, ["off", "on"]) &&
    oneOf(value.website, ["off", "on"]) &&
    oneOf(value.whenAbove, ["show", "omit"]) &&
    oneOf(value.dublin, ["off", "omit", "show"]) &&
    oneOf(value.irish, ["off", "omit", "show"]);
  return complete ? parseFareExplanationSettings(value) : null;
}

export async function fetchFareExplanation(ownerKey: string): Promise<FareExplanationReport> {
  const reply = await readOwnerPanel(ownerPanelUrl(ROUTE), ownerPanelHeaders(ownerKey));
  const settings = reply.status === 200 ? statedSettings(reply.payload?.settings) : null;
  if (!settings) throw new Error(ownerPanelReadProblem(reply));
  return {
    settings,
    ownerReady: reply.payload?.ownerReady === true,
    audit: Array.isArray(reply.payload?.audit) ? (reply.payload.audit as FareExplanationReport["audit"]) : [],
    eurGbp: usableEurGbpRate(reply.payload?.eurGbp, new Date()),
  };
}

/**
 * Saves the seven choices. `shown` is what the page was showing when the change was made: if the
 * server holds something else, nothing is sent. See saveOwnerPanelSettings for the rest.
 */
export function saveFareExplanation(
  ownerKey: string,
  shown: FareExplanationSettings,
  choices: FareExplanationChoices,
  onChecking?: () => void,
): Promise<OwnerPanelSave<FareExplanationReport>> {
  const sent = fareExplanationChoices(choices);
  return saveOwnerPanelSettings<FareExplanationSettings, FareExplanationReport>({
    read: () => fetchFareExplanation(ownerKey),
    behind: (saved) => ownerPanelReadingIsBehind(saved.updatedAt, shown.updatedAt),
    changedElsewhere: (saved) => !sameFareExplanationChoices(saved, shown),
    send: () => sendOwnerPanelSave(ownerPanelUrl(ROUTE), ownerPanelHeaders(ownerKey), { settings: sent }),
    confirmed: (payload) => {
      const saved = payload.ok === true ? statedSettings(payload.settings) : null;
      return saved !== null && sameFareExplanationChoices(saved, sent) ? saved : null;
    },
    savedMessage: (payload) => (typeof payload.change === "string" && payload.change && payload.change !== "No change" ? `Saved. ${payload.change}` : "Saved."),
    holdsSent: (saved) => sameFareExplanationChoices(saved, sent),
    onChecking,
  });
}
