/**
 * Reading an Owner Dashboard panel's settings (29 Dec 2026: two panels stayed locked on the owner's
 * iPhone with only "Load failed", Safari's words for a request that got no usable reply).
 *
 * A read changes nothing, so it is safe to ask again: up to three more times over about five seconds.
 * Never used for saving or sending.
 */
export const OWNER_PANEL_RETRY_DELAYS_MS = [600, 1500, 3000];
export const OWNER_PANEL_UNREACHABLE = "Can't reach the server right now. Nothing was changed. Tap Try again.";
/** A save that got no reply may still have been stored, so it does not say that nothing changed. */
export const OWNER_PANEL_SAVE_UNCONFIRMED = "No reply from the server, so the save isn't confirmed. Tap Save again.";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function readOwnerPanel(url: string, headers: HeadersInit, sleep: (ms: number) => Promise<void> = wait): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    const delay = OWNER_PANEL_RETRY_DELAYS_MS[attempt];
    try {
      const response = await fetch(url, { method: "GET", headers, cache: "no-store" });
      // The server's own answer stands, unless it is one that says it is briefly unavailable.
      if (![500, 502, 503, 504].includes(response.status) || delay === undefined) return response;
    } catch {
      if (delay === undefined) throw new Error(OWNER_PANEL_UNREACHABLE);
    }
    await sleep(delay);
  }
}

/** Sends a save once. */
export async function saveOwnerPanel(url: string, headers: HeadersInit, body: unknown): Promise<Response> {
  try {
    return await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  } catch {
    throw new Error(OWNER_PANEL_SAVE_UNCONFIRMED);
  }
}
