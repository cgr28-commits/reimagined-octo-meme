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

/** Full UK postcode (e.g. "BT67 0LU") in canonical form, or null. */
export function extractFullUkPostcode(query: string): string | null {
  const m = query.toUpperCase().match(/\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/);
  return m ? `${m[1]} ${m[2]}` : null;
}

function compactPostcode(value: string): string {
  return value.replace(/\s+/g, "").toUpperCase();
}

/** Every full UK postcode written in a label, compacted ("BT670LU"). */
export function postcodesIn(label: string): string[] {
  const out: string[] = [];
  const re = /\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(label))) out.push(`${m[1]}${m[2]}`.toUpperCase());
  return out;
}

/** House number the caller said first ("26 Lockvale Manor" → "26"; "No. 4a Main St" → "4A"). */
export function extractCallerHouseNumber(query: string): string | null {
  const m = query.trim().match(/^(?:no\.?\s*|number\s+)?(\d{1,4}[a-z]?)\b(?!\s*(?:st|nd|rd|th)\b)\s*,?\s+(?=[a-z])/i);
  return m ? m[1]!.toUpperCase() : null;
}

/** Leading house number of a suggestion label ("7 Lockvale Manor, …" → "7"). */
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
 * words with the same number of consecutive spoken words, so "Lockdown Manor" ≈ "Lockvale Manor".
 */
export function streetSoundsLike(spoken: string, street: string): number {
  const s = words(spoken);
  const t = words(street);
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
  /\b(manor|road|rd|street|st|avenue|ave|lane|drive|park|close|court|crescent|way|gardens|grove|view|hill|place|terrace|green|walk|meadows?|heights|square|brae|rise|glen|wood|vale|mews|row)\b/i;
const NOT_A_STREET = /\b(post office|church|school|hotel|shop|centre|center|hall|station|airport)\b/i;
const looksLikeStreet = (text: string) => STREET_WORDS.test(text) && !NOT_A_STREET.test(text);

/**
 * Google often answers a bare postcode with the postcode first and the street after it
 * ("BT67 0LU" / "Lockvale Manor, Aghalee, Craigavon") — live, 14 Dec 2026.
 */
function isPostcodeOnly(text: string): boolean {
  return /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i.test(text.trim());
}

function mainOf(s: AddressSuggestion): string {
  return String(s.mainText || s.label.split(",")[0] || "").trim();
}

function secondaryParts(s: AddressSuggestion): string[] {
  const secondary = String(s.secondaryText || s.label.split(",").slice(1).join(",")).trim();
  return secondary
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p && !/^(UK|United Kingdom|Ireland)$/i.test(p));
}

/** Street name of a suggestion ("7 Lockvale Manor" → "Lockvale Manor"), or null for non-streets. */
export function streetNameOf(s: AddressSuggestion): string | null {
  const main = mainOf(s);
  if (isPostcodeOnly(main)) {
    const first = secondaryParts(s)[0] ?? "";
    return first && looksLikeStreet(first) ? first : null;
  }
  const numbered = /^\d{1,4}[a-z]?\s+/i.test(main);
  const street = main.replace(/^\d{1,4}[a-z]?\s+/i, "").trim();
  if (!street) return null;
  if (numbered) return street;
  return looksLikeStreet(street) ? street : null;
}

/** Locality line after the street, without the country ("Aghalee, Craigavon BT67 0LU"). */
export function areaOf(s: AddressSuggestion): string {
  const parts = secondaryParts(s);
  const main = mainOf(s);
  // "BT67 0LU" / "Lockvale Manor, Aghalee, Craigavon": the street is in the secondary line.
  if (isPostcodeOnly(main)) return [...parts.slice(1), main.toUpperCase()].join(", ").replace(/, ([A-Z]{1,2}\d)/, " $1");
  return parts.join(", ");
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
    const street = streetNameOf(s);
    if (!street) continue;
    const score = streetSoundsLike(spoken, street);
    if (score >= minScore && (!best || score > best.score)) best = { street, area: areaOf(s), base: s, score };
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
  const street = streetNameOf(s);
  return Boolean(street) && streetSoundsLike(spoken, street!) >= 0.6;
}
