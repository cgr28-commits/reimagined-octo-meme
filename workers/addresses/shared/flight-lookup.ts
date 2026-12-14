export type TripDirection = "to-airport" | "from-airport";

export type VerifiedFlight = {
  flightNumber: string;
  airline: string;
  date: string;
  scheduledTime: string;
  scheduledTimeLabel: string;
  airportCode: string;
  airportName: string;
  departureAirport: string;
  arrivalAirport: string;
  status?: string;
  /** Raw arrival terminal from AeroDataBox when provided (e.g. "1", "2", "T1"). */
  arrivalTerminal?: string | null;
  /** Scheduled time for this leg in UTC (ISO), when the provider gives it. */
  scheduledUtc?: string | null;
  /** Latest expected / actual time for this leg, local "HH:MM" (runway > revised > predicted). */
  expectedTime?: string | null;
  expectedUtc?: string | null;
  /** Expected minus scheduled, in minutes (positive = late). Null when unknown. */
  delayMinutes?: number | null;
  /** True once the provider reports a runway (actual) time for this leg. */
  actualReported?: boolean;
  /** Bare IATA codes and scheduled UTC times for both ends (diary / Flighty entries). */
  departureIata?: string | null;
  arrivalIata?: string | null;
  departureScheduledUtc?: string | null;
  arrivalScheduledUtc?: string | null;
};

export type FlightLookupResult =
  | { ok: true; flight: VerifiedFlight }
  | {
      ok: false;
      error: string;
      code:
        | "invalid_format"
        | "not_found"
        | "airport_mismatch"
        | "api_unavailable"
        | "upstream_error"
        | "rate_limited";
    };

/** IATA codes for airports we serve (includes common aliases). */
export const SERVED_AIRPORT_IATA: Record<string, string[]> = {
  BFS: ["BFS"],
  BHD: ["BHD"],
  DUB: ["DUB"],
  LDY: ["LDY"],
};

const FLIGHT_NUMBER_PATTERN = /^([A-Z0-9]{2,3})\s*(\d{1,4}[A-Z]?)$/i;

/**
 * AeroDataBox (RapidAPI) flight data is switched off (owner, 14 Dec 2026): the
 * owner monitors every customer flight himself in Flighty. While false, no code
 * path can call AeroDataBox — every lookup
 * returns "api_unavailable" without touching the network, whether or not the
 * AERODATABOX_RAPIDAPI_KEY secret is still set. Flight numbers are still
 * required/validated by format only, and a missing lookup never blocks a booking.
 *
 * The integration is kept intact. To reactivate: set this to true, remove
 * FLIGHT_WATCH_ENABLED = "false" from workers/addresses/wrangler.toml, and make sure
 * the AERODATABOX_RAPIDAPI_KEY Cloudflare secret holds a working key.
 */
export const FLIGHT_DATA_LOOKUPS_ENABLED = false;

/** Shown (owner/driver/logs) when a flight lookup is skipped because lookups are off. */
export const FLIGHT_DATA_LOOKUPS_DISABLED_MESSAGE =
  "Automatic flight data lookups are switched off.";

/** Customer-facing format / required message (keep in sync with FlightNumberField). */
export const FLIGHT_NUMBER_FORMAT_ERROR =
  "Enter a valid flight number (e.g. BA1234 or EZY456).";

export function normalizeFlightNumber(value: string): string {
  return value.trim().toUpperCase().replace(/\s+/g, "");
}

export function isValidFlightNumberFormat(value: string): boolean {
  const normalised = normalizeFlightNumber(value);
  if (normalised.length < 3) {
    return false;
  }
  if (!FLIGHT_NUMBER_PATTERN.test(normalised)) {
    return false;
  }
  // Airline designator must include a letter (reject pure numerics like "12345").
  const match = normalised.match(/^([A-Z0-9]{2,3})(\d{1,4}[A-Z]?)$/i);
  if (!match) {
    return false;
  }
  return /[A-Z]/i.test(match[1]);
}

/**
 * Airport-pickup flight requirements derived from server address context
 * (or equivalent UI journey flags). Does not trust client airportCode alone.
 *
 * - From airport / A2A pickup → outbound flight required
 * - To airport one-way → not required
 * - Return where return leg starts at an airport → return flight required
 */
export type AirportPickupFlightContext = {
  fromAirport: boolean;
  isAirportTrip: boolean;
  isAirportToAirport: boolean;
};

export function requiresOutboundAirportPickupFlight(
  ctx: AirportPickupFlightContext,
): boolean {
  return Boolean(ctx.fromAirport || ctx.isAirportToAirport);
}

export function requiresReturnAirportPickupFlight(
  ctx: AirportPickupFlightContext,
  returnJourney: boolean,
): boolean {
  if (!returnJourney) return false;
  if (ctx.isAirportToAirport) return true;
  // Outbound was to-airport → return collects from the airport.
  return Boolean(ctx.isAirportTrip && !ctx.fromAirport);
}

/**
 * Hard blockers for SumUp / booking continue when an airport collection needs
 * a valid flight number. Soft AeroDataBox lookup failures are not blockers —
 * format validity is the gate.
 */
export function getAirportPickupFlightNumberBlockers(params: {
  airportContext: AirportPickupFlightContext;
  returnJourney?: boolean | null;
  flightNumber?: string | null;
  returnFlightNumber?: string | null;
  /**
   * Website bookings (owner, Nov 2026): the flight number can be added later
   * from Manage Booking, so a blank one doesn't block booking. A typed one must
   * still be a valid flight number.
   */
  allowMissing?: boolean;
}): string[] {
  const blockers: string[] = [];
  const returnJourney = Boolean(params.returnJourney);
  const outbound = String(params.flightNumber ?? "").trim();
  const inbound = String(params.returnFlightNumber ?? "").trim();

  if (requiresOutboundAirportPickupFlight(params.airportContext)) {
    if (outbound ? !isValidFlightNumberFormat(outbound) : !params.allowMissing) {
      blockers.push(FLIGHT_NUMBER_FORMAT_ERROR);
    }
  }

  if (requiresReturnAirportPickupFlight(params.airportContext, returnJourney)) {
    if (inbound ? !isValidFlightNumberFormat(inbound) : !params.allowMissing) {
      // Same customer-facing copy; distinguishes via which field is required.
      if (!blockers.includes(FLIGHT_NUMBER_FORMAT_ERROR)) {
        blockers.push(FLIGHT_NUMBER_FORMAT_ERROR);
      }
    }
  }

  return blockers;
}

export function formatFlightNumberForDisplay(value: string): string {
  const normalised = normalizeFlightNumber(value);
  const match = normalised.match(/^([A-Z0-9]{2,3})(\d{1,4}[A-Z]?)$/i);
  if (!match) {
    return normalised;
  }
  return `${match[1]} ${match[2]}`;
}

function airportMatches(code: string | undefined, servedCode: string): boolean {
  if (!code) {
    return false;
  }
  const upper = code.trim().toUpperCase();
  const allowed = SERVED_AIRPORT_IATA[servedCode] ?? [servedCode];
  return allowed.includes(upper);
}

type AeroFlight = {
  number?: string;
  status?: string;
  airline?: { name?: string; iata?: string; icao?: string };
  departure?: {
    airport?: { iata?: string; name?: string; icao?: string };
    scheduledTime?: { local?: string; utc?: string };
    revisedTime?: { local?: string; utc?: string };
    predictedTime?: { local?: string; utc?: string };
    runwayTime?: { local?: string; utc?: string };
    terminal?: string | null;
  };
  arrival?: {
    airport?: { iata?: string; name?: string; icao?: string };
    scheduledTime?: { local?: string; utc?: string };
    revisedTime?: { local?: string; utc?: string };
    predictedTime?: { local?: string; utc?: string };
    runwayTime?: { local?: string; utc?: string };
    terminal?: string | null;
  };
};

function readScheduledLocal(scheduled?: { local?: string; utc?: string }): string | null {
  if (scheduled?.local) {
    return scheduled.local;
  }
  if (scheduled?.utc) {
    return scheduled.utc;
  }
  return null;
}

function formatLocalTime(isoLocal: string): string {
  const match = isoLocal.match(/T(\d{2}:\d{2})/);
  if (match) {
    return match[1];
  }

  const parsed = new Date(isoLocal);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toLocaleTimeString("en-GB", {
      timeZone: "Europe/London",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }

  return isoLocal;
}

function formatIsoDate(isoLocal: string): string {
  const match = isoLocal.match(/^(\d{4}-\d{2}-\d{2})/);
  return match?.[1] ?? isoLocal.slice(0, 10);
}

function readAirlineName(flight: AeroFlight): string {
  return flight.airline?.name?.trim() || flight.airline?.iata?.trim() || "Airline";
}

function flightMatchesAirport(
  flight: AeroFlight,
  airportCode: string,
  direction: TripDirection,
): boolean {
  const dep = flight.departure?.airport?.iata;
  const arr = flight.arrival?.airport?.iata;

  if (direction === "from-airport") {
    return airportMatches(arr, airportCode);
  }
  return airportMatches(dep, airportCode);
}

function flightMatchesTripDate(
  flight: AeroFlight,
  tripDate: string,
  direction: TripDirection,
): boolean {
  const leg =
    direction === "from-airport"
      ? flight.arrival?.scheduledTime
      : flight.departure?.scheduledTime;
  const scheduledRaw = readScheduledLocal(leg);
  if (!scheduledRaw) {
    return false;
  }
  return formatIsoDate(scheduledRaw) === tripDate;
}

function pickMatchingFlight(
  flights: AeroFlight[],
  airportCode: string,
  direction: TripDirection,
  tripDate: string,
): AeroFlight | null {
  const airportMatches = flights.filter((flight) =>
    flightMatchesAirport(flight, airportCode, direction),
  );
  const pool = airportMatches.length > 0 ? airportMatches : flights;

  for (const flight of pool) {
    if (flightMatchesTripDate(flight, tripDate, direction)) {
      return flight;
    }
  }

  return pool[0] ?? null;
}

function mapAeroFlight(
  flight: AeroFlight,
  params: {
    flightNumber: string;
    airportCode: string;
    airportName: string;
    direction: TripDirection;
    fallbackDate: string;
  },
): VerifiedFlight | null {
  const depAirport = flight.departure?.airport;
  const arrAirport = flight.arrival?.airport;
  const leg =
    params.direction === "from-airport"
      ? flight.arrival?.scheduledTime
      : flight.departure?.scheduledTime;
  const scheduledRaw = readScheduledLocal(leg);

  if (!scheduledRaw) {
    return null;
  }

  const relevantAirport =
    params.direction === "from-airport"
      ? arrAirport?.name ?? params.airportName
      : depAirport?.name ?? params.airportName;

  return {
    flightNumber: formatFlightNumberForDisplay(flight.number ?? params.flightNumber),
    airline: readAirlineName(flight),
    date: formatIsoDate(scheduledRaw) || params.fallbackDate,
    scheduledTime: formatLocalTime(scheduledRaw),
    scheduledTimeLabel: params.direction === "from-airport" ? "Arrives" : "Departs",
    airportCode: params.airportCode,
    airportName: relevantAirport,
    departureAirport:
      [depAirport?.iata, depAirport?.name].filter(Boolean).join(" · ") || "—",
    arrivalAirport:
      [arrAirport?.iata, arrAirport?.name].filter(Boolean).join(" · ") || "—",
    status: flight.status,
    arrivalTerminal: flight.arrival?.terminal?.trim() || null,
    ...flightTiming(params.direction === "from-airport" ? flight.arrival : flight.departure),
    departureIata: depAirport?.iata?.trim().toUpperCase() || null,
    arrivalIata: arrAirport?.iata?.trim().toUpperCase() || null,
    departureScheduledUtc: aeroUtcToIso(flight.departure?.scheduledTime?.utc),
    arrivalScheduledUtc: aeroUtcToIso(flight.arrival?.scheduledTime?.utc),
  };
}

function aeroUtcToIso(value: string | undefined | null): string | null {
  const ms = parseAeroUtc(value);
  return ms === null ? null : new Date(ms).toISOString();
}

/** AeroDataBox UTC strings look like "2026-10-31 14:30Z"; make them Date-parseable. */
function parseAeroUtc(value: string | undefined | null): number | null {
  if (!value) return null;
  const iso = value.trim().replace(" ", "T").replace(/Z$/i, "") + "Z";
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/** Expected / actual timing for one leg: runway (actual) > revised > predicted. */
export function flightTiming(leg: AeroFlight["arrival"]): Pick<
  VerifiedFlight,
  "scheduledUtc" | "expectedTime" | "expectedUtc" | "delayMinutes" | "actualReported"
> {
  const best = leg?.runwayTime ?? leg?.revisedTime ?? leg?.predictedTime;
  const scheduledMs = parseAeroUtc(leg?.scheduledTime?.utc);
  const expectedMs = parseAeroUtc(best?.utc);
  const expectedLocal = readScheduledLocal(best);
  return {
    scheduledUtc: scheduledMs != null ? new Date(scheduledMs).toISOString() : null,
    expectedTime: expectedLocal ? formatLocalTime(expectedLocal) : null,
    expectedUtc: expectedMs != null ? new Date(expectedMs).toISOString() : null,
    delayMinutes:
      scheduledMs != null && expectedMs != null ? Math.round((expectedMs - scheduledMs) / 60000) : null,
    actualReported: Boolean(leg?.runwayTime?.utc || leg?.runwayTime?.local),
  };
}

async function fetchAeroDataBoxFlights(
  apiKey: string,
  flightNumber: string,
  tripDate?: string,
  attempt = 0,
): Promise<{ status: number; flights: AeroFlight[]; message?: string }> {
  // Belt and braces: never reach AeroDataBox while flight data lookups are off.
  if (!FLIGHT_DATA_LOOKUPS_ENABLED) {
    return { status: 503, flights: [], message: FLIGHT_DATA_LOOKUPS_DISABLED_MESSAGE };
  }
  const encoded = encodeURIComponent(flightNumber);
  const query =
    "withAircraftImage=false&withLocation=false&withFlightPlan=false&dateLocalRole=Both";
  const url = tripDate
    ? `https://aerodatabox.p.rapidapi.com/flights/number/${encoded}/${tripDate}?${query}`
    : `https://aerodatabox.p.rapidapi.com/flights/number/${encoded}?${query}`;

  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      "X-RapidAPI-Key": apiKey,
      "X-RapidAPI-Host": "aerodatabox.p.rapidapi.com",
    },
  });

  if (response.status === 429 && attempt < 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    return fetchAeroDataBoxFlights(apiKey, flightNumber, tripDate, attempt + 1);
  }

  if (response.status === 404) {
    return { status: 404, flights: [] };
  }

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { message?: string } | null;
    return {
      status: response.status,
      flights: [],
      message: body?.message ?? response.statusText,
    };
  }

  let payload: AeroFlight[] | { error?: string; message?: string } | null = null;
  try {
    payload = (await response.json()) as AeroFlight[] | { error?: string; message?: string };
  } catch {
    return { status: 502, flights: [], message: "Invalid flight lookup response" };
  }

  if (Array.isArray(payload)) {
    return { status: 200, flights: payload };
  }

  return {
    status: 200,
    flights: [],
    message: payload?.message ?? payload?.error,
  };
}

export async function lookupFlightViaAeroDataBox(
  apiKey: string,
  params: {
    flightNumber: string;
    tripDate: string;
    airportCode: string;
    airportName: string;
    direction: TripDirection;
  },
): Promise<FlightLookupResult> {
  if (!FLIGHT_DATA_LOOKUPS_ENABLED) {
    return { ok: false, error: FLIGHT_DATA_LOOKUPS_DISABLED_MESSAGE, code: "api_unavailable" };
  }
  const flightNumber = normalizeFlightNumber(params.flightNumber);

  if (!isValidFlightNumberFormat(flightNumber)) {
    return {
      ok: false,
      error: "Enter a valid flight number (e.g. BA1234 or EZY456).",
      code: "invalid_format",
    };
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(params.tripDate)) {
    return {
      ok: false,
      error: "Select your trip date before entering a flight number.",
      code: "invalid_format",
    };
  }

  let result = await fetchAeroDataBoxFlights(apiKey, flightNumber, params.tripDate);

  if (result.status === 401 || result.status === 403) {
    return {
      ok: false,
      error:
        "Flight lookup API key was rejected. Check your RapidAPI AeroDataBox subscription and secret.",
      code: "upstream_error",
    };
  }

  if (result.status === 429) {
    return {
      ok: false,
      error:
        "Flight verification is temporarily busy. You can still enter your flight number and continue.",
      code: "rate_limited",
    };
  }

  if (result.flights.length === 0 && (result.status === 404 || result.status === 200)) {
    result = await fetchAeroDataBoxFlights(apiKey, flightNumber);

    if (result.status === 429) {
      return {
        ok: false,
        error:
          "Flight verification is temporarily busy. You can still enter your flight number and continue.",
        code: "rate_limited",
      };
    }
  }

  if (result.status !== 200 && result.status !== 404) {
    return {
      ok: false,
      error:
        "Flight verification is temporarily unavailable. You can still enter your flight number and continue.",
      code: "upstream_error",
    };
  }

  if (result.flights.length === 0) {
    return {
      ok: false,
      error:
        "No flight found for that number on your selected date. Check the flight number, airport, and date match your ticket.",
      code: "not_found",
    };
  }

  const matched = pickMatchingFlight(
    result.flights,
    params.airportCode,
    params.direction,
    params.tripDate,
  );

  if (!matched) {
    return {
      ok: false,
      error: `That flight does not ${params.direction === "from-airport" ? "arrive at" : "depart from"} ${params.airportName} on this date.`,
      code: "airport_mismatch",
    };
  }

  if (!flightMatchesAirport(matched, params.airportCode, params.direction)) {
    return {
      ok: false,
      error: `That flight does not ${params.direction === "from-airport" ? "arrive at" : "depart from"} ${params.airportName} on this date.`,
      code: "airport_mismatch",
    };
  }

  if (!flightMatchesTripDate(matched, params.tripDate, params.direction)) {
    const leg =
      params.direction === "from-airport"
        ? matched.arrival?.scheduledTime
        : matched.departure?.scheduledTime;
    const actualDate = readScheduledLocal(leg);
    const formatted = actualDate
      ? new Date(`${formatIsoDate(actualDate)}T12:00:00Z`).toLocaleDateString("en-GB", {
          timeZone: "Europe/London",
          weekday: "short",
          day: "numeric",
          month: "short",
        })
      : "another date";

    return {
      ok: false,
      error: `That flight operates on ${formatted}, not your selected trip date. Please update your trip date.`,
      code: "not_found",
    };
  }

  const mapped = mapAeroFlight(matched, {
    flightNumber,
    airportCode: params.airportCode,
    airportName: params.airportName,
    direction: params.direction,
    fallbackDate: params.tripDate,
  });

  if (!mapped) {
    return {
      ok: false,
      error: "Flight found but schedule time was unavailable. Please double-check your flight details.",
      code: "upstream_error",
    };
  }

  return { ok: true, flight: mapped };
}

export async function lookupFlight(
  apiKey: string | undefined,
  params: {
    flightNumber: string;
    tripDate: string;
    airportCode: string;
    airportName: string;
    direction: TripDirection;
  },
): Promise<FlightLookupResult> {
  if (!FLIGHT_DATA_LOOKUPS_ENABLED) {
    return {
      ok: false,
      error: FLIGHT_DATA_LOOKUPS_DISABLED_MESSAGE,
      code: "api_unavailable",
    };
  }
  if (!apiKey?.trim()) {
    return {
      ok: false,
      error: "Flight verification is not configured yet.",
      code: "api_unavailable",
    };
  }

  return lookupFlightViaAeroDataBox(apiKey.trim(), params);
}

/**
 * The airport-collection leg that still has no flight number (booked without
 * one), or null. Outbound collection first; otherwise the return collection.
 */
export function missingAirportCollectionFlight(booking: {
  isFromAirport?: boolean | null;
  isAirportTrip?: boolean | null;
  isAirportToAirport?: boolean | null;
  returnJourney?: boolean | null;
  flightNumber?: string | null;
  returnFlightNumber?: string | null;
  tripDate?: string | null;
  tripTime?: string | null;
  returnDate?: string | null;
  returnTime?: string | null;
}): { leg: "outbound" | "return"; date: string; time: string } | null {
  const ctx: AirportPickupFlightContext = {
    fromAirport: Boolean(booking.isFromAirport),
    isAirportTrip: Boolean(booking.isAirportTrip),
    isAirportToAirport: Boolean(booking.isAirportToAirport),
  };
  if (requiresOutboundAirportPickupFlight(ctx) && !String(booking.flightNumber ?? "").trim()) {
    return { leg: "outbound", date: booking.tripDate ?? "", time: booking.tripTime ?? "" };
  }
  if (
    requiresReturnAirportPickupFlight(ctx, Boolean(booking.returnJourney)) &&
    !String(booking.returnFlightNumber ?? "").trim()
  ) {
    return { leg: "return", date: booking.returnDate ?? "", time: booking.returnTime ?? "" };
  }
  return null;
}
