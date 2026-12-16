/** What the owner's page may see. Kept free of Worker types so a web page can import it. */
import type { GlassesSettings } from "../src/core/settings";
export type Audit = { at: number; what: string };
export type Counters = { refreshes: number; journeyReads: number; moneyReads: number; storeReads: number; since: number };
export type OwnerState = {
  settings: GlassesSettings;
  devices: { id: string; label: string; wearer: string; role: string; pairedAt: number; lastSeenAt: number; revoked: boolean }[];
  drivers: { key: string; name: string }[];
  counters: Counters;
  audit: Audit[];
};
