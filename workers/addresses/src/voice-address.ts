/**
 * POST /voice/address-search — Google Places lookup for the Fonio receptionist.
 *
 * Reuses the website Worker Places stack (GOOGLE_PLACES_API_KEY server-side):
 * served-airport catalogue + searchGoogleAddressSuggestions + Place Details.
 * Never invents coordinates. Never prices a journey (that stays on /voice/quote).
 */
import {
  resolveGooglePlaceDetails,
  searchGoogleAddressSuggestions,
  type AddressSuggestion,
  type ResolvedGooglePlace,
} from "../shared/google-places";
import { isAllowedAutocompleteLabel } from "../shared/address-validation";
import {
  getServedAirport,
  matchServedAirportCode,
  matchServedAirportSuggestions,
  servedAirportFromPlaceId,
} from "../shared/served-airports";
import {
  decideVoiceAddressMatches,
  spokenPlaceConfirmLabel,
  voiceAddressConfirmedSay,
  type VoiceAddressCandidate,
  type VoiceAddressRole,
} from "../shared/voice-address-search";
import {
  BARE_DUBLIN_SAY,
  DUBLIN_CITY_CENTRE_ASK,
  areaOf,
  bestStreetInPostcode,
  extractCallerHouseNumber,
  extractFullUkPostcode,
  houseNumberPlaceId,
  isCallersHouse,
  spokenStreetWords,
  isBareDublinQuery,
  keepCallerHouseAndPostcode,
  parseHouseNumberPlaceId,
  withCallerHouseNumber,
} from "../shared/voice-address-guards";
import { consumeQuickQuoteCreateQuota } from "./quick-quote-store";

type Env = {
  TRACKING_STORE?: KVNamespace;
  GOOGLE_PLACES_API_KEY?: string;
  GETADDRESS_API_KEY?: string;
  IDEAL_POSTCODES_API_KEY?: string;
};

const SEARCHES_PER_HOUR = 120;
/** Island-wide bias (NI + ROI) — same as website A2A autocomplete. */
const DEFAULT_AIRPORT_BIAS = "A2A";

function reply(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function flatten(body: unknown): Record<string, unknown> {
  const root = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  let out: Record<string, unknown> = { ...root };
  for (const key of ["parameters", "args", "arguments", "data", "input"]) {
    const inner = root[key];
    if (inner && typeof inner === "object" && !Array.isArray(inner)) {
      out = { ...out, ...(inner as object) };
    }
  }
  return out;
}

function text(value: unknown, max = 200): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  // Unresolved Fonio/template placeholders must not be treated as real input
  // (e.g. "{{place_query}}" or "{{placeId}}").
  if (/^\{\{[^}]+\}\}$/.test(cleaned)) return "";
  return cleaned.slice(0, max);
}

function firstText(values: unknown[], max = 200): string {
  for (const value of values) {
    const got = text(value, max);
    if (got) return got;
  }
  return "";
}

function roleOf(value: unknown): VoiceAddressRole {
  const raw = text(value, 32).toLowerCase();
  return /^drop|dest/.test(raw) ? "dropoff" : "pickup";
}

function placePayload(place: ResolvedGooglePlace) {
  return {
    placeId: place.placeId,
    formattedAddress: place.formattedAddress,
    displayAddress: place.displayAddress,
    placeName: place.placeName,
    lat: place.lat,
    lng: place.lng,
    postalCode: place.postalCode,
    countryCode: place.countryCode,
  };
}

function fromServedPlaceId(placeId: string): ResolvedGooglePlace | null {
  const airport = servedAirportFromPlaceId(placeId);
  if (!airport) return null;
  return {
    placeId: airport.placeId,
    formattedAddress: airport.formattedAddress,
    displayAddress: airport.name,
    placeName: airport.name,
    lat: airport.lat,
    lng: airport.lng,
    postalCode: airport.postalCode,
    countryCode: airport.countryCode,
    streetNumber: null,
    route: null,
    locality: null,
    administrativeArea: null,
  };
}

async function resolvePlace(
  env: Env,
  placeId: string,
  airportBias: string,
  userInput?: string,
): Promise<ResolvedGooglePlace | null> {
  const withNumber = parseHouseNumberPlaceId(placeId);
  if (withNumber) {
    const base = await resolvePlace(env, withNumber.basePlaceId, airportBias, userInput);
    if (!base) return null;
    return {
      ...base,
      placeId,
      displayAddress: withCallerHouseNumber(base.displayAddress || base.formattedAddress, withNumber.houseNumber),
      formattedAddress: withCallerHouseNumber(base.formattedAddress, withNumber.houseNumber),
      streetNumber: withNumber.houseNumber,
    };
  }
  const served = fromServedPlaceId(placeId);
  if (served) return served;
  const key = env.GOOGLE_PLACES_API_KEY?.trim();
  if (!key) return null;
  return resolveGooglePlaceDetails(key, placeId, airportBias, undefined, userInput);
}

/**
 * Merge served airports + Google suggestions (same idea as GET /addresses).
 * Ideal/GetAddress omitted on the phone path to keep latency low; Google + catalogue cover hotels/landmarks.
 */
export async function collectVoiceAddressSuggestions(
  env: Env,
  query: string,
  airportBias: string,
): Promise<{ suggestions: AddressSuggestion[]; unavailable: boolean; configured: boolean }> {
  const served = matchServedAirportSuggestions(query).filter((item) =>
    isAllowedAutocompleteLabel(item.label, airportBias),
  ) as AddressSuggestion[];

  const key = env.GOOGLE_PLACES_API_KEY?.trim();
  if (!key) {
    return { suggestions: served, unavailable: served.length === 0, configured: false };
  }

  let google: AddressSuggestion[] = [];
  let unavailable = false;
  try {
    google = await searchGoogleAddressSuggestions(key, query, airportBias);
  } catch (error) {
    unavailable = true;
    console.error("voice address google search failed", error instanceof Error ? error.message : error);
  }

  const filtered = google.filter((item) => isAllowedAutocompleteLabel(item.label, airportBias));
  const byId = new Set<string>();
  const merged: AddressSuggestion[] = [];
  for (const item of [...served, ...filtered]) {
    const id = (item.id || item.label).toLowerCase();
    if (byId.has(id)) continue;
    byId.add(id);
    merged.push(item);
  }
  return {
    suggestions: merged.slice(0, 10),
    unavailable: unavailable && merged.length === 0,
    configured: true,
  };
}

export async function handleVoiceAddressSearch(request: Request, env: Env): Promise<Response> {
  const store = env.TRACKING_STORE;
  const input = flatten(await request.json().catch(() => null));
  // Accept Fonio aliases (place_query / place_role) plus common fallbacks.
  const query = firstText(
    [input.query, input.place_query, input.placeQuery, input.q, input.address, input.place, input.pickup, input.dropoff],
    200,
  );
  const role = roleOf(input.role ?? input.place_role ?? input.placeRole ?? input.side ?? input.field);
  // fonio sometimes sends place_id (10:09 call, 14 Dec 2026) — accept it, don't drop the confirmation.
  const placeId = firstText([input.placeId, input.place_id, input.placeID, input.confirmPlaceId, input.id], 200);
  const airportBias =
    firstText([input.airportHint, input.airportCode, input.airport], 8).toUpperCase() || DEFAULT_AIRPORT_BIAS;

  if (store && (await consumeQuickQuoteCreateQuota(store, "voice:address", SEARCHES_PER_HOUR)) === "limited") {
    return reply({
      ok: false,
      status: "failed",
      say: "I've looked up a lot of addresses just now. Could I take a postcode, or leave a message for the team?",
    });
  }

  // Caller confirmed a previous candidate — resolve Place Details (or served airport).
  if (placeId) {
    const place = await resolvePlace(env, placeId, airportBias, query || undefined);
    if (!place || place.lat == null || place.lng == null) {
      return reply({
        ok: false,
        status: "need_more",
        say: "I couldn't confirm that location. Could you give me the postcode, or shall I take a message for the team?",
      });
    }
    const display = place.displayAddress || place.formattedAddress;
    return reply({
      ok: true,
      status: "confirmed",
      role,
      place: placePayload(place),
      // Customer-facing label (includes hotel/business name when Google has one).
      displayAddress: display,
      // Keep postal formattedAddress for geos; Get Quote should prefer displayAddress.
      formattedAddress: place.formattedAddress,
      label: display,
      placeId: place.placeId,
      placeName: place.placeName,
      lat: place.lat,
      lng: place.lng,
      say: voiceAddressConfirmedSay(display, role),
    });
  }

  if (query.length < 3) {
    return reply({
      ok: false,
      status: "need_more",
      role,
      say: role === "dropoff" ? "Where would you like us to take you?" : "Where would you like us to pick you up from?",
    });
  }

  // Owner, 14 Dec 2026: a bare "Dublin" is always "Dublin Airport or Dublin city centre?" —
  // never a Google list (a live caller heard "Dublin Zoo" and hung up).
  if (isBareDublinQuery(query)) {
    const dub = getServedAirport("DUB");
    const airportOption: VoiceAddressCandidate | null = dub
      ? { placeId: dub.placeId, label: dub.formattedAddress, mainText: dub.name, secondaryText: "County Dublin" }
      : null;
    return reply({
      ok: true,
      status: "clarify",
      role,
      query,
      dublinChoice: true,
      options: airportOption ? [airportOption] : [],
      ...(airportOption ? { dublinAirportPlaceId: airportOption.placeId } : {}),
      ifDublinAirport: "Call Address Search again with dublinAirportPlaceId as placeId.",
      ifCityCentre: DUBLIN_CITY_CENTRE_ASK,
      say: BARE_DUBLIN_SAY,
      googleConfigured: Boolean(env.GOOGLE_PLACES_API_KEY?.trim()),
    });
  }

  // Clear served-airport wording (“Dublin Airport”, “Aldergrove”) → confirm the
  // catalogue place immediately. Do not list Google parking / duplicate airport rows.
  const servedHit = matchServedAirportCode(query);
  if (servedHit) {
    // Use the row for the airport the caller named: "Belfast City Airport" also soft-matches
    // Belfast International ("belfast" + "air"), which sorts first in the catalogue.
    // Same catalogue set as before (City of Derry still goes to Google), filtered to that airport.
    const servedPlaceId = getServedAirport(servedHit)?.placeId;
    const served = matchServedAirportSuggestions(query).filter((s) => s.id === servedPlaceId);
    const primary = served[0];
    if (primary?.id) {
      const candidate: VoiceAddressCandidate = {
        placeId: primary.id,
        label: primary.label,
        mainText: primary.mainText,
        secondaryText: primary.secondaryText,
      };
      const label = spokenPlaceConfirmLabel(candidate);
      return reply({
        ok: true,
        status: "confirm",
        role,
        query,
        placeId: candidate.placeId,
        label: candidate.label,
        mainText: candidate.mainText,
        secondaryText: candidate.secondaryText,
        options: [candidate],
        say: `Certainly. Is that ${label}?`,
        googleConfigured: Boolean(env.GOOGLE_PLACES_API_KEY?.trim()),
        servedAirport: servedHit,
      });
    }
  }

  if (!env.GOOGLE_PLACES_API_KEY?.trim()) {
    // Catalogue-only airports can still resolve without Google.
    const servedOnly = matchServedAirportSuggestions(query);
    if (servedOnly.length === 1) {
      const decision = decideVoiceAddressMatches(query, servedOnly as AddressSuggestion[], role);
      if (decision.status === "confirm") {
        return reply({
          ok: true,
          status: "confirm",
          role,
          query,
          placeId: decision.candidate.placeId,
          label: decision.candidate.label,
          options: [decision.candidate],
          say: decision.say,
          googleConfigured: false,
        });
      }
    }
    return reply({
      ok: false,
      status: "failed",
      say: "I can't look that up on the map just now. Could you give me a postcode, or shall I take a message for the team?",
      googleConfigured: false,
    });
  }

  const { suggestions, unavailable, configured } = await collectVoiceAddressSuggestions(env, query, airportBias);
  if (unavailable && !suggestions.length) {
    return reply({
      ok: false,
      status: "failed",
      role,
      query,
      say: "The address lookup isn't responding just now. Could you give me a postcode, or shall I take a message for the team?",
      googleConfigured: configured,
    });
  }

  // Owner, 14 Dec 2026: never swap the caller's house number or postcode for another one.
  const houseNumber = extractCallerHouseNumber(query);
  const postcode = extractFullUkPostcode(query);
  let guarded = keepCallerHouseAndPostcode(suggestions, houseNumber, postcode);

  if (houseNumber && postcode) {
    const spoken = spokenStreetWords(query, postcode);
    const exact = guarded.find((s) => isCallersHouse(s, houseNumber, postcode, spoken));
    if (!exact) {
      const offer = await houseInPostcodeOffer(env, query, houseNumber, postcode, airportBias);
      if (offer) {
        return reply({
          ok: true,
          status: "confirm",
          role,
          query,
          placeId: offer.placeId,
          label: offer.label,
          mainText: offer.mainText,
          secondaryText: offer.secondaryText,
          options: [offer],
          say: `Is that ${offer.mainText}, ${offer.spokenArea}?`,
          callerHouseNumberKept: true,
          googleConfigured: configured,
        });
      }
      // No street in that postcode sounds like theirs: read out only their own house, never
      // another street with their number put in front of it.
      guarded = guarded.filter((s) => isCallersHouse(s, houseNumber, postcode, spoken));
      if (!guarded.length) {
        return reply({
          ok: false,
          status: "not_found",
          role,
          query,
          options: [],
          offerForm: true,
          say: "I'm sorry, I can't find that exact address.",
          googleConfigured: configured,
        });
      }
    } else {
      guarded = [exact];
    }
  }

  if (suggestions.length && !guarded.length) {
    // Everything Google offered had a different house number or postcode: don't read them out.
    return reply({
      ok: false,
      status: "not_found",
      role,
      query,
      options: [],
      offerForm: true,
      say: "I'm sorry, I can't find that exact address.",
      googleConfigured: configured,
    });
  }

  // The caller named one of our airports but the catalogue didn't answer (City of Derry goes to
  // Google): keep only the airport itself, never look-alikes such as "City of Derry Airport
  // Viewpoint" or a car park (owner, 14 Dec 2026).
  if (servedHit) {
    const airport = getServedAirport(servedHit);
    const airportName = (airport?.name ?? "").toLowerCase();
    const isAirportItself = (s: AddressSuggestion) => {
      const main = String(s.mainText ?? s.label ?? "").trim().toLowerCase();
      return Boolean(airportName) && main.startsWith(airportName) && !NOT_THE_AIRPORT.test(`${s.mainText ?? ""} ${s.label ?? ""}`);
    };
    const theAirport = guarded.filter(isAirportItself);
    if (theAirport.length) {
      const pick = theAirport[0]!;
      const candidate: VoiceAddressCandidate = {
        placeId: pick.id,
        label: pick.label,
        mainText: pick.mainText,
        secondaryText: pick.secondaryText,
      };
      return reply({
        ok: true,
        status: "confirm",
        role,
        query,
        placeId: candidate.placeId,
        label: candidate.label,
        mainText: candidate.mainText,
        secondaryText: candidate.secondaryText,
        options: [candidate],
        say: `Certainly. Is that ${airport?.name ?? spokenPlaceConfirmLabel(candidate)}?`,
        googleConfigured: configured,
        servedAirport: servedHit,
      });
    }
    // The caller named one of our airports and it isn't among the results: never fall back to
    // another airport, a viewpoint, hotel or car park — offer the WhatsApp form (owner, 14 Dec 2026).
    return reply({
      ok: false,
      status: "not_found",
      role,
      query,
      options: [],
      offerForm: true,
      servedAirportNotFound: servedHit,
      say: "I'm sorry, I can't find that airport just now.",
      googleConfigured: configured,
    });
  }

  const decision = decideVoiceAddressMatches(query, guarded, role);
  if (decision.status === "need_more") {
    return reply({
      ok: false,
      status: "need_more",
      role,
      query,
      options: [],
      say: decision.say,
      googleConfigured: configured,
    });
  }

  if (decision.status === "confirm") {
    return reply({
      ok: true,
      status: "confirm",
      role,
      query,
      placeId: decision.candidate.placeId,
      label: decision.candidate.label,
      mainText: decision.candidate.mainText,
      secondaryText: decision.candidate.secondaryText,
      options: [decision.candidate],
      say: decision.say,
      googleConfigured: configured,
    });
  }

  return reply({
    ok: true,
    status: "clarify",
    role,
    query,
    options: decision.options,
    say: decision.say,
    googleConfigured: configured,
  });
}

/** Places that share an airport's name but are not where passengers are picked up or dropped. */
const NOT_THE_AIRPORT = /viewpoint|view point|car ?park|parking|long stay|short stay|hotel|lounge|cargo|freight|control tower|flying club|aviation services/i;

type HouseOffer = { placeId: string; label: string; mainText: string; secondaryText: string; spokenArea: string };

/**
 * Caller gave a house number and a full postcode, but Google didn't return that house.
 * Look inside the postcode for a street that sounds like what they said ("Lockdown Manor" →
 * Lockvale Manor in BT67 0LU) and offer it with THEIR house number. Prefer a real Google
 * place for that number; otherwise carry the number on a nearby place in the same street.
 */
async function houseInPostcodeOffer(
  env: Env,
  query: string,
  houseNumber: string,
  postcode: string,
  airportBias: string,
): Promise<HouseOffer | null> {
  const spoken = spokenStreetWords(query, postcode);
  const searches = [postcode, spoken ? `${spoken} ${postcode}` : ""].filter(Boolean);
  const pools = await Promise.all(searches.map((q) => collectVoiceAddressSuggestions(env, q, airportBias)));
  const inPostcode = pools.flatMap((p) => p.suggestions);
  const street = bestStreetInPostcode(spoken, inPostcode, postcode);
  if (!street) return null;

  const area = street.area || postcode;
  const exactPool = await collectVoiceAddressSuggestions(env, `${houseNumber} ${street.street}, ${area}`, airportBias);
  const exact = exactPool.suggestions.find((s) => isCallersHouse(s, houseNumber, postcode, street.street));
  const spokenArea = area.split(",")[0]?.trim() || postcode;
  if (exact?.id) {
    return {
      placeId: exact.id,
      label: exact.label,
      mainText: `${houseNumber} ${street.street}`,
      secondaryText: areaOf(exact),
      spokenArea,
    };
  }
  if (!street.base.id) return null;
  const mainText = `${houseNumber} ${street.street}`;
  return {
    placeId: houseNumberPlaceId(houseNumber, street.base.id),
    label: `${mainText}, ${area}`,
    mainText,
    secondaryText: area,
    spokenArea,
  };
}
