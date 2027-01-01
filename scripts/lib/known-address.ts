/**
 * Makes the Worker know an address the way it does in use: by looking it up itself. The answer comes from here, not
 * from Google. For tests that price with a route from the browser, which needs both ends already known (#1451).
 */
import { geocodeAddress } from "../../workers/addresses/shared/google-places";

export async function knownToTheServer(...addresses: string[]): Promise<void> {
  const before = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ places: [{ location: { latitude: 54.597, longitude: -5.93 } }] })) as typeof fetch;
  try { for (const address of addresses) await geocodeAddress("test", address); } finally { globalThis.fetch = before; }
}
