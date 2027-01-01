import { AREAS } from "./data";
import { getTownHubByAreaName, getTownHubByTownSlug, TOWN_HUB_PAGES } from "./location-pages";

/**
 * Homepage "Areas We Cover" lists (owner, 25 Dec 2026).
 *
 * Kept apart from `AREAS` in data.ts on purpose: the quote engine and the quote assistant match
 * addresses against `AREAS`, so adding towns there would change quoting. `AREAS` is only read here.
 */
export type CoverageLocation = {
  name: string;
  /** Existing canonical landing page. Left out when the location has no page of its own. */
  href?: string;
};

/** Areas whose page isn't found by name. Belfast has no town hub: the homepage is its landing page. */
const NI_PAGE_OVERRIDES: Record<string, string> = {
  "Belfast City Centre": "/transfers/belfast-to-belfast-international/",
  "Derry / Londonderry": `/locations/${getTownHubByTownSlug("derry")!.slug}/`,
};

const byName = (a: CoverageLocation, b: CoverageLocation) => a.name.localeCompare(b.name, "en-GB");

function northernIrelandCoverage(): CoverageLocation[] {
  const listed = AREAS.map((name): CoverageLocation => {
    const hub = getTownHubByAreaName(name);
    return { name, href: NI_PAGE_OVERRIDES[name] ?? (hub ? `/locations/${hub.slug}/` : undefined) };
  });
  const names = new Set(listed.map((item) => item.name));
  // Every town with its own landing page is listed, so a new town page appears here by itself.
  const missing = TOWN_HUB_PAGES.filter(
    (hub) => !names.has(hub.town.name) && hub.town.slug !== "derry",
  ).map((hub): CoverageLocation => ({ name: hub.town.name, href: `/locations/${hub.slug}/` }));
  return [...listed, ...missing].sort(byName);
}

export const NI_COVERAGE: CoverageLocation[] = northernIrelandCoverage();

/** Cross-border destinations and pickups. Only Cork and Dublin have a landing page today. */
export const ROI_COVERAGE: CoverageLocation[] = [
  { name: "Ashbourne" },
  { name: "Athlone" },
  { name: "Balbriggan" },
  { name: "Cavan" },
  { name: "Cork", href: "/transfers/belfast-to-cork/" },
  { name: "Donegal Town" },
  { name: "Drogheda" },
  { name: "Dublin", href: "/transfers/belfast-to-dublin-city/" },
  { name: "Dundalk" },
  { name: "Galway" },
  { name: "Kells" },
  { name: "Kilkenny" },
  { name: "Letterkenny" },
  { name: "Limerick" },
  { name: "Malahide" },
  { name: "Monaghan" },
  { name: "Navan" },
  { name: "Sligo" },
  { name: "Swords" },
  { name: "Waterford" },
].sort(byName);

export const COVERAGE_TOTAL = NI_COVERAGE.length + ROI_COVERAGE.length;

export const COVERAGE_HEADING = "Airport Transfers Across Northern Ireland & Ireland";

export const COVERAGE_DESCRIPTION =
  "Professional, pre-booked airport transfers across Northern Ireland, with cross-border journeys to and from the Republic of Ireland. We connect towns and cities with Belfast International Airport, Belfast City Airport and Dublin Airport.";

/** We hold a Northern Ireland licence: never imply local taxi work inside the Republic. */
export const COVERAGE_ROI_NOTE = "Cross-border journeys that start or finish in Northern Ireland.";
