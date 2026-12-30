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
import {
  PICTURE_CARD_KINDS,
  parsePictureCardSettings,
  type PictureCardKind,
  type PictureCardSettings,
} from "../../shared/whatsapp-picture-cards";

export type PictureCardsReport = {
  settings: PictureCardSettings;
  kinds: { kind: PictureCardKind; label: string; urgent: boolean }[];
  ownerReady: boolean;
  runnerReady: boolean;
  audit: { at: string; change: string }[];
};
/** What the panel sends: the mode, and which messages carry a card (a message not listed is on). */
export type PictureCardChoices = Pick<PictureCardSettings, "mode" | "kinds">;

const ROUTE = "picture-cards";

export function samePictureCardChoices(a: PictureCardChoices, b: PictureCardChoices): boolean {
  return a.mode === b.mode && PICTURE_CARD_KINDS.every((kind) => (a.kinds[kind] !== false) === (b.kinds[kind] !== false));
}

/**
 * The settings as the server states them, or null when its reply doesn't. The shared parser reads
 * anything unclear as "off", which is right for sending but would let this page show "Off" for a
 * reply it could not read.
 */
function statedSettings(raw: unknown): PictureCardSettings | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as { mode?: unknown; kinds?: unknown };
  const complete = (value.mode === "off" || value.mode === "owner" || value.mode === "on") && Boolean(value.kinds) && typeof value.kinds === "object" && !Array.isArray(value.kinds);
  return complete ? parsePictureCardSettings(value) : null;
}

export async function fetchPictureCards(ownerKey: string): Promise<PictureCardsReport> {
  const reply = await readOwnerPanel(ownerPanelUrl(ROUTE), ownerPanelHeaders(ownerKey));
  const settings = reply.status === 200 ? statedSettings(reply.payload?.settings) : null;
  if (!settings) throw new Error(ownerPanelReadProblem(reply));
  return {
    settings,
    kinds: Array.isArray(reply.payload?.kinds) ? (reply.payload.kinds as PictureCardsReport["kinds"]) : [],
    ownerReady: reply.payload?.ownerReady === true,
    runnerReady: reply.payload?.runnerReady === true,
    audit: Array.isArray(reply.payload?.audit) ? (reply.payload.audit as PictureCardsReport["audit"]) : [],
  };
}

/**
 * Saves the mode and the per-message switches. `shown` is what the page was showing when the change
 * was made: if the server holds something else, nothing is sent. See saveOwnerPanelSettings.
 */
export function savePictureCards(
  ownerKey: string,
  shown: PictureCardSettings,
  choices: PictureCardChoices,
  onChecking?: () => void,
): Promise<OwnerPanelSave<PictureCardsReport>> {
  const sent: PictureCardChoices = { mode: choices.mode, kinds: choices.kinds };
  return saveOwnerPanelSettings<PictureCardSettings, PictureCardsReport>({
    read: () => fetchPictureCards(ownerKey),
    behind: (saved) => ownerPanelReadingIsBehind(saved.updatedAt, shown.updatedAt),
    changedElsewhere: (saved) => !samePictureCardChoices(saved, shown),
    send: () => sendOwnerPanelSave(ownerPanelUrl(ROUTE), ownerPanelHeaders(ownerKey), { settings: sent }),
    confirmed: (payload) => {
      const saved = payload.ok === true ? statedSettings(payload.settings) : null;
      return saved !== null && samePictureCardChoices(saved, sent) ? saved : null;
    },
    savedMessage: (payload) => (typeof payload.change === "string" && payload.change && payload.change !== "No change" ? `Saved. ${payload.change}` : "Saved."),
    holdsSent: (saved) => samePictureCardChoices(saved, sent),
    onChecking,
  });
}

/** A picture with a made-up booking, as an object URL for an <img>. */
export async function fetchPictureCardPreview(ownerKey: string, kind: PictureCardKind): Promise<string> {
  const response = await fetch(ownerPanelUrl(ROUTE, "preview"), { method: "POST", headers: ownerPanelHeaders(ownerKey), body: JSON.stringify({ kind }) });
  if (!response.ok || !response.headers.get("Content-Type")?.includes("image/png")) throw new Error("Preview not available right now.");
  return URL.createObjectURL(await response.blob());
}
