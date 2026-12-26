/**
 * Where Belfast airport pickups are collected, for the messages the Worker builds.
 *
 * Owner, 25 Dec 2026: "All collections now are from the paid locations not long stay".
 *
 * The owner's dashboard switch "Always include Belfast airport access charges" says whether the
 * free Long Stay area is in use. It is read when a message is built, so a booking made earlier
 * with the free option is told the paid pickup area for as long as the switch is on, and Long Stay
 * again if the owner turns it off. The rule itself is belfastCollectionOption in
 * shared/terminal-access-config.ts; what a booking stores and what was paid never change.
 */
import { isTerminalAccessAlwaysIncluded } from "../shared/terminal-access-config";
import { getOwnerPricingSettings } from "./owner-pricing-store";

/**
 * The switch as it stands now. Off when there is no store, nothing has been saved or the settings
 * cannot be read: every message then follows the stored booking, exactly as before this rule.
 */
export async function belfastTerminalAccessAlwaysIncluded(
  store: KVNamespace | null | undefined,
): Promise<boolean> {
  if (!store) return false;
  try {
    return isTerminalAccessAlwaysIncluded((await getOwnerPricingSettings(store)).terminalAccess);
  } catch {
    return false;
  }
}
