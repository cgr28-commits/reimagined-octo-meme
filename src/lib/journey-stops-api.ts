/** Add a stop (#1462): the owner's switch, and a price for a journey with stops. */
import {
  ownerPanelHeaders, ownerPanelReadingIsBehind, ownerPanelReadProblem, ownerPanelUrl, readOwnerPanel, saveOwnerPanelSettings, sendOwnerPanelSave, type OwnerPanelSave,
} from "@/lib/owner-panel-fetch";
import { withRequestDeadline } from "@/lib/request-deadline";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import { parseJourneyStopsSettings, readJourneyStopsChoices, type JourneyStop, type JourneyStopsChoices, type JourneyStopsSettings } from "../../shared/journey-stops";

export type JourneyStopsReport = { settings: JourneyStopsSettings; customerReady: boolean; audit: { at: string; change: string }[] };

const ROUTE = "journey-stops";
const choicesOf = ({ mode, chargeGbp }: JourneyStopsChoices): JourneyStopsChoices => ({ mode, chargeGbp });
export const sameJourneyStopsChoices = (a: JourneyStopsChoices, b: JourneyStopsChoices) => a.mode === b.mode && a.chargeGbp === b.chargeGbp;
/** The settings as the server states them, or null when it doesn't. Never guessed as "Off". */
const stated = (raw: unknown) => (readJourneyStopsChoices(raw) ? parseJourneyStopsSettings(raw) : null);

export async function fetchJourneyStops(ownerKey: string): Promise<JourneyStopsReport> {
  const reply = await readOwnerPanel(ownerPanelUrl(ROUTE), ownerPanelHeaders(ownerKey));
  const settings = reply.status === 200 ? stated(reply.payload?.settings) : null;
  if (!settings) throw new Error(ownerPanelReadProblem(reply));
  const { customerReady, audit } = reply.payload as unknown as Partial<JourneyStopsReport>;
  return { settings, customerReady: customerReady === true, audit: Array.isArray(audit) ? audit : [] };
}

export function saveJourneyStops(ownerKey: string, shown: JourneyStopsSettings, choices: JourneyStopsChoices, onChecking?: () => void): Promise<OwnerPanelSave<JourneyStopsReport>> {
  const sent = choicesOf(choices);
  return saveOwnerPanelSettings<JourneyStopsSettings, JourneyStopsReport>({
    read: () => fetchJourneyStops(ownerKey),
    behind: (saved) => ownerPanelReadingIsBehind(saved.updatedAt, shown.updatedAt),
    changedElsewhere: (saved) => !sameJourneyStopsChoices(saved, shown),
    send: () => sendOwnerPanelSave(ownerPanelUrl(ROUTE), ownerPanelHeaders(ownerKey), { settings: sent }),
    confirmed: (payload) => {
      const saved = payload.ok === true ? stated(payload.settings) : null;
      return saved && sameJourneyStopsChoices(saved, sent) ? saved : null;
    },
    savedMessage: (payload) => (typeof payload.change === "string" && payload.change !== "No change" ? `Saved. ${payload.change}` : "Saved."),
    holdsSent: (saved) => sameJourneyStopsChoices(saved, sent),
    onChecking,
  });
}

export type StopsQuoteLeg = { direction: "outbound" | "return"; via: string; miles: number; extraMiles: number; durationMinutes: number; stops: number; extraMilesFareGbp: number; stopChargeGbp: number };
export type StopsQuote = { ok: true; bookable: boolean; amount: number; amountLabel: string; directAmount: number; returnDiscountOnStopsGbp: number; chargePerStopGbp: number; includedMinutesPerStop: number; closed: boolean; legs: StopsQuoteLeg[] };
export type StopsQuoteResult = StopsQuote | { ok: false; message: string; ownerNote?: string };

export type StopsQuoteRequest = {
  pickupAddress: string; pickupPlaceId: string; dropoffAddress: string; dropoffPlaceId: string;
  returnJourney: boolean; outboundDate: string; outboundTime: string; returnDate: string; returnTime: string;
  passengers: number; suitcases: number; vehicleType: string;
  stops: { outbound: JourneyStop[]; return: JourneyStop[] };
};

const NO_ANSWER = "We couldn't get a price just now. Please try again in a moment.";
export async function fetchQuoteWithStops(ownerKey: string, body: StopsQuoteRequest): Promise<StopsQuoteResult> {
  try {
    return await withRequestDeadline(async (signal) => {
      const response = await fetch([resolveWorkerBaseUrl(), "quote", "with-stops"].join("/"), { method: "POST", headers: ownerPanelHeaders(ownerKey), body: JSON.stringify(body), signal });
      const payload = (await response.json().catch(() => null)) as (Partial<StopsQuote> & { message?: unknown; ownerNote?: unknown }) | null;
      if (response.ok && payload?.ok === true && typeof payload.amount === "number" && Array.isArray(payload.legs)) return payload as StopsQuote;
      return { ok: false, message: typeof payload?.message === "string" ? payload.message : NO_ANSWER, ...(typeof payload?.ownerNote === "string" ? { ownerNote: payload.ownerNote } : {}) };
    }, 20_000);
  } catch {
    return { ok: false, message: NO_ANSWER };
  }
}
