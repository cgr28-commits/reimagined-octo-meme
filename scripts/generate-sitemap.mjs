import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SITE_URL = "https://www.myairporttaxini.co.uk";

// Keep in sync with SERVICE_FLAGS in src/lib/data.ts
const DAY_TRIPS_ENABLED = true;
const ADDRESS_TO_ADDRESS_ENABLED = true;
const TRACKING_DEMO_ENABLED = false;
const BELFAST_CITY_AIRPORT_ENABLED = true;
// Keep in sync with src/lib/bespoke-public.ts (OFF unless explicitly enabled at build time).
// Private Tours pages join the sitemap only when live (src/lib/private-tours-launch.json, or NEXT_PUBLIC_TOURS_MODE=live locally).
const TOURS_LIVE =
  process.env.NEXT_PUBLIC_TOURS_MODE === "live" ||
  JSON.parse(readFileSync("src/lib/private-tours-launch.json", "utf8")).live === true;
const PRIVATE_TOUR_SLUGS = ["giants-causeway","game-of-thrones","antrim-coast","belfast-city","cruise-express","cruise-causeway"];
// Business Class request page only (keep in sync with BESPOKE_PUBLIC_PAGES_ENABLED in src/lib/bespoke-public.ts).
const BESPOKE_PUBLIC_PAGES_ENABLED = process.env.NEXT_PUBLIC_BESPOKE_PUBLIC_PAGES === "1";
// Concerts & Events request form and artist / tour landing pages: their OWN switch, separate from
// Business Class (keep in sync with EVENTS_REQUEST_PAGES_ENABLED in src/lib/events-public.ts).
const EVENTS_REQUEST_PAGES_ENABLED = process.env.NEXT_PUBLIC_EVENTS_REQUEST_PAGES === "1";

/** Europe/London civil date YYYY-MM-DD — matches shared/uk-time todayLondonDate. */
function todayLondonDate(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(now);
}

/** True when git history is incomplete — lastmod would be a shallow-tip date, not the real one. */
function isShallowRepository() {
  try {
    return (
      execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() === "true"
    );
  } catch {
    return true;
  }
}

const SHALLOW_GIT = isShallowRepository();
if (SHALLOW_GIT) {
  console.warn(
    "Sitemap lastmod omitted: git history is shallow or unavailable. Use fetch-depth: 0 in sitemap builds.",
  );
}

/** Real git commit date for a source file. Never invents a build-time lastmod. */
function gitLastModifiedDate(relPaths) {
  if (SHALLOW_GIT) return null;
  try {
    const iso = execFileSync("git", ["log", "-1", "--format=%cI", "--", ...relPaths], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!iso) return null;
    const day = iso.slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
  } catch {
    return null;
  }
}

const emergeConfig = JSON.parse(
  readFileSync(join(process.cwd(), "src/lib/emerge-belfast-config.json"), "utf8"),
);
// Match isEmergeBelfastCampaignActive — omit when hidden or past expiresOn.
const EMERGE_CAMPAIGN_ACTIVE =
  emergeConfig.publiclyVisible !== false &&
  todayLondonDate() <= emergeConfig.expiresOn;

const tourSlugs = [
  "giants-causeway",
  "belfast-city",
  "game-of-thrones",
  "antrim-coast",
];

const airportSlugs = [
  "belfast-international",
  ...(BELFAST_CITY_AIRPORT_ENABLED ? ["belfast-city"] : []),
  "dublin",
  "city-of-derry",
];

const townHubSlugs = [
  "newtownabbey-airport-taxis",
  "carrickfergus-airport-taxis",
  "ballyclare-airport-taxis",
  "lisburn-airport-taxis",
  "bangor-airport-taxis",
  "holywood-airport-taxis",
  "antrim-airport-taxis",
  "ballymena-airport-taxis",
  "larne-airport-taxis",
  "newry-airport-taxis",
  "newtownards-airport-taxis",
  "dundonald-airport-taxis",
  "comber-airport-taxis",
  "carryduff-airport-taxis",
  "hillsborough-airport-taxis",
  "moira-airport-taxis",
  "glengormley-airport-taxis",
  "whiteabbey-airport-taxis",
  "craigavon-airport-taxis",
  "coleraine-airport-taxis",
  "banbridge-airport-taxis",
  "downpatrick-airport-taxis",
  "newcastle-airport-taxis",
  "armagh-airport-taxis",
  "dungannon-airport-taxis",
  "cookstown-airport-taxis",
  "omagh-airport-taxis",
  "enniskillen-airport-taxis",
  "derry-airport-taxis",
  "ballycastle-airport-taxis",
];

const transferSlugs = [
  "belfast-to-belfast-international",
  "belfast-to-belfast-city",
  "belfast-to-dublin-airport",
  "dublin-airport-to-belfast",
  "belfast-to-city-of-derry",
  "newtownabbey-to-belfast-international",
  "newtownabbey-to-belfast-city-airport",
  "newtownabbey-to-dublin-airport",
  "newtownabbey-to-city-of-derry",
  "carrickfergus-to-belfast-international",
  "carrickfergus-to-belfast-city-airport",
  "carrickfergus-to-dublin-airport",
  "ballyclare-to-belfast-international",
  "ballyclare-to-belfast-city-airport",
  "ballyclare-to-dublin-airport",
  "lisburn-to-belfast-international",
  "lisburn-to-belfast-city-airport",
  "lisburn-to-dublin-airport",
  "lisburn-to-city-of-derry",
  "bangor-to-belfast-international",
  "bangor-to-belfast-city-airport",
  "bangor-to-dublin-airport",
  "bangor-to-city-of-derry",
  "holywood-to-belfast-international",
  "holywood-to-belfast-city-airport",
  "holywood-to-dublin-airport",
  "antrim-to-belfast-international",
  "antrim-to-belfast-city-airport",
  "antrim-to-dublin-airport",
  "ballymena-to-belfast-international",
  "ballymena-to-belfast-city-airport",
  "ballymena-to-dublin-airport",
  "larne-to-belfast-international",
  "larne-to-belfast-city-airport",
  "larne-to-dublin-airport",
  "newry-to-belfast-international",
  "newry-to-belfast-city-airport",
  "newry-to-dublin-airport",
  "newtownards-to-belfast-international",
  "newtownards-to-belfast-city-airport",
  "newtownards-to-dublin-airport",
  "dundonald-to-belfast-international",
  "dundonald-to-belfast-city-airport",
  "dundonald-to-dublin-airport",
  "comber-to-belfast-international",
  "comber-to-belfast-city-airport",
  "comber-to-dublin-airport",
  "carryduff-to-belfast-international",
  "carryduff-to-belfast-city-airport",
  "carryduff-to-dublin-airport",
  "hillsborough-to-belfast-international",
  "hillsborough-to-belfast-city-airport",
  "hillsborough-to-dublin-airport",
  "moira-to-belfast-international",
  "moira-to-belfast-city-airport",
  "moira-to-dublin-airport",
  "glengormley-to-belfast-international",
  "glengormley-to-belfast-city-airport",
  "glengormley-to-dublin-airport",
  "whiteabbey-to-belfast-international",
  "whiteabbey-to-belfast-city-airport",
  "whiteabbey-to-dublin-airport",
  "craigavon-to-belfast-international",
  "craigavon-to-belfast-city-airport",
  "craigavon-to-dublin-airport",
  "coleraine-to-belfast-international",
  "coleraine-to-belfast-city-airport",
  "coleraine-to-dublin-airport",
  "banbridge-to-belfast-international",
  "banbridge-to-belfast-city-airport",
  "banbridge-to-dublin-airport",
  "downpatrick-to-belfast-international",
  "downpatrick-to-belfast-city-airport",
  "downpatrick-to-dublin-airport",
  "newcastle-to-belfast-international",
  "newcastle-to-belfast-city-airport",
  "newcastle-to-dublin-airport",
  "armagh-to-belfast-international",
  "armagh-to-belfast-city-airport",
  "armagh-to-dublin-airport",
  "dungannon-to-belfast-international",
  "dungannon-to-belfast-city-airport",
  "dungannon-to-dublin-airport",
  "cookstown-to-belfast-international",
  "cookstown-to-belfast-city-airport",
  "cookstown-to-dublin-airport",
  "omagh-to-belfast-international",
  "omagh-to-belfast-city-airport",
  "omagh-to-dublin-airport",
  "enniskillen-to-belfast-international",
  "enniskillen-to-belfast-city-airport",
  "enniskillen-to-dublin-airport",
  "derry-to-belfast-international",
  "derry-to-belfast-city-airport",
  "derry-to-dublin-airport",
  "ballycastle-to-belfast-international",
  "ballycastle-to-belfast-city-airport",
  "ballycastle-to-dublin-airport",
];

const pages = [
  { path: "/belfast-grand-central-station-taxi/", source: "src/app/belfast-grand-central-station-taxi/page.tsx" },
  { path: "/", source: "src/app/page.tsx" },
  { path: "/airports/", source: "src/app/airports/page.tsx" },
  ...airportSlugs.map((slug) => ({
    path: `/airports/${slug}/`,
    source: "src/lib/location-pages.ts",
  })),
  ...townHubSlugs.map((slug) => ({
    path: `/locations/${slug}/`,
    source: "src/lib/town-hubs-content.ts",
  })),
  ...transferSlugs.map((slug) => ({
    path: `/transfers/${slug}/`,
    source: "src/lib/location-pages.ts",
  })),
  ...(DAY_TRIPS_ENABLED
    ? [
        { path: "/tours/", source: "src/app/tours/page.tsx" },
        ...tourSlugs.map((slug) => ({
          path: `/tours/${slug}/`,
          source: "src/lib/tours.ts",
        })),
      ]
    : []),
  ...(TOURS_LIVE
    ? [
        { path: "/private-tours/", source: "src/app/private-tours/page.tsx" },
        { path: "/private-tours/attractions/", source: "src/app/private-tours/attractions/page.tsx" },
        { path: "/private-tours/plan/", source: "src/app/private-tours/plan/page.tsx" },
        { path: "/private-tours/cruise-excursions/", source: "src/app/private-tours/cruise-excursions/page.tsx" },
        ...PRIVATE_TOUR_SLUGS.map((slug) => ({ path: `/private-tours/${slug}/`, source: "src/app/private-tours/[slug]/page.tsx" })),
      ]
    : []),
  ...(ADDRESS_TO_ADDRESS_ENABLED
    ? [
        { path: "/long-distance-transfers/", source: "src/lib/long-distance-content.ts" },
        { path: "/locations/", source: "src/lib/locations-content.ts" },
      ]
    : []),
  {
    path: "/airport-transfers-northern-ireland/",
    source: "src/lib/northern-ireland-airport-transfers-content.ts",
  },
  { path: "/terms/", source: "src/lib/terms.ts" },
  { path: "/cancellation/", source: "shared/cancellation-policy.ts" },
  { path: "/airport-transfer-prices/", source: "src/app/airport-transfer-prices/page.tsx" },
  { path: "/privacy/", source: "src/lib/privacy.ts" },
  { path: "/contact/", source: "src/app/contact/page.tsx" },
  {
    path: "/golf-transfers-northern-ireland/",
    source: "src/lib/golf-transfers-content.ts",
  },
  ...["royal-portrush", "royal-county-down", "lough-erne-resort"].map((slug) => ({
    path: `/golf-transfers-northern-ireland/${slug}/`,
    source: "src/lib/golf-course-pages.ts",
  })),
  {
    path: "/belfast-cruise-terminal-transfers/",
    source: "src/lib/cruise-terminal-content.ts",
  },
  {
    path: "/transfers/business-class-dublin-airport/",
    source: "src/app/transfers/business-class-dublin-airport/page.tsx",
  },
  ...[
    "/transfers/belfast-to-cork/",
    "/transfers/cork-to-belfast/",
    "/transfers/belfast-to-derry/",
    "/transfers/belfast-to-dublin-city/",
    "/transfers/dublin-to-belfast/",
    "/transfers/belfast-dublin-christmas-taxi/",
    "/transfers/7-seater-airport-transfers-belfast/",
    "/transfers/belfast-to-dublin-airport-7-seater/",
    "/transfers/hen-party-transport-belfast/",
    "/transfers/stag-party-transport-belfast/",
    "/transfers/private-group-transfers-belfast/",
  ].map((path) => ({
    path,
    source: `src/app${path}page.tsx`,
  })),
  // /unsubscribe/ is noindex — omit from the sitemap.
  // /book/, /quote/, /manage-booking/, /pay/, /owner/, /driver/, /tip/ omitted.
  // /tip/ is a transactional noindex page. Never list tokenised tip URLs.
  // EMERGE landing stays at the same URL year to year — omit from sitemap when expired (no 301).
  ...(EMERGE_CAMPAIGN_ACTIVE
    ? [{ path: emergeConfig.path, source: "src/lib/emerge-belfast-config.json" }]
    : []),
  // Business Class page on its own (owner approved going live, 15 Nov 2026;
  // mirrors BUSINESS_CLASS_PAGE_PUBLIC_ENABLED in src/lib/bespoke-public.ts).
  { path: "/business-class/", source: "src/app/business-class/page.tsx" },
  // Events page on its own (owner approved 15 Nov 2026; mirrors EVENTS_HUB_PUBLIC_ENABLED).
  { path: "/events/", source: "src/app/events/page.tsx" },
  // Concerts & Events request form: listed only when the site is built with
  // NEXT_PUBLIC_EVENTS_REQUEST_PAGES=1 (owner-approved launch). Off → the page 404s.
  ...(EVENTS_REQUEST_PAGES_ENABLED
    ? [{ path: "/events/transfer-request/", source: "src/app/events/transfer-request/page.tsx" }]
    : []),
  // Business Class request page: its own switch (NEXT_PUBLIC_BESPOKE_PUBLIC_PAGES=1). Off → 404.
  ...(BESPOKE_PUBLIC_PAGES_ENABLED
    ? [{ path: "/business-class-request/", source: "src/app/business-class-request/page.tsx" }]
    : []),
  // /driver/, /owner/, /track/demo/, /test-booking/ intentionally omitted from public sitemap
  ...(TRACKING_DEMO_ENABLED
    ? [{ path: "/track/demo/", source: "src/app/track/demo/page.tsx" }]
    : []),
];

// Track content dependencies as well as the route wrapper. Dates come from commits,
// not build time; content changes in shared FAQs must refresh affected pages too.
function pageContentSources(page) {
  const sharedContent = ["src/lib/data.ts", "shared/cancellation-policy.ts"];
  if (page.path === "/transfers/belfast-to-cork/" || page.path === "/transfers/cork-to-belfast/") {
    return [page.source, "src/lib/cork-transfer-content.ts", "src/components/CorkTransferLanding.tsx"];
  }
  if (page.path === "/transfers/belfast-to-dublin-city/") {
    return [page.source, "src/lib/dublin-city-transfer-content.ts", "src/components/DublinCityTransferLanding.tsx"];
  }
  if (page.path === "/transfers/dublin-to-belfast/") {
    return [page.source, "src/lib/dublin-to-belfast-content.ts", "src/components/DublinCityTransferLanding.tsx"];
  }
  if (page.path === "/transfers/belfast-dublin-christmas-taxi/") {
    return [page.source, "src/lib/christmas-belfast-dublin-content.ts", "src/components/DublinCityTransferLanding.tsx"];
  }
  if (page.path === "/transfers/business-class-dublin-airport/") {
    return [page.source, "src/lib/business-class-dublin-content.ts"];
  }
  if (
    page.path === "/transfers/7-seater-airport-transfers-belfast/" ||
    page.path === "/transfers/belfast-to-dublin-airport-7-seater/" ||
    page.path === "/transfers/hen-party-transport-belfast/" ||
    page.path === "/transfers/stag-party-transport-belfast/" ||
    page.path === "/transfers/private-group-transfers-belfast/"
  ) {
    return [page.source, "src/lib/vito-group-content.ts", "src/components/VitoGroupLanding.tsx"];
  }
  if (page.path === "/") return [page.source, ...sharedContent,
    "src/components/VehiclesSection.tsx", "src/components/PopularBelfastTransfers.tsx",
    "src/components/VitoGroupTransfersSection.tsx"];
  if (page.path.startsWith("/transfers/")) return [page.source, ...sharedContent,
    "src/app/transfers/[slug]/page.tsx", "src/lib/transfer-routes-content.ts",
    "src/lib/transfer-routes-belfast.ts", "src/lib/transfer-routes-batch-3.ts",
    "src/lib/transfer-routes-batch-3b.ts"];
  if (page.path.startsWith("/airports/")) return [page.source, ...sharedContent,
    "src/app/airports/[slug]/page.tsx"];
  if (page.path.startsWith("/locations/") && page.path !== "/locations/")
    return [page.source, ...sharedContent, "src/app/locations/[slug]/page.tsx"];
  return [page.source];
}

// ---------------------------------------------------------------------------
// Owner-PUBLISHED artist / tour landing pages (never drafts)
// ---------------------------------------------------------------------------
// Resolved ONCE per build, here, and written to public/events/tour-pages.json. The pages
// (src/lib/event-tours-build.ts) and this sitemap both use that one list, so they always agree.
//
// A published page must not vanish because the Worker was unreachable for a moment during a
// build. Order: 1. the Worker (three tries); 2. the list the LIVE site was last built with
// (its own /events/tour-pages.json), so published pages are kept; 3. nothing (loud warning).
// A build is never failed here: restoring the main site always comes first.
const PRODUCTION_WORKER_BASE = "https://reimagined-octo-meme.cgr28.workers.dev";
const TOUR_MANIFEST_PATH = join(process.cwd(), "public", "events", "tour-pages.json");
const TOUR_ID = /^[a-z0-9](?:[a-z0-9-]{2,78}[a-z0-9])$/;

async function fetchJson(url, timeoutMs) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function validTours(list) {
  return (Array.isArray(list) ? list : []).filter(
    (t) => t && typeof t.id === "string" && TOUR_ID.test(t.id) && t.seo && typeof t.seo.title === "string" && Array.isArray(t.venues) && Array.isArray(t.performances),
  );
}

async function resolvePublishedTours() {
  if (!EVENTS_REQUEST_PAGES_ENABLED) return { source: "off", tours: [] };
  const base = (process.env.NEXT_PUBLIC_BOOKINGS_API_URL || `${PRODUCTION_WORKER_BASE}/bookings`).replace(/\/bookings\/?$/i, "");
  let lastError = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const data = await fetchJson(`${base}/events/tours/public`, 6000);
      if (data && data.ok === true && Array.isArray(data.tours)) return { source: "worker", tours: validTours(data.tours) };
      lastError = "unexpected answer";
    } catch (error) {
      lastError = error instanceof Error ? error.message : "unknown error";
    }
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
  }
  // Fallback only for the live site (the private preview has no public copy to read).
  if (base === PRODUCTION_WORKER_BASE) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const previous = await fetchJson(`${SITE_URL}/events/tour-pages.json`, 6000);
        const tours = validTours(previous && previous.tours);
        console.warn(`::warning::Tour pages: the Worker could not be reached (${lastError}). Keeping the ${tours.length} page(s) the live site was last built with.`);
        return { source: "live-site-copy", tours };
      } catch {
        /* try once more, then give up */
      }
    }
  }
  console.warn(`::warning::Tour pages: the Worker could not be reached (${lastError}) and no earlier list was available. This build has NO artist / tour pages; rebuild once the Worker answers.`);
  return { source: "unavailable", tours: [] };
}

const resolvedTours = await resolvePublishedTours();
mkdirSync(join(process.cwd(), "public", "events"), { recursive: true });
writeFileSync(
  TOUR_MANIFEST_PATH,
  `${JSON.stringify({ generatedAtMs: Date.now(), source: resolvedTours.source, tours: resolvedTours.tours })}\n`,
);
pages.push(
  ...resolvedTours.tours.map((t) => ({ path: `/events/${t.id}/`, source: "src/components/EventTourPageView.tsx", lastmod: String(t.updatedAt || "").slice(0, 10) })),
);

const urls = pages
  .map((page) => {
    const lastmod = page.lastmod || gitLastModifiedDate(pageContentSources(page));
    return `  <url>
    <loc>${SITE_URL}${page.path}</loc>${lastmod ? `\n    <lastmod>${lastmod}</lastmod>` : ""}
  </url>`;
  })
  .join("\n");

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;

writeFileSync(join(process.cwd(), "public", "sitemap.xml"), xml);
console.log(
  `Wrote sitemap with ${pages.length} URLs (airports ${airportSlugs.length}, town hubs ${townHubSlugs.length}, transfers ${transferSlugs.length}, day trips ${DAY_TRIPS_ENABLED ? "on" : "off"})`,
);
