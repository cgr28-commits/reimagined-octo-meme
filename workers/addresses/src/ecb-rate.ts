/**
 * The European Central Bank's euro reference rate for the pound, for the Irish meter illustration (#1427).
 *
 * Kept in storage by the hourly job and only while the owner's Irish switch is on, so no quotation ever
 * waits for it or makes an outside request. The feed is public, free and needs no key. A failure leaves
 * the last rate in place; once that is too old, no pound figure is shown (usableEurGbpRate).
 */
import { usableEurGbpRate, type EurGbpRate } from "../shared/irish-taxi-meter";
import { FARE_EXPLANATION_SETTINGS_KEY, parseFareExplanationSettings } from "../shared/fare-explanation-settings";

export const EUR_GBP_RATE_KEY = "fare-explanation:eur-gbp";
export const ECB_DAILY_RATES_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";
/** At most eight requests a day, whatever the hourly job does. */
const CHECK_EVERY_MS = 3 * 60 * 60_000 - 5 * 60_000;

/** One date and one pound rate, exactly once each, or nothing. */
export function parseEcbDailyRates(xml: string): EurGbpRate | null {
  const dates = [...xml.matchAll(/<Cube\s+time=['"](\d{4}-\d{2}-\d{2})['"]/g)];
  const rates = [...xml.matchAll(/<Cube\s+currency=['"]GBP['"]\s+rate=['"](\d+\.\d+)['"]/g)];
  return dates.length === 1 && rates.length === 1 ? { date: dates[0]![1]!, gbpPerEur: Number(rates[0]![1]) } : null;
}

export async function readEurGbpRate(store: KVNamespace, now: Date = new Date(Date.now())): Promise<EurGbpRate | null> {
  return usableEurGbpRate(await store.get(EUR_GBP_RATE_KEY, "json").catch(() => null), now);
}

export type EcbRefresh = "off" | "recent" | "stored" | "unchanged" | "failed";

/** Hourly job. Never throws. */
export async function refreshEurGbpRate(store: KVNamespace, now: Date, fetchImpl: typeof fetch = fetch): Promise<EcbRefresh> {
  try {
    if (parseFareExplanationSettings(await store.get(FARE_EXPLANATION_SETTINGS_KEY, "json")).irish === "off") return "off";
    const held = (await store.get(EUR_GBP_RATE_KEY, "json")) as (Partial<EurGbpRate> & { checkedAt?: string }) | null;
    const since = now.getTime() - Date.parse(held?.checkedAt ?? "");
    if (since >= 0 && since < CHECK_EVERY_MS) return "recent";
    let found: EurGbpRate | null = null;
    try {
      const response = await fetchImpl(ECB_DAILY_RATES_URL, { headers: { Accept: "application/xml" }, signal: AbortSignal.timeout(8_000) });
      const xml = response.ok ? await response.text() : "";
      found = xml.length < 100_000 ? usableEurGbpRate(parseEcbDailyRates(xml), now) : null;
    } catch {
      found = null;
    }
    // An older day than the one held is never written over it.
    const newer = found && !(held?.date && held.date > found.date) ? found : null;
    await store.put(EUR_GBP_RATE_KEY, JSON.stringify({ ...(held ?? {}), ...(newer ?? {}), checkedAt: now.toISOString() }));
    if (!found) return "failed";
    return newer && newer.date !== held?.date ? "stored" : "unchanged";
  } catch {
    return "failed";
  }
}
