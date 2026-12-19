/**
 * Phone address resolver (owner, 14 Dec 2026): general rules for any NI / ROI address a caller
 * speaks, not tuned to one street.
 *
 * Rules:
 * 1. The caller's house number is theirs. A different number is never read out or used; when
 *    only a neighbouring house or the bare street is known, the caller's number is carried on
 *    it ("hn|26|<placeId>") and every label shows their number.
 * 2. A postcode or Eircode the caller gave must match. A result with a different code is never
 *    offered. A town the caller named must match too (spelling slips allowed).
 * 3. Misheard street names are matched by sound only inside the caller's own postcode or town
 *    ("Brookdown Manor, Aghalee" → Brookvale Manor, Aghalee). Never across towns.
 * 4. Nothing is accepted automatically: every result is a question ("Is that …?") that the
 *    caller must answer yes to, and Address Search with that placeId only follows a yes.
 * 5. When nothing passes these rules, the answer is not_found + offerForm (WhatsApp form /
 *    website link), never a list of other people's addresses.
 *
 * Pure logic: the caller supplies `search(query)` (Google / catalogue on the Worker, recorded
 * live results in tests).
 */

import type { AddressSuggestion } from "./google-places";
import {
  extractCallerHouseNumber,
  houseNumberPlaceId,
  leadingHouseNumber,
  streetNamesOf,
  streetSoundsLike,
} from "./voice-address-guards";

export type SpokenCode = { kind: "uk" | "eircode"; value: string; compact: string };

export type SpokenAddress = {
  /** Query to send to the address search (spoken postcode collapsed, "number 26" → "26"). */
  normalized: string;
  houseNumber: string | null;
  /** "Flat 2" / "Apartment 4B" when the caller gave one; kept in front of the address. */
  flat: string | null;
  code: SpokenCode | null;
  /** The caller's street words ("Brookdown Manor"), when they said a street. */
  street: string | null;
  /** The caller's town / area words ("Aghalee"), when they said one. */
  area: string | null;
};

const STREET_TYPE =
  /^(manor|road|rd|street|st|avenue|ave|lane|drive|dr|park|close|court|crescent|cres|way|gardens|gdns|grove|view|hill|place|pl|terrace|green|walk|meadow|meadows|heights|square|sq|brae|rise|glen|wood|vale|mews|row|parade|lodge|demesne|lawn|lawns|grange|chase|link|loanen|loney)$/i;

const FLAT_PREFIX = /^(flat|apartment|apt|unit)\s*([0-9]{1,4}[a-z]?|[a-z])\b\s*,?\s*/i;

/** A suggestion's main line without a "flat 2, " prefix. */
function withoutFlat(main: string): string {
  return main.replace(FLAT_PREFIX, "").trim();
}

const UK_CODE = /\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/i;
const UK_CODE_G = /\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/gi;
// Eircode: routing key (letter + 2 digits, or D6W) + 4-character unique identifier.
const EIRCODE = /\b([AC-FHKNPRTV-Y]\d{2}|D6W)\s*([0-9AC-FHKNPRTV-Y]{4})\b/i;
const EIRCODE_G = /\b([AC-FHKNPRTV-Y]\d{2}|D6W)\s*([0-9AC-FHKNPRTV-Y]{4})\b/gi;

/** "B T 6 7, 9 Z Z" / "bt67 9 z z" → "BT67 9ZZ" (spoken NI postcodes arrive spelled out). */
export function collapseSpokenPostcode(text: string): string {
  return text.replace(/\bB[\s.,-]*T(?:[\s.,-]*[0-9A-Z]){4,5}\b/gi, (match) => {
    const compact = match.replace(/[^0-9A-Z]/gi, "").toUpperCase();
    const m = compact.match(/^(BT\d{1,2})(\d[A-Z]{2})$/);
    return m ? `${m[1]} ${m[2]}` : match;
  });
}

/** "number 26" / "no. 26" / "No 26" → "26". */
function normalizeNumberWords(text: string): string {
  return text.replace(/\b(?:number|no\.?)\s+(\d{1,4}[a-z]?)\b/gi, "$1");
}

export function spokenCodeOf(text: string): SpokenCode | null {
  const uk = text.match(UK_CODE);
  if (uk) return { kind: "uk", value: `${uk[1]!.toUpperCase()} ${uk[2]!.toUpperCase()}`, compact: `${uk[1]}${uk[2]}`.toUpperCase() };
  const eir = text.match(EIRCODE);
  if (eir) return { kind: "eircode", value: `${eir[1]!.toUpperCase()} ${eir[2]!.toUpperCase()}`, compact: `${eir[1]}${eir[2]}`.toUpperCase() };
  return null;
}

/** Every postcode / Eircode written in a suggestion, compacted. */
export function codesIn(s: AddressSuggestion, kind: SpokenCode["kind"]): string[] {
  const text = `${s.label ?? ""} ${s.secondaryText ?? ""} ${s.mainText ?? ""}`;
  const re = kind === "uk" ? UK_CODE_G : EIRCODE_G;
  const out = new Set<string>();
  for (const m of text.matchAll(re)) out.add(`${m[1]}${m[2]}`.toUpperCase());
  return [...out];
}

export function parseSpokenAddress(query: string): SpokenAddress {
  const normalized = normalizeNumberWords(collapseSpokenPostcode(query.replace(/\s+/g, " ").trim()));
  const code = spokenCodeOf(normalized);
  let rest = normalized;
  if (code) rest = rest.replace(code.kind === "uk" ? UK_CODE : EIRCODE, " ");
  rest = rest.replace(/\s+/g, " ").replace(/\s*,\s*/g, ", ").replace(/^[,\s]+|[,\s.]+$/g, "");
  let flat: string | null = null;
  const flatMatch = rest.match(FLAT_PREFIX);
  if (flatMatch) {
    flat = `${flatMatch[1]!.charAt(0).toUpperCase()}${flatMatch[1]!.slice(1).toLowerCase()} ${flatMatch[2]!.toUpperCase()}`;
    rest = rest.slice(flatMatch[0].length);
  }
  const houseNumber = extractCallerHouseNumber(rest);
  if (houseNumber) rest = rest.replace(/^(?:no\.?\s*|number\s+)?\d{1,4}[a-z]?\b\s*,?\s*/i, "");

  // Street = up to the last street-type word; area = what follows. Otherwise split on commas.
  const tokens = rest.split(" ").filter(Boolean);
  let lastStreetWord = -1;
  tokens.forEach((t, i) => {
    if (STREET_TYPE.test(t.replace(/[^a-z]/gi, ""))) lastStreetWord = i;
  });
  let street: string | null = null;
  let area: string | null = null;
  // "Carnmoney Road North", "Malone Road Upper": the direction is part of the street.
  while (
    lastStreetWord >= 0 &&
    lastStreetWord + 1 < tokens.length &&
    /^(north|south|east|west|upper|lower|extension)$/i.test(tokens[lastStreetWord + 1]!.replace(/[^a-z]/gi, "")) &&
    !tokens[lastStreetWord]!.endsWith(",")
  ) {
    lastStreetWord += 1;
  }
  if (lastStreetWord >= 0) {
    street = tokens.slice(0, lastStreetWord + 1).join(" ").replace(/,/g, "").trim() || null;
    area = tokens.slice(lastStreetWord + 1).join(" ").replace(/,/g, " ").replace(/\s+/g, " ").trim() || null;
  } else if (rest.includes(",")) {
    const parts = rest.split(",").map((p) => p.trim()).filter(Boolean);
    street = houseNumber ? parts[0] ?? null : null;
    area = parts.slice(1).join(" ").trim() || null;
  }
  if (area) area = area.replace(/\b(co|county|northern ireland|ireland|uk|please)\b/gi, " ").replace(/\s+/g, " ").trim() || null;
  return { normalized, houseNumber, flat, code, street, area };
}

function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !["the", "and", "road", "street", "county"].includes(w));
}

function similar(a: string, b: string): number {
  if (a === b) return 1;
  if (a[0] !== b[0]) return 0;
  // Levenshtein ratio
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
  return 1 - prev[b.length]! / Math.max(a.length, b.length);
}

/**
 * Royal Mail post towns that Google often shows instead of the village or town a caller names
 * (Portadown → "Craigavon", Glengormley → "Newtownabbey", Comber → "Newtownards").
 */
const POST_TOWN_OF: Record<string, string> = Object.fromEntries(
  Object.entries({
    craigavon: "portadown lurgan moira aghalee waringstown magheralin dollingstown gilford aghagallon donaghcloney tandragee scarva bleary derrymacash",
    newtownabbey: "glengormley jordanstown whiteabbey monkstown mallusk rathcoole carnmoney",
    newtownards: "comber killinchy ballygowan greyabbey kircubbin portaferry ballywalter millisle ballyhalbert",
    crumlin: "glenavy aldergrove",
    larne: "ballygally magheramorne islandmagee",
    ballymena: "ahoghill cullybackey broughshane galgorm kells glenarm",
    antrim: "randalstown toome toomebridge",
    belfast: "dundonald dunmurry finaghy",
    bangor: "groomsport crawfordsburn",
    downpatrick: "ardglass killough strangford",
    newry: "warrenpoint rostrevor hilltown mayobridge bessbrook",
    coleraine: "castlerock articlave",
    lisburn: "lambeg maze",
    carrickfergus: "greenisland whitehead",
    londonderry: "derry",
  }).flatMap(([postTown, places]) => places.split(" ").map((place) => [place, postTown])),
);

/**
 * How well the caller's town fits a suggestion: "strong" when it is (or sounds like) the
 * suggestion's own town / post town, "weak" when it only appears further along
 * ("Crumlin, Antrim and Newtownabbey" for "Antrim"), "none" when it is not there at all.
 */
export function areaFit(s: AddressSuggestion, area: string): "strong" | "weak" | "none" {
  const want = wordsOf(area);
  if (!want.length) return "strong";
  const segments = String(s.secondaryText || s.label.split(",").slice(1).join(","))
    .split(",")
    .map((p) => p.replace(UK_CODE, "").replace(EIRCODE, "").trim())
    .filter((p) => p && !/^(UK|United Kingdom|Ireland|Northern Ireland)$/i.test(p));
  const fits = (seg: string) => {
    const have = wordsOf(seg);
    // A village the caller names may be shown under its post town (Portadown → Craigavon); the
    // reverse (caller names the post town, Google shows a village) is only a weak fit.
    return want.some((w) => have.some((h) => similar(w, h) >= 0.8 || POST_TOWN_OF[w] === h));
  };
  // Street segments (postcode-premise shape) are skipped when finding the town.
  const towns = segments.filter((seg) => !STREET_TYPE.test(seg.split(" ").pop() ?? ""));
  if (towns.length && fits(towns[0]!)) return "strong";
  if (towns.slice(1).some(fits)) return "weak";
  return "none";
}

/** The caller's town appears in the suggestion (small spelling slips allowed: "Glengormly"). */
export function areaMatches(s: AddressSuggestion, area: string): boolean {
  return areaFit(s, area) !== "none";
}

type Check = "match" | "mismatch" | "unknown" | "none";

function codeCheck(s: AddressSuggestion, code: SpokenCode | null): Check {
  if (!code) return "none";
  const codes = codesIn(s, code.kind);
  if (!codes.length) return "unknown";
  return codes.includes(code.compact) ? "match" : "mismatch";
}

function areaCheck(s: AddressSuggestion, area: string | null): Check {
  if (!area) return "none";
  return areaMatches(s, area) ? "match" : "mismatch";
}

/** The street a result is: its numbered street, the street itself, or the postcode-premise street. */
function ownStreetOf(s: AddressSuggestion): string | null {
  const numbered = numberedStreetOf(s);
  if (numbered) return numbered;
  const main = String(s.mainText || s.label.split(",")[0] || "").trim();
  if (UK_CODE.test(main) && main.replace(UK_CODE, "").trim() === "") {
    return streetNamesOf(s).find((n) => !UK_CODE.test(n)) ?? null;
  }
  const last = main.split(/\s+/).pop()?.replace(/[^a-z]/gi, "") ?? "";
  const dirLast = /^(north|south|east|west|upper|lower)$/i.test(last);
  const words = main.split(/\s+/).map((w) => w.replace(/[^a-z]/gi, ""));
  const streetTyped = STREET_TYPE.test(last) || (dirLast && STREET_TYPE.test(words[words.length - 2] ?? ""));
  return streetTyped && !/\b(post office|church|school|hotel|shop|centre|center|station|airport|house|clinic|bar)\b/i.test(main) ? main : null;
}

/** The street that carries the house number: the main line, or (postcode-premise shape
 * "26 BT67 9ZZ" + "Brookvale Manor, …") the first street in the secondary line. */
function numberedStreetOf(s: AddressSuggestion): string | null {
  const main = withoutFlat(String(s.mainText || s.label.split(",")[0] || "").trim());
  if (!/^\d{1,4}[a-z]?\s+/i.test(main)) return null;
  const rest = main.replace(/^\d{1,4}[a-z]?\s+/i, "").trim();
  if (UK_CODE.test(rest) || EIRCODE.test(rest)) return streetNamesOf(s).find((n) => !UK_CODE.test(n)) ?? null;
  return rest || null;
}

export type ResolvedCandidate = {
  placeId: string;
  label: string;
  mainText: string;
  secondaryText: string;
  /** What we ask the caller: "26 Brookvale Manor, Aghalee". */
  spoken: string;
};

export type ResolveResult =
  | { status: "confirm"; candidate: ResolvedCandidate; say: string; callerHouseNumberKept: boolean; searches: string[] }
  | { status: "clarify"; options: ResolvedCandidate[]; say: string; callerHouseNumberKept: boolean; searches: string[] }
  | { status: "not_found"; say: string; offerForm: true; searches: string[] }
  /** Not a house address (hotel, landmark, town, airport): use the normal decision on `filtered`. */
  | { status: "pass"; filtered: AddressSuggestion[]; searches: string[] };

function townOf(s: AddressSuggestion, street: string, callerArea?: string | null): string {
  const parts = String(s.secondaryText || s.label.split(",").slice(1).join(","))
    .split(",")
    .map((p) => p.replace(UK_CODE, "").replace(EIRCODE, "").trim())
    .filter((p) => p && p !== street && !/^(UK|United Kingdom|Ireland|Northern Ireland)$/i.test(p) && !/^Co\.?\s/i.test(p))
    .filter((p) => !STREET_TYPE.test(p.split(" ").pop() ?? ""));
  // Say the town the caller said when Google lists it ("Townparks, Dundalk" → "Dundalk").
  if (callerArea) {
    const want = wordsOf(callerArea);
    const named = parts.find((p) => wordsOf(p).some((h) => want.some((w) => similar(w, h) >= 0.8)));
    if (named) return named;
  }
  return parts[0] ?? "";
}

type Scored = { s: AddressSuggestion; street: string; score: number; exactNumber: boolean };

/**
 * Judge suggestions for a spoken house address. Exact = the caller's number on a street that
 * sounds like theirs, in their postcode / town. Near = same street and place, other or no number.
 */
function judge(spoken: SpokenAddress, pool: AddressSuggestion[]): { exact: Scored[]; near: Scored[] } {
  const exact: Scored[] = [];
  const near: Scored[] = [];
  for (const s of pool) {
    if (!s.id) continue;
    const code = codeCheck(s, spoken.code);
    const area = areaCheck(s, spoken.area);
    if (code === "mismatch" || area === "mismatch") continue;
    // Only the street the result itself IS: a house on it, the street itself, or the postcode-
    // premise shape ("26 BT67 9ZZ" + "Brookvale Manor, …"). A business or a side street that merely
    // lists the street in its address ("Greenisland House, Shore Road", "2 Lonsdale Ct, Shore
    // Road") is never used to place the caller's house.
    const street = ownStreetOf(s);
    if (!street || !spoken.street) continue;
    const anchored = code === "match" || area === "match";
    // Sound-alike streets only inside the caller's own postcode / town; otherwise near-exact names.
    const needed = anchored ? 0.6 : 0.85;
    const sound = streetSoundsLike(spoken.street, street);
    if (sound < needed) continue;
    const number = leadingHouseNumber(withoutFlat(s.mainText || s.label));
    const flatOk = !spoken.flat || new RegExp(`^${spoken.flat.replace(/\s+/, "\\s*")}\\b`, "i").test(String(s.mainText || s.label).trim());
    const fit = spoken.area ? areaFit(s, spoken.area) : "none";
    const scored = {
      s,
      street,
      score: sound + (code === "match" ? 0.2 : 0) + (fit === "strong" ? 0.15 : 0),
      exactNumber: number === spoken.houseNumber && flatOk,
    };
    (scored.exactNumber ? exact : near).push(scored);
  }
  exact.sort((a, b) => b.score - a.score);
  near.sort((a, b) => b.score - a.score);
  return { exact, near };
}

function asCandidate(x: Scored, houseNumber: string, carryNumber: boolean, callerArea: string | null, flat: string | null = null): ResolvedCandidate {
  const town = townOf(x.s, x.street, callerArea);
  const mainText = `${flat && !carryNumber ? `${flat}, ` : ""}${houseNumber} ${x.street}`;
  const area = String(x.s.secondaryText || x.s.label.split(",").slice(1).join(","))
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p && p !== x.street && !/^(UK|United Kingdom|Ireland)$/i.test(p))
    .join(", ");
  return {
    placeId: carryNumber ? houseNumberPlaceId(houseNumber, x.s.id) : x.s.id,
    label: carryNumber ? `${mainText}${area ? `, ${area}` : ""}` : x.s.label,
    mainText,
    secondaryText: area,
    spoken: town ? `${mainText}, ${town}` : mainText,
  };
}

function distinctBy<T>(items: T[], key: (t: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((t) => {
    const k = key(t);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

const NOT_FOUND_SAY = "I'm sorry, I can't find that exact address.";

/**
 * Resolve a spoken address. `first` = suggestions for the caller's own words; `search` runs at
 * most 3 more look-ups (postcode / street + town) when they don't settle it.
 */
export async function resolveSpokenAddress(
  query: string,
  first: AddressSuggestion[],
  search: (q: string) => Promise<AddressSuggestion[]>,
): Promise<ResolveResult> {
  const spoken = parseSpokenAddress(query);
  const searches: string[] = [];

  if (!spoken.houseNumber) {
    // Not a numbered house: never offer another postcode / Eircode, and if the caller named a
    // street and a town, never a street in another town.
    let filtered = first.filter((s) => codeCheck(s, spoken.code) !== "mismatch");
    if (spoken.area) {
      const inTown = filtered.filter((s) => areaCheck(s, spoken.area) === "match");
      if (inTown.length) filtered = inTown;
      else if (spoken.street) filtered = [];
    }
    if (first.length && !filtered.length) return { status: "not_found", say: NOT_FOUND_SAY, offerForm: true, searches };
    return { status: "pass", filtered, searches };
  }

  const houseNumber = spoken.houseNumber;
  let pool = [...first];
  let verdict = judge(spoken, pool);

  if (!verdict.exact.length) {
    const extra = distinctBy(
      [
        spoken.street && spoken.code ? `${spoken.street} ${spoken.code.value}` : "",
        spoken.street && spoken.area ? `${spoken.street}, ${spoken.area}` : "",
        spoken.code ? `${spoken.area ? `${spoken.area} ` : ""}${spoken.code.value}` : "",
      ].filter((q) => q && q.toLowerCase() !== spoken.normalized.toLowerCase()),
      (q) => q.toLowerCase(),
    ).slice(0, 3);
    for (const q of extra) {
      searches.push(q);
      pool = pool.concat(await search(q));
    }
    pool = distinctBy(pool, (s) => s.id || s.label);
    verdict = judge(spoken, pool);
    // A near match tells us the real street: look once for the caller's own house on it.
    if (!verdict.exact.length && verdict.near.length) {
      const street = verdict.near[0]!.street;
      const where = spoken.code?.value ?? spoken.area ?? townOf(verdict.near[0]!.s, street);
      const q = `${houseNumber} ${street}, ${where}`;
      if (!searches.includes(q)) {
        searches.push(q);
        pool = distinctBy(pool.concat(await search(q)), (s) => s.id || s.label);
        const again = judge({ ...spoken, street }, pool);
        if (again.exact.length) verdict = again;
      }
    }
  }

  const exact = distinctBy(verdict.exact, (x) => `${x.street}|${townOf(x.s, x.street)}`.toLowerCase());
  if (exact.length) {
    const top = exact[0]!;
    const close = exact.filter((x) => top.score - x.score < 0.1);
    if (close.length > 1) {
      const options = close.slice(0, 3).map((x) => asCandidate(x, houseNumber, false, spoken.area, spoken.flat));
      return {
        status: "clarify",
        options,
        say: `Is it ${options.slice(0, -1).map((o) => o.spoken).join(", ")} or ${options[options.length - 1]!.spoken}?`,
        callerHouseNumberKept: true,
        searches,
      };
    }
    const candidate = asCandidate(top, houseNumber, false, spoken.area, spoken.flat);
    return { status: "confirm", candidate, say: `Is that ${candidate.spoken}?`, callerHouseNumberKept: true, searches };
  }

  const near = distinctBy(verdict.near, (x) => `${x.street}|${townOf(x.s, x.street)}`.toLowerCase());
  if (near.length) {
    const top = near[0]!;
    const close = near.filter((x) => top.score - x.score < 0.1);
    if (close.length > 1) {
      const options = close.slice(0, 3).map((x) => asCandidate(x, houseNumber, true, spoken.area, spoken.flat));
      return {
        status: "clarify",
        options,
        say: `Is it ${options.slice(0, -1).map((o) => o.spoken).join(", ")} or ${options[options.length - 1]!.spoken}?`,
        callerHouseNumberKept: true,
        searches,
      };
    }
    const candidate = asCandidate(top, houseNumber, true, spoken.area, spoken.flat);
    return { status: "confirm", candidate, say: `Is that ${candidate.spoken}?`, callerHouseNumberKept: true, searches };
  }

  return { status: "not_found", say: NOT_FOUND_SAY, offerForm: true, searches };
}
