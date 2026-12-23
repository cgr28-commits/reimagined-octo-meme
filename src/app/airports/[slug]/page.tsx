import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import DriverUpdatesBenefits from "@/components/DriverUpdatesBenefits";
import EmergeDiscoveryPromo from "@/components/EmergeDiscoveryPromo";
import HeroSlideshow from "@/components/HeroSlideshow";
import DriverUpdatesShowcase from "@/components/DriverUpdatesShowcase";
import LandingHeroMedia from "@/components/LandingHeroMedia";
import { LandingPageQuoteCta } from "@/components/LandingPageQuoteCta";
import { SITE } from "@/lib/data";
import { BUSINESS_CLASS_PAGE_PUBLIC_ENABLED } from "@/lib/bespoke-public";
import { LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS } from "@/lib/landing-page-layout";
import {
  AIRPORT_PAGES,
  getAirportPage,
  TOWN_HUB_PAGES,
  TRANSFER_ROUTE_PAGES,
  airportTaxiAnchor,
} from "@/lib/location-pages";
import { getBreadcrumbJsonLd, getFaqPageJsonLd, getServiceAreaJsonLd } from "@/lib/structured-data";
import { withBasePath } from "@/lib/paths";
import GoogleReviewsBadge from "@/components/GoogleReviewsBadge";
import { getAirportDesign3Hero, getAirportDesign3HeroImageUrl } from "@/lib/airport-design3-heroes";

type Props = { params: Promise<{ slug: string }> };

export function generateStaticParams() {
  return AIRPORT_PAGES.map((page) => ({ slug: page.slug }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const page = getAirportPage(slug);
  if (!page) {
    return { title: `Airport Transfer | ${SITE.name}` };
  }
  return {
    title: page.seoTitle ?? `${page.title} | ${SITE.name}`,
    description: page.metaDescription,
    alternates: { canonical: `/airports/${page.slug}/` },
    openGraph: {
      title: page.seoTitle ?? `${page.title} | ${SITE.name}`,
      description: page.metaDescription,
      url: `/airports/${page.slug}/`,
      images: [
        {
          url: withBasePath(`/images/hero/optimized/${page.heroBase}-1920.jpg`),
          width: 1920,
          height: 1080,
          alt: page.heroAlt,
        },
      ],
    },
  };
}

/** Existing FAQ answers shown above the longer travel tips. The wording stays in the FAQ data. */
const EARLY_PRACTICAL_QUESTIONS: Partial<Record<string, readonly string[]>> = {
  BFS: [
    "Where will my driver meet me at Belfast International Airport?",
    "What happens if my flight into Aldergrove is delayed?",
  ],
  BHD: [
    "Where will my driver meet me at Belfast City Airport?",
    "What if my flight into Belfast City is delayed?",
  ],
  DUB: ["What if my flight into Dublin is delayed?"],
};

const D2_AIRPORT_PLACE: Record<string, string> = {
  BFS: "Aldergrove",
  BHD: "Belfast City",
  DUB: "Dublin",
  LDY: "Derry~Londonderry",
};

export default async function AirportTransferPage({ params }: Props) {
  const { slug } = await params;
  const page = getAirportPage(slug);
  if (!page) notFound();

  const relatedRoutes = TRANSFER_ROUTE_PAGES.filter((route) => route.airport.slug === page.slug);
  const orderedRoutes = [
    ...relatedRoutes.filter((route) => route.town.slug === "belfast"),
    ...relatedRoutes.filter((route) => route.town.slug !== "belfast"),
  ];
  const relatedHubs = TOWN_HUB_PAGES.filter((hub) => hub.airportCodes.includes(page.code));
  const breadcrumb = getBreadcrumbJsonLd([
    { name: "Home", path: "/" },
    { name: "Airports", path: "/airports/" },
    { name: page.shortName, path: `/airports/${page.slug}/` },
  ]);
  const serviceLd = getServiceAreaJsonLd({
    name: `${SITE.name} — ${page.title}`,
    description: page.metaDescription,
    path: `/airports/${page.slug}/`,
    areaServed: page.areaServed,
  });
  const faqLd = page.faqs?.length ? getFaqPageJsonLd(page.faqs) : null;
  const earlyQuestions = new Set(EARLY_PRACTICAL_QUESTIONS[page.code] ?? []);
  const earlyFaqs = (page.faqs ?? []).filter((faq) => earlyQuestions.has(faq.question));
  const laterFaqs = (page.faqs ?? []).filter((faq) => !earlyQuestions.has(faq.question));
  const design3Hero = getAirportDesign3Hero(page.slug);

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumb) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(serviceLd) }}
      />
      {faqLd ? (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(faqLd) }}
        />
      ) : null}
      <Header />
      <main className={LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS}>
        {/* Quote tool first: same Design 3 hero shell as the homepage. */}
        <HeroSlideshow
          heading={page.title}
          headingSubject={page.title.includes(page.name) ? page.name : page.shortName}
          intro={`Pre-booked, fixed-price transfers to and from ${page.shortName}. ${page.durationNote}`}
          journey={{ airportCode: page.code, direction: "to-airport" }}
          airportQuickPicks
          {...(design3Hero
            ? {
                design3TownHero: true,
                desktopRoomy: true,
                design3HeroImageUrl: getAirportDesign3HeroImageUrl(page.slug),
              }
            : {})}
        />
        {/* Homepage "Book. Stay informed. Relax." showcase, once per hub, directly under the quote tool
            (owner, 18 Dec 2026; above the photo card since 23 Dec 2026). */}
        <DriverUpdatesShowcase />
        {/* Design 3: photograph lives in the quote hero — no separate airport photo card. */}
        {!design3Hero ? (
          <div data-d2-airport-photo data-d2-badge={`${page.code} · ${D2_AIRPORT_PLACE[page.code] ?? page.shortName}`}>
            <LandingHeroMedia baseName={page.heroBase} alt={page.heroAlt} variant="airport" />
          </div>
        ) : null}

        <div className="mx-auto max-w-3xl px-4 sm:px-6 lg:px-8">
          <Link
            href="/airports/"
            className="relative z-10 mt-6 inline-flex min-h-11 items-center gap-2 text-sm text-white/70 transition-colors hover:text-emerald"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden>
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
            </svg>
            All airports
          </Link>

          {/* Mobile Design 2 only (hidden elsewhere by CSS). */}
          <nav aria-label="Breadcrumb" className="hidden" data-d2-crumb>
            <Link href="/">Home</Link> <span aria-hidden="true">›</span> <Link href="/airports/">Airports</Link>{" "}
            <span aria-hidden="true">›</span> <span aria-current="page">{page.shortName}</span>
          </nav>
          <header className="mt-6" data-d2-airport-head>
            <p className="text-sm font-semibold uppercase tracking-widest text-emerald">
              {page.code} · Airport transfers
            </p>
            <p className="hidden" data-d2-airport-sub>
              Pre-booked, fixed-price transfers to and from {D2_AIRPORT_PLACE[page.code] ?? page.shortName}. {page.durationNote}
            </p>
            <div className="mt-4 flex flex-wrap items-center gap-4 text-sm">
              <span className="rounded-lg bg-emerald/15 px-3 py-1 font-semibold text-emerald">
                {page.fromPriceLabel}
              </span>
              <span className="text-white/50">{page.durationNote}</span>
            </div>
            <p className="mt-6 text-lg leading-relaxed text-white/70" data-airport-intro>{page.intro}</p>
            <div className="mt-6">
              <LandingPageQuoteCta />
            </div>
            <div className="mt-5">
              <GoogleReviewsBadge />
            </div>
          </header>
        </div>


        <div className="mx-auto max-w-3xl px-4 sm:px-6 lg:px-8">
          {/* Mobile Design 2 shows the longer introduction after the quote form. */}
          <p className="hidden" data-d2-airport-intro-after>{page.intro}</p>
          {page.code === "BFS" || page.code === "BHD" ? (
            <p className="mt-2 rounded-2xl border border-white/10 bg-white/[0.03] px-5 py-4 text-sm leading-relaxed text-white/70">
              {page.code === "BFS"
                ? "Flying from George Best Belfast City Airport (BHD) instead? See our "
                : "Flying from Belfast International Airport (Aldergrove, BFS) instead? See our "}
              <Link
                href={page.code === "BFS" ? "/airports/belfast-city/" : "/airports/belfast-international/"}
                className="font-semibold text-emerald underline underline-offset-4"
              >
                {page.code === "BFS" ? "Belfast City Airport taxi" : "Belfast International Airport taxi"}
              </Link>{" "}
              page. Belfast International is at Aldergrove, north-west of the city; Belfast City Airport
              is beside the harbour in east Belfast. For Dublin Airport, see our{" "}
              <Link href="/transfers/belfast-to-dublin-airport/" className="font-semibold text-emerald underline underline-offset-4">
                Belfast to Dublin Airport taxi
              </Link>{" "}
              and{" "}
              <Link href="/transfers/dublin-airport-to-belfast/" className="font-semibold text-emerald underline underline-offset-4">
                Dublin Airport to Belfast taxi
              </Link>{" "}
              pages.
            </p>
          ) : null}
          {page.code === "DUB" ? (
            <section className="mt-8 space-y-6 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
              <div>
                <h2 className="text-lg font-bold text-white">Travelling to Dublin Airport</h2>
                <p className="mt-3 text-sm leading-relaxed text-white/70">
                  For a departure, use your Northern Ireland home, hotel or business address as Pickup location
                  and Dublin Airport as Drop-off location. Check Terminal 1 or Terminal 2 with your airline.
                  Book the time you need to be collected, allowing for the road journey, traffic and your
                  airline’s check-in and bag-drop requirements. Our{" "}
                  <Link href="/transfers/belfast-to-dublin-airport/" className="text-emerald underline underline-offset-4">Belfast to Dublin Airport taxi</Link>{" "}
                  page covers the Belfast departure route in more detail.
                </p>
              </div>
              <div>
                <h2 className="text-lg font-bold text-white">Arriving at Dublin Airport</h2>
                <p className="mt-3 text-sm leading-relaxed text-white/70">
                  For a collection, use “Swap pickup and drop-off” to put Dublin Airport in Pickup location,
                  then enter your Northern Ireland destination and flight arrival time. Add your flight number when completing the
                  booking and share your arrival terminal when known. After collecting your luggage, follow
                  the meeting point confirmed by your driver for Terminal 1 or Terminal 2. A pre-booked
                  collection has its own instructions; do not assume the public taxi rank is your meeting point.
                  Landing at Dublin and heading north? See our{" "}
                  <Link href="/transfers/dublin-airport-to-belfast/" className="text-emerald underline underline-offset-4">Dublin Airport to Belfast taxi</Link>{" "}
                  page for that direction.
                </p>
              </div>
              <div>
                <h2 className="text-lg font-bold text-white">Booking your vehicle and luggage</h2>
                <p className="mt-3 text-sm leading-relaxed text-white/70">
                  Select and confirm both address suggestions, then enter your travel date, time, everyone travelling and all suitcases
                  before choosing “Get My Fixed Price”. Review the vehicle options and luggage allowance shown
                  with your quote. If you have oversized bags or unusual luggage, ask us to confirm suitability
                  before booking. Add your contact details at the booking stage.
                </p>
              </div>
              <div>
                <h2 className="text-lg font-bold text-white">Fixed-price quotes, tolls and return bookings</h2>
                <p className="mt-3 text-sm leading-relaxed text-white/70">
                  Your Dublin Airport quote includes applicable M1 tolls and any airport pickup or parking
                  allowance shown in the breakdown. Vehicle supplements form part of the journey fare; review
                  the total for your selected vehicle before booking. Choose Return to book both directions
                  together on one booking. Any applicable time-of-day or seasonal pricing is already included
                  in the quoted total.
                </p>
              </div>
            </section>
          ) : null}

          {page.code === "BFS" ? (
            <section className="mt-8 space-y-6 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
              <p className="text-sm leading-relaxed text-white/70">
                Popular Belfast International routes: <Link href="/transfers/belfast-to-belfast-international/" className="text-emerald underline underline-offset-4">Belfast</Link>,{" "}
                <Link href="/transfers/newtownabbey-to-belfast-international/" className="text-emerald underline underline-offset-4">Newtownabbey</Link>,{" "}
                <Link href="/transfers/antrim-to-belfast-international/" className="text-emerald underline underline-offset-4">Antrim</Link>,{" "}
                <Link href="/transfers/lisburn-to-belfast-international/" className="text-emerald underline underline-offset-4">Lisburn</Link> and{" "}
                <Link href="/transfers/ballymena-to-belfast-international/" className="text-emerald underline underline-offset-4">Ballymena to Belfast International Airport</Link>.
              </p>
              <div>
                <h2 className="text-lg font-bold text-white">Aldergrove Airport pickups and where to meet your driver</h2>
                <p className="mt-3 text-sm leading-relaxed text-white/70">
                  There is no airport pickup charge when your driver meets you at the Long Stay car park. If you would
                  rather be collected beside the terminal, choose Express Pick-Up in the quote and the airport&apos;s charge is included in your fixed price.
                  Collect your luggage first, then follow the collection instructions in your booking confirmation.
                  Business Class airport pickups include Meet &amp; Greet with a name board in arrivals.
                </p>
              </div>
              <div>
                <h2 className="text-lg font-bold text-white">Flight delays and waiting time</h2>
                <p className="mt-3 text-sm leading-relaxed text-white/70">
                  Add your flight number when completing the booking. We monitor inbound flights where possible and
                  adjust the collection to the actual landing time, so a late arrival does not mean starting again.
                  Airport pickups include up to 60 minutes complimentary waiting for passport control and baggage
                  reclaim. Waiting beyond that may be charged.
                </p>
              </div>
              <div>
                <h2 className="text-lg font-bold text-white">Early morning flights from Belfast International</h2>
                <p className="mt-3 text-sm leading-relaxed text-white/70">
                  Early departures are a regular part of this route. Book ahead and enter the time you want to be
                  collected, not your flight departure time. Work back from your airline&apos;s check-in and bag-drop
                  times, then allow around 30 minutes from Belfast city centre in normal traffic and longer from towns
                  further out. The M2 and A57 are busiest at morning and evening peak times.
                </p>
              </div>
              <div>
                <h2 className="text-lg font-bold text-white">Belfast city centre to Belfast International Airport</h2>
                <p className="mt-3 text-sm leading-relaxed text-white/70">
                  Aldergrove is north-west of the city, and the usual line is the M2, then the A57 from the Templepatrick junction. We run it in both
                  directions for city-centre hotels, offices and homes. Arriving by train or coach first? We can collect
                  you for the airport from <Link href="/belfast-grand-central-station-taxi/" className="text-emerald underline underline-offset-4">Belfast Grand Central Station</Link> too.
                </p>
              </div>
              <div>
                <h2 className="text-lg font-bold text-white">Hotel and home transfers</h2>
                <p className="mt-3 text-sm leading-relaxed text-white/70">
                  Every transfer is door to door. For a hotel, enter its full name and choose the matching address
                  suggestion. For a home, use the full street address, with the house name or townland for rural
                  pickups. Choose Return to book the journey home on the same booking.
                </p>
              </div>
              <div>
                <h2 className="text-lg font-bold text-white">How the fixed price and airport access charges work</h2>
                <p className="mt-3 text-sm leading-relaxed text-white/70">
                  Enter your pickup and destination, travel date, time, passengers and suitcases, then choose
                  “Get My Fixed Price”. You see the total for each suitable vehicle before you book. The breakdown shows
                  any airport access charge separately, and it is already included in the total. Where the quote
                  offers an area with no airport charge, choosing it removes the Express charge. Read more about{" "}
                  <Link href="/airport-transfer-prices/" className="text-emerald underline underline-offset-4">how airport transfer prices work</Link>.
                </p>
              </div>
            </section>
          ) : null}

          {page.code === "BHD" ? (
            <section className="mt-8 space-y-6 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
              <div>
                <h2 className="text-lg font-bold text-white">George Best Belfast City Airport: a short city transfer</h2>
                <p className="mt-3 text-sm leading-relaxed text-white/70">
                  BHD sits beside the harbour in east Belfast, so most journeys are short hops rather than motorway runs.
                  Allow around 15 minutes to a city-centre hotel in normal traffic, and more when the Sydenham Bypass is
                  busy. See the <Link href="/transfers/belfast-to-belfast-city/" className="text-emerald underline underline-offset-4">Belfast to Belfast City Airport transfer</Link> page
                  for the city route, or choose a <Link href="/transfers/holywood-to-belfast-city-airport/" className="text-emerald underline underline-offset-4">Holywood airport transfer</Link> or a{" "}
                  <Link href="/transfers/bangor-to-belfast-city-airport/" className="text-emerald underline underline-offset-4">Bangor airport transfer</Link>.
                </p>
              </div>
              <div>
                <h2 className="text-lg font-bold text-white">City centre and Titanic Quarter connections</h2>
                <p className="mt-3 text-sm leading-relaxed text-white/70">
                  Titanic Quarter is on the same side of the river as the airport, and the Cathedral Quarter and city
                  centre are just beyond it. Enter the full name of your hotel, office or venue, because Titanic Quarter
                  addresses are spread out. For a train or coach connection, choose Belfast Grand Central Station as your
                  pickup or destination.
                </p>
              </div>
              <div>
                <h2 className="text-lg font-bold text-white">Business trips and hotel stays</h2>
                <p className="mt-3 text-sm leading-relaxed text-white/70">
                  Flying in for a meeting and home again the same day? Choose Return and book both journeys together, each
                  with its own pickup time. For visiting colleagues or clients, <Link href="/business-class/" className="text-emerald underline underline-offset-4">Business Class</Link>{" "}
                  airport pickups include Meet &amp; Greet with a name board for up to three passengers.
                </p>
              </div>
              <div>
                <h2 className="text-lg font-bold text-white">Collection at Belfast City Airport</h2>
                <p className="mt-3 text-sm leading-relaxed text-white/70">
                  Enter BHD as your pickup and your home, hotel or office as the destination, then add your flight number
                  when completing the booking. The Express Pick-Up &amp; Drop-Off area and the car parks have different
                  meeting points, so follow the instructions for the option you booked. Airport pickups include up to 60
                  minutes complimentary waiting.
                </p>
              </div>
              <div>
                <h2 className="text-lg font-bold text-white">Fixed fares and airport access charges</h2>
                <p className="mt-3 text-sm leading-relaxed text-white/70">
                  Enter your pickup and destination, travel date, time, passengers and suitcases to receive your
                  fixed-price quote. Applicable airport access charges are included in the total, so there is nothing to
                  add at the airport. A short journey still has a fixed price: the meter never runs while you sit in
                  traffic.
                </p>
              </div>
            </section>
          ) : null}

          <section className="mt-10 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
            <h2 className="text-lg font-bold text-white">What&apos;s included</h2>
            <ul className="mt-4 list-disc space-y-2 pl-5 text-sm leading-relaxed text-white/65">
              {page.highlights.map((item) => (
                <li key={item}>{item}</li>
              ))}
              {page.slug === "dublin" ? (
                <li>
                  <Link
                    href="/transfers/business-class-dublin-airport/"
                    className="text-emerald hover:text-emerald-light"
                  >
                    Business Class
                  </Link>{" "}
                  airport pickups include Meet &amp; Greet with a name board
                </li>
              ) : null}
              {BUSINESS_CLASS_PAGE_PUBLIC_ENABLED &&
              (page.slug === "belfast-international" || page.slug === "belfast-city" || page.slug === "dublin") ? (
                <li>
                  For meetings, visiting guests and corporate travel, see our{" "}
                  <Link href="/business-class/" className="text-emerald hover:text-emerald-light">
                    {page.slug === "dublin" ? "executive transfers to and from Dublin Airport" : "Business Class executive airport transfers"}
                  </Link>
                </li>
              ) : null}
            </ul>
          </section>

          <DriverUpdatesBenefits className="mt-8" />

          {earlyFaqs.length > 0 ? (
            <section className="mt-8 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
              <h2 className="text-lg font-bold text-white">Meeting point, delays and waiting</h2>
              <dl className="mt-4 space-y-5">
                {earlyFaqs.map((faq) => (
                  <div key={faq.question}>
                    <dt className="text-sm font-semibold text-white">{faq.question}</dt>
                    <dd className="mt-1.5 text-sm leading-relaxed text-white/65">{faq.answer}</dd>
                  </div>
                ))}
              </dl>
              <p className="mt-5 text-sm leading-relaxed text-white/65">
                <Link href="/airport-transfer-prices/" className="text-emerald underline underline-offset-4">
                  How airport transfer prices work
                </Link>
                , including waiting time, tolls and cancellation.
              </p>
            </section>
          ) : null}

          <section className="mt-8 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
            <h2 className="text-lg font-bold text-white">Local tips for {page.shortName}</h2>
            <ul className="mt-4 space-y-3 text-sm leading-relaxed text-white/65">
              {page.localTips.map((tip) => (
                <li key={tip} className="flex gap-3">
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald" aria-hidden />
                  <span>{tip}</span>
                </li>
              ))}
            </ul>
          </section>

          {laterFaqs.length ? (
            <section className="mt-8 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
              <h2 className="text-lg font-bold text-white">{airportTaxiAnchor(page)} FAQs</h2>
              <dl className="mt-4 space-y-5">
                {laterFaqs.map((faq) => (
                  <div key={faq.question}>
                    <dt className="text-sm font-semibold text-white">{faq.question}</dt>
                    <dd className="mt-1.5 text-sm leading-relaxed text-white/65">{faq.answer}</dd>
                  </div>
                ))}
              </dl>
              {page.code === "BFS" || page.code === "BHD" ? (
                <p className="mt-5 text-sm text-white/55">
                  Flying from the other Belfast airport? See our{" "}
                  <Link
                    href={page.code === "BFS" ? "/airports/belfast-city/" : "/airports/belfast-international/"}
                    className="text-emerald underline underline-offset-4"
                  >
                    {page.code === "BFS" ? "Belfast City Airport taxi" : "Belfast International Airport taxi"}
                  </Link>{" "}
                  guide.
                </p>
              ) : null}
            </section>
          ) : null}

          {["belfast-international", "belfast-city", "dublin"].includes(page.slug) && (
            <section className="mt-8 rounded-2xl border border-white/10 p-6">
              <h2 className="text-lg font-bold text-white">Connecting with a train or coach?</h2>
              <p className="mt-3 text-sm text-white/70">Arrange a pre-booked transfer between {page.shortName} and <Link href="/belfast-grand-central-station-taxi/" className="text-emerald underline underline-offset-4">Belfast Grand Central Station</Link>, in either direction. Read the station collection guidance and get a quote before booking.</p>
            </section>
          )}

          {relatedHubs.length > 0 ? (
            <section className="mt-8">
              <h2 className="text-lg font-bold text-white">Towns we serve for {page.shortName}</h2>
              <ul className="mt-4 grid gap-2 sm:grid-cols-2">
                {relatedHubs.map((hub) => (
                  <li key={hub.slug}>
                    <Link
                      href={`/locations/${hub.slug}/`}
                      className="block rounded-xl border border-white/10 bg-white/[0.03] px-4 py-3 text-sm text-white/75 transition-colors hover:border-emerald/40 hover:text-emerald"
                    >
                      {hub.town.name} airport taxis
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {relatedRoutes.length > 0 ? (
            <section className="mt-8">
              <h2 className="text-lg font-bold text-white">Popular routes {page.code === "DUB" ? "to and from" : "to"} {page.shortName}</h2>
              <ul className="mt-4 grid gap-2 sm:grid-cols-2">
                {orderedRoutes.map((route) => (
                  <li key={route.slug}>
                    <Link
                      href={`/transfers/${route.slug}/`}
                      className="block rounded-xl border border-white/10 bg-white/[0.03] px-4 py-3 text-sm text-white/75 transition-colors hover:border-emerald/40 hover:text-emerald"
                    >
                      {route.direction === "from-airport"
                        ? `${page.shortName} to ${route.town.name}`
                        : `${route.town.name} to ${page.shortName}`}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {page.slug === "belfast-international" ||
          page.slug === "belfast-city" ||
          page.slug === "dublin" ? (
            <EmergeDiscoveryPromo />
          ) : null}
        </div>

      </main>
      <Footer />
    </>
  );
}
