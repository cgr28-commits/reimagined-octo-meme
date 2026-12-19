/**
 * Phone receptionist address guards (owner, 14 Dec 2026).
 *
 * - A bare "Dublin" is always asked as "Dublin Airport or Dublin city centre?" — never a
 *   Google list (that read out "Dublin Zoo" to a live caller).
 * - A caller's house number is never swapped for another one, and a full postcode the
 *   caller gave is never swapped for a different postcode.
 * - When the caller's street isn't found but their postcode is, we may offer the street in
 *   that postcode that sounds like what they said, keeping THEIR house number, and only
 *   after they confirm it.
 *
 * Pure helpers only: no Google calls, no pricing.
 */

import type { AddressSuggestion } from "./google-places";

/** A bare Dublin with no airport / street / venue — e.g. "Dublin", "Dublin please", "to Dublin". */
export function isBareDublinQuery(query: string): boolean {
  const cleaned = query
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .replace(/\b(to|in|from|please|the|city|ireland|republic|of|co|county|just)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned === "dublin";
}

export const BARE_DUBLIN_SAY = "Is that Dublin Airport or Dublin city centre?";
export const DUBLIN_CITY_CENTRE_ASK = "Whereabouts in Dublin city centre — the hotel or street name?";

/** Full UK postcode (e.g. "BT67 9ZZ") in canonical form, or null. */
export function extractFullUkPostcode(query: string): string | null {
  const m = query.toUpperCase().match(/\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/);
  return m ? `${m[1]} ${m[2]}` : null;
}

function compactPostcode(value: string): string {
  return value.replace(/\s+/g, "").toUpperCase();
}

/** Every full UK postcode written in a label, compacted ("BT679ZZ"). */
export function postcodesIn(label: string): string[] {
  const out: string[] = [];
  const re = /\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(label))) out.push(`${m[1]}${m[2]}`.toUpperCase());
  return out;
}

/** House number the caller said first ("26 Brookvale Manor" → "26"; "No. 4a Main St" → "4A"). */
export function extractCallerHouseNumber(query: string): string | null {
  const m = query.trim().match(/^(?:no\.?\s*|number\s+)?(\d{1,4}[a-z]?)\b(?!\s*(?:st|nd|rd|th)\b)\s*,?\s+(?=[a-z])/i);
  return m ? m[1]!.toUpperCase() : null;
}

/** Leading house number of a suggestion label ("7 Brookvale Manor, …" → "7"). */
export function leadingHouseNumber(label: string): string | null {
  const m = label.trim().match(/^(\d{1,4}[a-z]?)\b/i);
  return m ? m[1]!.toUpperCase() : null;
}

/** Drop suggestions that would change the caller's house number or postcode. */
export function keepCallerHouseAndPostcode(
  suggestions: AddressSuggestion[],
  houseNumber: string | null,
  postcode: string | null,
): AddressSuggestion[] {
  const want = postcode ? compactPostcode(postcode) : null;
  return suggestions.filter((s) => {
    const label = `${s.label ?? ""}`;
    if (houseNumber) {
      const n = leadingHouseNumber(s.mainText || label);
      if (n && n !== houseNumber) return false;
    }
    if (want) {
      const codes = postcodesIn(`${label} ${s.secondaryText ?? ""}`);
      if (codes.length && !codes.includes(want)) return false;
    }
    return true;
  });
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

function words(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * How closely a street name sounds like the caller's words (0–1). Compares the street's
 * words with the same number of consecutive spoken words, so "Brookdown Manor" ≈ "Brookvale Manor".
 */
/** "Upper O'Connell Street" and "O'Connell Street Upper" are the same street. */
function directionLast(list: string[]): string[] {
  const dir = list.filter((w) => /^(upper|lower|north|south|east|west)$/.test(w));
  return [...list.filter((w) => !dir.includes(w)), ...dir];
}

export function streetSoundsLike(spoken: string, street: string): number {
  const s = directionLast(words(spoken));
  const t = directionLast(words(street));
  if (!s.length || !t.length) return 0;
  let best = 0;
  for (let i = 0; i + t.length <= s.length; i++) {
    let total = 0;
    for (let k = 0; k < t.length; k++) {
      const a = s[i + k]!;
      const b = t[k]!;
      const sim = 1 - levenshtein(a, b) / Math.max(a.length, b.length);
      // First letters must agree — stops "Manor" matching "Major".
      total += a[0] === b[0] ? sim : 0;
    }
    best = Math.max(best, total / t.length);
  }
  return best;
}

const STREET_WORDS =
  /\b(manor|road|rd|street|st|avenue|ave|lane|drive|park|close|court|crescent|way|gardens|grove|view|hill|place|terrace|green|walk|meadows?|heights|square|brae|rise|glen|wood|vale|mews|row|parade|lodge|demesne|lawns?|grange|chase|link|loanen|loney)\b/i;
const NOT_STREET = /\b(post office|church|school|hotel|shop|centre|center|hall|station|airport)\b/i;
const POSTCODE_ONLY = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i;

/**
 * Street names a suggestion could mean, best first. Handles both Google shapes:
 * "7 Brookvale Manor" + "Aghalee, Craigavon" and the postcode-premise shape
 * "26 BT67 9ZZ" + "Brookvale Manor, Aghalee, Craigavon" (live, 14 Dec 2026).
 */
export function streetNamesOf(s: AddressSuggestion): string[] {
  const out: string[] = [];
  const main = String(s.mainText || s.label.split(",")[0] || "").trim();
  const numbered = /^\d{1,4}[a-z]?\s+/i.test(main);
  const rest = main.replace(/^\d{1,4}[a-z]?\s+/i, "").trim();
  // A main line carrying a postcode is Google's postcode-premise shape: it echoes what was typed
  // ("Brookdown Manor BT67 9ZZ"), so it is never trusted as a street name.
  const echoesQuery = /[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i.test(rest);
  if (rest && !echoesQuery && (numbered || (STREET_WORDS.test(rest) && !NOT_STREET.test(rest)))) out.push(rest);
  const secondary = String(s.secondaryText || s.label.split(",").slice(1).join(",")).split(",");
  for (const part of secondary.map((p) => p.trim()).filter(Boolean)) {
    const cleaned = part.replace(/\s*[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i, "").trim();
    if (cleaned && STREET_WORDS.test(cleaned) && !NOT_STREET.test(cleaned) && !out.includes(cleaned)) out.push(cleaned);
  }
  return out;
}

/** Street name of a suggestion ("7 Brookvale Manor" → "Brookvale Manor"), or null for non-streets. */
export function streetNameOf(s: AddressSuggestion): string | null {
  return streetNamesOf(s)[0] ?? null;
}

/** The street name in a suggestion that sounds most like the caller's words, with its score. */
export function closestStreetOf(s: AddressSuggestion, spoken: string): { street: string; score: number } | null {
  let best: { street: string; score: number } | null = null;
  for (const street of streetNamesOf(s)) {
    const score = streetSoundsLike(spoken, street);
    if (!best || score > best.score) best = { street, score };
  }
  return best;
}

/** Locality line after the street, without the country ("Aghalee, Craigavon BT67 9ZZ"). */
export function areaOf(s: AddressSuggestion): string {
  const secondary = String(s.secondaryText || s.label.split(",").slice(1).join(",")).trim();
  return secondary
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p && !/^(UK|United Kingdom|Ireland)$/i.test(p))
    .join(", ");
}

export type HouseStreetMatch = {
  street: string;
  area: string;
  base: AddressSuggestion;
  score: number;
};

/** Best street inside the caller's postcode that sounds like what they said. */
export function bestStreetInPostcode(
  spoken: string,
  suggestions: AddressSuggestion[],
  postcode: string,
  minScore = 0.6,
): HouseStreetMatch | null {
  const want = compactPostcode(postcode);
  let best: HouseStreetMatch | null = null;
  for (const s of suggestions) {
    if (!postcodesIn(`${s.label} ${s.secondaryText ?? ""}`).includes(want)) continue;
    const found = closestStreetOf(s, spoken);
    if (!found) continue;
    if (found.score >= minScore && (!best || found.score > best.score)) best = { street: found.street, area: areaAfterStreet(s, found.street), base: s, score: found.score };
  }
  return best;
}

/**
 * Place IDs that carry the caller's own house number on top of a nearby Google place in the
 * same street and postcode ("hn|26|<googlePlaceId>"). Pricing uses the base place; every label
 * shows the caller's number.
 */
const HN_PREFIX = "hn|";

export function houseNumberPlaceId(houseNumber: string, basePlaceId: string): string {
  return `${HN_PREFIX}${houseNumber}|${basePlaceId}`;
}

export function parseHouseNumberPlaceId(placeId: string): { houseNumber: string; basePlaceId: string } | null {
  if (!placeId.startsWith(HN_PREFIX)) return null;
  const rest = placeId.slice(HN_PREFIX.length);
  const bar = rest.indexOf("|");
  if (bar <= 0) return null;
  const houseNumber = rest.slice(0, bar).trim().toUpperCase();
  const basePlaceId = rest.slice(bar + 1).trim();
  if (!/^\d{1,4}[A-Z]?$/.test(houseNumber) || !basePlaceId) return null;
  return { houseNumber, basePlaceId };
}

/** Put the caller's house number on a label, replacing any other leading number. */
export function withCallerHouseNumber(label: string, houseNumber: string): string {
  const trimmed = label.trim();
  if (/^\d{1,4}[a-z]?\b/i.test(trimmed)) return trimmed.replace(/^\d{1,4}[a-z]?\b/i, houseNumber);
  return `${houseNumber} ${trimmed}`;
}

/** The caller's street words with the house number and postcode taken out. */
export function spokenStreetWords(query: string, postcode: string | null): string {
  let out = query;
  if (postcode) out = out.replace(new RegExp(postcode.replace(/\s+/g, "\\s*"), "i"), " ");
  return out
    .replace(/^\s*(?:no\.?\s*|number\s+)?\d{1,4}[a-z]?\b/i, " ")
    .replace(/,+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** A suggestion is the caller's own house: same number, same postcode, street sounds the same. */
export function isCallersHouse(s: AddressSuggestion, houseNumber: string, postcode: string, spoken: string): boolean {
  if (leadingHouseNumber(s.mainText || s.label) !== houseNumber) return false;
  if (!postcodesIn(`${s.label} ${s.secondaryText ?? ""}`).includes(compactPostcode(postcode))) return false;
  const found = closestStreetOf(s, spoken);
  return Boolean(found) && found!.score >= 0.6;
}

/** Locality after the street ("Aghalee, Craigavon"), dropping the street and any postcode-only part. */
export function areaAfterStreet(s: AddressSuggestion, street: string): string {
  return areaOf(s)
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p && p !== street && !POSTCODE_ONLY.test(p))
    .join(", ");
}
