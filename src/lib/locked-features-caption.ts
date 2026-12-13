import type { SmartOpsConfig } from "../../shared/smart-ops-config";

/**
 * Owner Dashboard, Smart Availability panel: says which of the locked features are on and which
 * are off, read from the saved switches. Never fixed wording: the caption used to say that
 * features which were live "stay OFF".
 */
export function lockedFeaturesCaption(flags: SmartOpsConfig["flags"]): string {
  const features: Array<[boolean, string]> = [
    [Boolean(flags.smartAvailability), "Smart Availability"],
    [Boolean(flags.alternativeTimeSuggestions), "Alternative Times"],
    [Boolean(flags.smartReturnPricing), "Smart Return"],
    [Boolean(flags.returnCorridorMatching), "corridor matching"],
    [Boolean(flags.backupDriverCapacity), "backup capacity"],
    [Boolean(flags.shadowMode), "Shadow test mode"],
  ];
  const on = features.filter(([active]) => active).map(([, label]) => label);
  const off = features.filter(([active]) => !active).map(([, label]) => label);
  return [on.length ? `On: ${on.join(", ")}.` : "", off.length ? `Off: ${off.join(", ")}.` : ""].filter(Boolean).join(" ");
}
