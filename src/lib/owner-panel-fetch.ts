/**
 * WhatsApp Message Centre settings panels on the Owner Dashboard: the address they ask, and how
 * reading and saving behave when the server is slow, silent or unsure.
 *
 * 29 Dec 2026: Fare explanation, Picture cards and Save our details stayed locked on the published
 * site. Each kept its address in a constant ("/owner/whatsapp-centre/…"). The publishing step
 * (scripts/fix-github-pages-paths.mjs) rewrites ="/owner/ in every built script to a relative path, so
 * the browser was handed "https://…workers.dev../../../owner/…", refused it, and never sent a request.
 * Previews and unit tests don't run that step. scripts/check-owner-panel-published-paths.ts now does.
 */
import { withRequestDeadline } from "@/lib/request-deadline";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";

/**
 * The Worker address of a Message Centre route: ownerPanelUrl("picture-cards", "preview").
 *
 * Joined from its parts each time it is needed. Never hold a path that starts with /owner/ (or
 * /driver/, /track/, /terms/, /contact/, /tours/) in a constant or compare against one in a script
 * that asks the Worker: once built, the publishing step rewrites it.
 */
export function ownerPanelUrl(...route: string[]): string {
  return [resolveWorkerBaseUrl(), "owner", "whatsapp-centre", ...route].join("/");
}

export function ownerPanelHeaders(ownerKey: string): HeadersInit {
  return { Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() };
}

/** A read changes nothing, so it is safe to ask again: up to three more times. Never used for a save. */
export const OWNER_PANEL_RETRY_DELAYS_MS = [600, 1500, 3000];
/** No single request may hang a panel: left alone, Safari waits about a minute. */
export const OWNER_PANEL_REQUEST_LIMIT_MS = 8000;
/** The whole read, retries included. After this the panel says so and offers Try again. */
export const OWNER_PANEL_READ_LIMIT_MS = 20000;
export const OWNER_PANEL_SAVE_LIMIT_MS = 15000;

/** Why a read failed. These say only what happened: whether anything changed depends on what came before. */
export const OWNER_PANEL_UNREACHABLE = "Can't reach the server right now.";
export const OWNER_PANEL_KEY_REFUSED = "The server didn't accept your owner key. Sign out and sign in again.";
export const OWNER_PANEL_BEHIND = "The server hasn't caught up with your last change yet. Try again in a moment.";

export const OWNER_PANEL_CHANGED_ELSEWHERE =
  "Not saved. These settings were changed somewhere else since this page loaded. They're shown now. Make your change again if you still want it.";
export const OWNER_PANEL_CHECKING = "Checking what was saved…";
export const OWNER_PANEL_SAVED_ON_CHECK = "Saved. The reply didn't arrive, so this was confirmed by reading the saved settings.";
export const OWNER_PANEL_SAVE_NOT_SHOWN =
  "That change got no clear reply from the server. These are the settings saved now. If your change isn't shown, make it again.";
export const OWNER_PANEL_SAVE_UNKNOWN =
  "No reply from the server, so it isn't known whether that change was saved. The switches stay locked until the saved settings have been read.";

/** What the server answered. `payload` is null unless the body was a JSON object. */
export type OwnerPanelReply = { status: number; payload: Record<string, unknown> | null };

const BRIEFLY_UNAVAILABLE = [500, 502, 503, 504];
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One request, body included, inside a time limit. Rejects when no usable reply came in time. */
function ask(url: string, init: RequestInit, limitMs: number): Promise<OwnerPanelReply> {
  return withRequestDeadline(async (signal) => {
    const response = await fetch(url, { ...init, signal });
    const body = (await response.json().catch(() => null)) as unknown;
    return {
      status: response.status,
      payload: body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null,
    };
  }, limitMs);
}

/**
 * Reads a panel's settings. Each request has a time limit, and so does the whole read. Returns the
 * server's own answer, whatever it is; throws OWNER_PANEL_UNREACHABLE when none came.
 */
export async function readOwnerPanel(url: string, headers: HeadersInit): Promise<OwnerPanelReply> {
  const end = Date.now() + OWNER_PANEL_READ_LIMIT_MS;
  for (let attempt = 0; ; attempt += 1) {
    let reply: OwnerPanelReply | null = null;
    const left = end - Date.now();
    if (left > 0) {
      try {
        reply = await ask(url, { method: "GET", headers, cache: "no-store" }, Math.min(OWNER_PANEL_REQUEST_LIMIT_MS, left));
      } catch {
        // No usable reply to this request.
      }
    }
    // The server's own answer stands, unless it is one that says it is briefly unavailable.
    if (reply && !BRIEFLY_UNAVAILABLE.includes(reply.status)) return reply;
    const delay = OWNER_PANEL_RETRY_DELAYS_MS[attempt];
    if (delay === undefined || end - Date.now() <= delay) {
      if (reply) return reply;
      throw new Error(OWNER_PANEL_UNREACHABLE);
    }
    await wait(delay);
  }
}

/** Why a read could not be used, in the owner's words. */
export function ownerPanelReadProblem(reply: OwnerPanelReply): string {
  if (reply.status === 401 || reply.status === 403) return OWNER_PANEL_KEY_REFUSED;
  if (reply.status >= 500) return `The server has a problem right now (${reply.status}).`;
  return `The server's reply couldn't be used (${reply.status}).`;
}

/** Sends a save once. Null when no reply came in time: it may or may not have been stored. */
export async function sendOwnerPanelSave(url: string, headers: HeadersInit, body: unknown): Promise<OwnerPanelReply | null> {
  try {
    return await ask(url, { method: "POST", headers, body: JSON.stringify(body) }, OWNER_PANEL_SAVE_LIMIT_MS);
  } catch {
    return null;
  }
}

/**
 * A reading stamped earlier than one this page has already seen is simply behind: the Worker's store
 * can take up to a minute to agree with itself everywhere. Such a reading is never shown as current,
 * and never taken as proof that someone changed the settings elsewhere.
 */
export function ownerPanelReadingIsBehind(readAt: string | null | undefined, seenAt: string | null | undefined): boolean {
  if (typeof seenAt !== "string") return false;
  return typeof readAt === "string" ? readAt < seenAt : true;
}

export type OwnerPanelSave<Report> =
  /** Confirmed by the server's reply, or by reading the saved settings back. `report` holds them. */
  | { outcome: "saved"; report: Report; message: string }
  /** Nothing was stored: the settings could not be read first, or the server refused the change. The message starts "Not saved". */
  | { outcome: "not_saved"; message: string }
  /** The saved settings, in `report`, are not what this page was showing or sent. */
  | { outcome: "showing_saved"; report: Report; message: string }
  /** No clear reply, and no current reading of the saved settings: it is not known what is saved. */
  | { outcome: "unknown"; message: string };

/** The server said no before storing anything. "Try later" answers are not counted: those are checked by reading. */
const refused = (status: number) => status >= 400 && status < 500 && ![408, 425, 429].includes(status);

/**
 * Saves a panel's settings without guessing.
 *
 * 1. Reads the saved settings first: a change made on an out-of-date page is not sent.
 * 2. Sends the save once. It is never sent again by itself.
 * 3. Reports "saved" only when the server's reply shows the values sent are stored, or when reading
 *    them back does. After any unclear outcome (no reply, a server error, a reply that doesn't
 *    confirm) the saved settings are read back and become what the page shows. If they can't be read,
 *    or the reading is behind what the page had already seen, the outcome is "unknown".
 */
export async function saveOwnerPanelSettings<Settings, Report extends { settings: Settings }>(steps: {
  /** Reads the saved settings. Throws with words for the owner. */
  read: () => Promise<Report>;
  /** This reading is older than one the page has already seen (ownerPanelReadingIsBehind). */
  behind: (saved: Settings) => boolean;
  /** The server holds something other than the page was showing when the change was made. */
  changedElsewhere: (saved: Settings) => boolean;
  /** Sends the save, once. */
  send: () => Promise<OwnerPanelReply | null>;
  /** The settings the reply states, when they are the values sent. Otherwise null. */
  confirmed: (payload: Record<string, unknown>) => Settings | null;
  /** Words for a save the reply confirmed. */
  savedMessage: (payload: Record<string, unknown>) => string;
  /** These saved settings are the values sent. */
  holdsSent: (saved: Settings) => boolean;
  /** The reply was unclear and the saved settings are about to be read back. */
  onChecking?: () => void;
}): Promise<OwnerPanelSave<Report>> {
  let before: Report;
  try {
    before = await steps.read();
  } catch (error) {
    return { outcome: "not_saved", message: `Not saved. ${error instanceof Error ? error.message : OWNER_PANEL_UNREACHABLE}` };
  }
  // A reading that is merely behind says nothing about a change elsewhere: the page knows better, and goes on.
  if (!steps.behind(before.settings) && steps.changedElsewhere(before.settings)) {
    return { outcome: "showing_saved", report: before, message: OWNER_PANEL_CHANGED_ELSEWHERE };
  }

  const reply = await steps.send();
  const confirmed = reply && reply.status >= 200 && reply.status < 300 && reply.payload ? steps.confirmed(reply.payload) : null;
  if (reply?.payload && confirmed !== null) {
    // The list of changes is refreshed if it can be. A reading that doesn't yet show the save is left aside.
    const after = await steps.read().catch(() => null);
    return { outcome: "saved", report: after && steps.holdsSent(after.settings) ? after : { ...before, settings: confirmed }, message: steps.savedMessage(reply.payload) };
  }
  if (reply && refused(reply.status)) {
    if (reply.status === 401 || reply.status === 403) return { outcome: "not_saved", message: `Not saved. ${OWNER_PANEL_KEY_REFUSED}` };
    const why = typeof reply.payload?.error === "string" && reply.payload.error.trim() ? reply.payload.error.trim().replace(/\.$/, "") : `the server refused the change (${reply.status})`;
    return { outcome: "not_saved", message: `Not saved: ${why}.` };
  }

  steps.onChecking?.();
  try {
    const after = await steps.read();
    if (steps.holdsSent(after.settings)) return { outcome: "saved", report: after, message: OWNER_PANEL_SAVED_ON_CHECK };
    // Not the values sent. If the reading is current, that is what is saved. If it is behind, nothing is known.
    return steps.behind(after.settings) ? { outcome: "unknown", message: OWNER_PANEL_SAVE_UNKNOWN } : { outcome: "showing_saved", report: after, message: OWNER_PANEL_SAVE_NOT_SHOWN };
  } catch {
    return { outcome: "unknown", message: OWNER_PANEL_SAVE_UNKNOWN };
  }
}
