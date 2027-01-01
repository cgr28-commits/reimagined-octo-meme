/**
 * "Book with confidence" journey inclusions (owner, 19 Dec 2026).
 *
 * Extra lines for the green "Book with confidence" box on the quote screen, saying what this
 * journey's fixed price already includes at the airport and on the road:
 * - Belfast International / Belfast City: the closest terminal pick-up or drop-off point, only
 *   while the owner switch "Always include Belfast airport access charges" is on. A Business
 *   Class pickup says Meet & Greet in Arrivals instead (already part of its fare).
 * - Dublin Airport: meet in Arrivals, closest permitted terminal points by direction, M1 tolls
 *   (always in Dublin Airport fares) and pick-up parking. Other
 *   cross-border journeys: road tolls, only when the quote carries a tolls amount.
 *
 * Wording only. Never changes a price. Request-only vehicles (7 Seater, Business Class on
 * request) get no lines, because their price is confirmed by the owner.
 */

export type ConfidenceInclusionIcon = "pickup" | "dropoff" | "meet-greet" | "tolls" | "waiting";

export type ConfidenceInclusionLine = { icon: ConfidenceInclusionIcon; text: string };

export type QuoteAirportVisit = {
  leg: "outbound" | "return";
  service: "pick-up" | "drop-off";
  airportCode: string;
};

const BELFAST_AIRPORT_NAMES: Record<string, string> = {
  BFS: "Belfast International",
  BHD: "Belfast City Airport",
};

/** Every airport visit in the journey (any airport code), in journey order. */
export function listQuoteAirportVisits(input: {
  airportCode?: string | null;
  fromAirport?: boolean | null;
  returnJourney?: boolean | null;
  isAirportToAirport?: boolean | null;
  pickupAirportCode?: string | null;
  dropoffAirportCode?: string | null;
}): QuoteAirportVisit[] {
  const rows: QuoteAirportVisit[] = [];
  const add = (leg: QuoteAirportVisit["leg"], service: QuoteAirportVisit["service"], code: string | null | undefined) => {
    const airportCode = String(code ?? "").trim().toUpperCase();
    if (airportCode) rows.push({ leg, service, airportCode });
  };
  if (input.isAirportToAirport) {
    add("outbound", "pick-up", input.pickupAirportCode);
    add("outbound", "drop-off", input.dropoffAirportCode);
    if (input.returnJourney) {
      add("return", "pick-up", input.dropoffAirportCode);
      add("return", "drop-off", input.pickupAirportCode);
    }
    return rows;
  }
  add("outbound", input.fromAirport ? "pick-up" : "drop-off", input.airportCode);
  if (input.returnJourney) add("return", input.fromAirport ? "drop-off" : "pick-up", input.airportCode);
  return rows;
}

export function quoteConfidenceInclusionLines(input: {
  visits: readonly QuoteAirportVisit[];
  /** Owner switch: Belfast terminal access always included in the fare. */
  belfastTerminalAlwaysIncluded: boolean;
  /** Business Class selected (Meet & Greet in Arrivals included on its airport pickups). */
  executive: boolean;
  /** The selected vehicle is request-only (price confirmed by the owner). */
  requestOnly: boolean;
  /** Road tolls in the quoted fare (Dublin M1 tolls and other cross-border tolls). */
  tollsGbp: number;
}): ConfidenceInclusionLine[] {
  if (input.requestOnly) return [];
  const lines: ConfidenceInclusionLine[] = [];

  // Belfast airports: one line per airport, pick-up and drop-off wording by direction.
  for (const code of ["BFS", "BHD"] as const) {
    const visits = input.visits.filter((visit) => visit.airportCode === code);
    if (!visits.length) continue;
    const name = BELFAST_AIRPORT_NAMES[code];
    const pickup = visits.some((visit) => visit.service === "pick-up");
    const dropoff = visits.some((visit) => visit.service === "drop-off");
    const meetGreet = pickup && input.executive;
    if (meetGreet) {
      lines.push({ icon: "meet-greet", text: `Meet & Greet in Arrivals at ${name}, included with Business Class` });
    }
    if (!input.belfastTerminalAlwaysIncluded) continue;
    const terminalPickup = pickup && !meetGreet;
    const terminalDropoff = dropoff;
    if (terminalPickup && terminalDropoff) {
      lines.push({ icon: "dropoff", text: `Drop-off and pick-up at the closest permitted point to the ${name} terminal, included in your price` });
    } else if (terminalPickup) {
      lines.push({ icon: "pickup", text: `Picked up at the closest permitted point to the ${name} terminal, included in your price` });
    } else if (terminalDropoff) {
      lines.push({ icon: "dropoff", text: `Dropped off at the closest permitted point to the ${name} terminal, included in your price` });
    }
  }

  // Dublin Airport and other cross-border journeys: parking and tolls already in the fare.
  const dublin = input.visits.filter((visit) => visit.airportCode === "DUB");
  const dublinPickup = dublin.some((visit) => visit.service === "pick-up");
  const dublinDropoff = dublin.some((visit) => visit.service === "drop-off");
  if (dublinPickup) {
    lines.push(input.executive
      ? { icon: "meet-greet", text: "Meet & Greet in Arrivals at Dublin Airport, included with Business Class" }
      : { icon: "pickup", text: "Picked up at the closest permitted point to your Dublin Airport terminal; met in Arrivals" });
  }
  if (dublinDropoff) {
    lines.push({ icon: "dropoff", text: "Dropped off at the closest permitted point to your Dublin Airport terminal" });
  }
  const tolls = input.tollsGbp > 0;
  // Dublin Airport fares always include the M1 toll allowance (both directions) and, on pick-ups,
  // the Dublin Airport pick-up parking charge, so these lines don't depend on a separate tolls figure.
  if (dublinPickup) {
    lines.push({ icon: "tolls", text: "Road tolls and Dublin Airport pick-up parking, all included in your price" });
  } else if (dublin.length) {
    lines.push({ icon: "tolls", text: "Road tolls and Dublin Airport drop-off included in your price" });
  } else if (tolls) {
    lines.push({ icon: "tolls", text: "Cross-border road tolls included in your price" });
  }
  return lines;
}

/**
 * Complimentary waiting for this journey (owner, 19 Dec 2026), shown in Book with confidence on
 * phones: up to 60 minutes from landing on an airport pick-up, 10 minutes on any other pick-up.
 * A return with one of each names which pick-up each allowance applies to.
 */
export function quoteWaitingLines(input: {
  visits: readonly QuoteAirportVisit[];
  returnJourney: boolean;
  isAirportToAirport?: boolean;
}): ConfidenceInclusionLine[] {
  const airportPickups = input.visits.filter((visit) => visit.service === "pick-up").length;
  const totalPickups = input.isAirportToAirport ? airportPickups : input.returnJourney ? 2 : 1;
  const addressPickups = Math.max(0, totalPickups - airportPickups);
  if (airportPickups && addressPickups) {
    return [
      { icon: "waiting", text: "Up to 60 minutes’ free waiting from your flight’s landing time on your airport pick-up" },
      { icon: "waiting", text: "10 minutes’ complimentary waiting on your other pick-up" },
    ];
  }
  if (airportPickups) {
    return [{ icon: "waiting", text: "Up to 60 minutes’ free waiting from your flight’s landing time" }];
  }
  return [{ icon: "waiting", text: "10 minutes’ complimentary waiting at pickup" }];
}
