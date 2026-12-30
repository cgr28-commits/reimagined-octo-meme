import type { Metadata } from "next";
// White page and navy quote card, as on the home page (#1391). Every rule starts from <main data-white-quote>.
import "../../home-white-canvas.css";
import "../../white-quote-pages.css";
import { getLandingIdentity } from "@/lib/landing-identity";
import Link from "@/components/PageLink";
import { notFound, permanentRedirect } from "next/navigation";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import EmergeDiscoveryPromo from "@/components/EmergeDiscoveryPromo";
import LandingBreadcrumbs from "@/components/LandingBreadcrumbs";
import LandingCtaRow from "@/components/LandingCtaRow";
import GoogleReviewsBadge from "@/components/GoogleReviewsBadge";
import LandingHeroMedia from "@/components/LandingHeroMedia";
import HeroSlideshow from "@/components/HeroSlideshow";
import DriverUpdatesShowcase from "@/components/DriverUpdatesShowcase";
import FromAirportText from "@/components/FromAirportText";
import { LandingPageQuoteCta } from "@/components/LandingPageQuoteCta";
import { LANDING_WHY_BOOK } from "@/lib/landing-why-book";
import { firstSentence, LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS } from "@/lib/landing-page-layout";
import { SITE } from "@/lib/data";
import { AIRPORTS_FRAMED_PHOTO_PRELOAD } from "@/lib/homepage-hero-preload";
import { DUBLIN_JOURNEY_LINKS } from "@/lib/dublin-journey-links";
import {
  getTownHubByTownSlug,
  getTransferRoutePage,
  getTransferStaticSlugs,
  TOWN_HUB_PAGES,
  TRANSFER_ROUTE_PAGES,
} from "@/lib/location-pages";
import { withBasePath } from "@/lib/paths";
import { townHeadingName } from "@/lib/town-heading-names";
import { getBreadcrumbJsonLd, getFaqPageJsonLd, getServiceAreaJsonLd } from "@/lib/structured-data";

type Props = { params: Promise<{ slug: string }> };

/**
 * These document titles are already a full route query. The brand suffix is
 * what pushed them past a sensible length, so metadata omits it. H1 stays page.h1.
 */
const TRANSFER_TITLES_WITHOUT_BRAND_SUFFIX = new Set([
  "ballyclare-to-belfast-international",
  "belfast-to-dublin-airport",
  "carrickfergus-to-belfast-international",
  "dublin-airport-to-belfast",
  "glengormley-to-belfast-international",
  "hillsborough-to-belfast-international",
  "newtownabbey-to-belfast-international",
  "newtownards-to-belfast-international",
  "whiteabbey-to-belfast-international",
]);

/**
 * Google Ads landing pages: the quote form sits directly under the heading so a
 * visitor on a phone sees it without scrolling. The long intro moves below it.
 */
const QUOTE_FIRST_LEDE: Record<string, string> = {
  "belfast-to-dublin-airport":
    "Door to door from your Belfast address to Dublin Airport in around 2 hours. Fixed price before you pay, M1 tolls included.",
  "dublin-airport-to-belfast":
    "Met in Arrivals at Dublin Airport and driven door to door to Belfast in around 2 hours. Fixed price, flight tracked, M1 tolls included and up to 60 minutes’ free waiting.",
};

function transferDocumentTitle(page: { slug: string; title: string }) {
  if (TRANSFER_TITLES_WITHOUT_BRAND_SUFFIX.has(page.slug)) return page.title;
  return `${page.title} | ${SITE.name}`;
}

export function generateStaticParams() {
  return getTransferStaticSlugs().map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const page = getTransferRoutePage(slug);
  if (!page) {
    return { title: `Airport Transfer | ${SITE.name}` };
  }
  const documentTitle = transferDocumentTitle(page);
  return {
    title: documentTitle,
    description: page.metaDescription,
    alternates: { canonical: `/transfers/${page.slug}/` },
    openGraph: {
      title: documentTitle,
      description: page.metaDescription,
      url: `/transfers/${page.slug}/`,
      images: [
        {
          url: withBasePath(`/images/hero/optimized/${page.airport.heroBase}-1920.jpg`),
          width: 1920,
          height: 1080,
          alt: page.airport.heroAlt,
        },
      ],
    },
  };
}

export default async function TransferRoutePage({ params }: Props) {
  const { slug } = await params;
  const page = getTransferRoutePage(slug);
  if (!page) notFound();
  if (page.slug !== slug) {
    permanentRedirect(`/transfers/${page.slug}/`);
  }

  const isLanding = Boolean(page.journeyInfo);
  const isFromAirport = page.direction === "from-airport";
  const hubHref = page.hubSlug ? `/locations/${page.hubSlug}/` : "/locations/";
  const whatsappMessage = isFromAirport
    ? `Hi, I'd like a taxi from ${page.airport.name} to ${page.town.name}.`
    : `Hi, I'd like a taxi from ${page.town.name} to ${page.airport.name}.`;
  const otherFromTown = TRANSFER_ROUTE_PAGES.filter(
    (route) => route.town.slug === page.town.slug && route.slug !== page.slug,
  );
  const breadcrumbItems = page.hubSlug
    ? [
        { name: "Home", path: "/" },
        { name: "Locations", path: "/locations/" },
        { name: page.town.name, path: hubHref },
        { name: page.airport.shortName, path: `/transfers/${page.slug}/` },
      ]
    : [
        { name: "Home", path: "/" },
        { name: page.airport.shortName, path: `/airports/${page.airport.slug}/` },
        {
          name: isFromAirport
            ? `${page.airport.shortName} to ${page.town.name}`
            : `${page.town.name} transfers`,
          path: `/transfers/${page.slug}/`,
        },
      ];
  const breadcrumb = getBreadcrumbJsonLd(breadcrumbItems);
  const serviceLd = getServiceAreaJsonLd({
    name: `${SITE.name} — ${page.title}`,
    description: page.metaDescription,
    path: `/transfers/${page.slug}/`,
    areaServed: [page.town.name, page.airport.name, "Northern Ireland"],
  });
  const faqLd = page.faqs?.length ? getFaqPageJsonLd(page.faqs) : null;
  const quoteFirstLede = QUOTE_FIRST_LEDE[page.slug];
  const identity = getLandingIdentity(page.slug);
  const introDetails = (
    <>
      <p className="mt-6 text-lg leading-relaxed text-white/70">{page.intro}</p>
      {page.airport.code === "DUB" && page.town.slug === "belfast" ? (
        <p className="mt-4 text-sm leading-relaxed text-white/70">
          {isFromAirport
            ? "This is your arrival transfer from Dublin Airport to Belfast. "
            : "This is your departure transfer from Belfast to Dublin Airport. "}
          For Terminal 1 and Terminal 2 collection guidance, luggage and booking steps, see our{" "}
          <Link href="/airports/dublin/" className="text-emerald underline underline-offset-4">Dublin Airport transfer guide</Link>.
        </p>
      ) : null}
      {page.slug === "belfast-to-dublin-airport" || page.slug === "dublin-airport-to-belfast" ? (
        <div className="mt-5 rounded-2xl border border-emerald/30 bg-emerald/10 px-4 py-4">
          {/* "text-white/95", not "text-white": inside the white intro card on phones and tablets only the
              "text-white/NN" classes are turned dark, so a plain text-white heading was white on pale green. */}
          <p className="text-sm font-semibold text-white/95">Travelling for business?</p>
          <p className="mt-1 text-sm leading-relaxed text-white/75">
            Upgrade to{" "}
            <Link href="/transfers/business-class-dublin-airport/" className="font-semibold text-emerald underline underline-offset-4">
              Business Class between Belfast and Dublin Airport
            </Link>
            {isFromAirport
              ? ": a premium executive vehicle, luggage assistance, bottled water and phone charging, with Meet & Greet and a name board when we collect you from Dublin Airport."
              : ": a premium executive vehicle, luggage assistance, bottled water and phone charging on the way to your terminal. Meet & Greet with a name board is for airport collections, so it comes with the journey home if you add a return."}
          </p>
        </div>
      ) : null}
      {page.airport.code === "BFS" ? (
        <p className="mt-4 text-sm leading-relaxed text-white/70">
          Planning your {page.town.name} journey? Our{" "}
          <Link href="/airports/belfast-international/" className="text-emerald underline underline-offset-4">Belfast International Airport transfer guide</Link>{" "}
          explains departures, Aldergrove pickups and how airport access charges appear in your quote.
        </p>
      ) : null}
      {page.airport.code === "BHD" ? (
        <p className="mt-4 text-sm leading-relaxed text-white/70">
          This page covers your {page.town.name} route. For George Best Belfast City Airport (BHD)
          collection options and help booking an arrival or departure, read our{" "}
          <Link href="/airports/belfast-city/" className="text-emerald underline underline-offset-4">Belfast City Airport taxi and transfer guide</Link>.
        </p>
      ) : null}
      {isLanding ? (
        <LandingCtaRow
          quoteLabel="Get Your Fixed Quote"
          whatsappMessage={whatsappMessage}
        />
      ) : (
        <div className="mt-6">
          <LandingPageQuoteCta />
        </div>
      )}
    </>
  );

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
      {/* Phones: the home page's hero picture starts with the page, as it does there. */}
      {identity?.homepageHero ? (
        <link
          rel="preload"
          as="image"
          href={withBasePath(AIRPORTS_FRAMED_PHOTO_PRELOAD.href)}
          type={AIRPORTS_FRAMED_PHOTO_PRELOAD.type}
          media={AIRPORTS_FRAMED_PHOTO_PRELOAD.media}
          fetchPriority="high"
        />
      ) : null}
      <Header />
      <main className={LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS} data-white-quote="">
        {/* Quote tool first: the same quote hero as the homepage, with this route's heading. */}
        <HeroSlideshow
          heading={
            page.direction === "to-airport" ? (
              <FromAirportText
                text={page.h1}
                fromAirportText={`${page.airport.name} to ${townHeadingName(page.town)} Taxi`}
                highlight={identity?.headingHighlight?.toAirport ?? (page.h1.includes(page.airport.name) ? page.airport.name : page.airport.shortName)}
                fromAirportHighlight={identity?.headingHighlight?.fromAirport ?? townHeadingName(page.town)}
                twoWay
              />
            ) : (
              <FromAirportText text={page.h1} highlight={identity?.headingHighlight?.fromAirport ?? page.town.name} twoWay />
            )
          }
          intro={quoteFirstLede ?? firstSentence(page.intro)}
          introFromAirport={
            page.direction === "to-airport"
              ? `Fixed-price taxi from ${page.airport.name} to ${page.town.name}. We track your flight, and up to 60 minutes' waiting is included.`
              : undefined
          }
          {...(identity
            ? { heroBackground: identity.heroBackground, showRotatingCards: identity.showRotatingCards }
            : {})}
          {...(identity?.homepageHero ? { desktopRoomy: true, heroBackgroundFrom: 1200 } : {})}
          {...(identity?.design3HeroImageUrl
            ? { design3TownHero: true, desktopRoomy: true, design3HeroImageUrl: identity.design3HeroImageUrl, morePhoto: identity.design3HeroDaylight ? ("day" as const) : true, photoFocus: identity.design3HeroFocus }
            : {})}
          journeyLinks={DUBLIN_JOURNEY_LINKS[page.slug]}
          airportQuickPicks
          // Belfast's own airport pages only: the prices are measured from Belfast city centre, not from other towns.
          startingPrices={page.town.slug === "belfast" ? { place: page.airport.code, homeFirst: page.direction !== "to-airport" } : undefined}
          journey={{
            airportCode: page.airport.code,
            direction: page.direction,
            // Only the airport is pre-filled (it is an exact, confirmed place). The town box
            // starts empty so it never looks filled in while the price button is still locked.
          }}
        />
        {/* Shared homepage showcase directly beneath the quote tool. */}
        <DriverUpdatesShowcase />
        {identity?.homepageHero ? (
          // One picture per device: this band keeps the photo's words without a second photo.
          identity.photoCaption ? (
            <div data-landing-hero className="bg-navy">
              <div data-landing-photo-caption className="mx-auto max-w-3xl px-4 py-6 sm:px-6 lg:px-8">
                <p className="text-lg font-bold text-white sm:text-xl">{identity.photoCaption.title}</p>
                <p className="mt-1 max-w-xl text-sm leading-relaxed text-white/85 sm:text-base">{identity.photoCaption.text}</p>
              </div>
            </div>
          ) : null
        ) : identity ? (
          // Prototype: the page photo shows on phones too, with its own short caption.
          <LandingHeroMedia baseName={page.airport.heroBase} alt={page.airport.heroAlt} caption={identity.photoCaption} />
        ) : quoteFirstLede ? (
          <div className="hidden sm:block">
            <LandingHeroMedia baseName={page.airport.heroBase} alt={page.airport.heroAlt} />
          </div>
        ) : (
          <LandingHeroMedia baseName={page.airport.heroBase} alt={page.airport.heroAlt} />
        )}

        <div className="mx-auto max-w-3xl px-4 sm:px-6 lg:px-8">
          {isLanding && page.hubSlug ? (
            <LandingBreadcrumbs
              items={[
                { name: "Home", href: "/" },
                { name: "Locations", href: "/locations/" },
                { name: page.town.name, href: hubHref },
                { name: page.airport.shortName },
              ]}
            />
          ) : isLanding ? (
            <LandingBreadcrumbs
              items={[
                { name: "Home", href: "/" },
                { name: page.airport.shortName, href: `/airports/${page.airport.slug}/` },
                {
                  name: isFromAirport
                    ? `${page.airport.shortName} to ${page.town.name}`
                    : `${page.town.name} transfers`,
                },
              ]}
            />
          ) : (
            <Link
              href={`/airports/${page.airport.slug}/`}
              className="relative z-10 -mt-8 inline-flex min-h-11 items-center gap-2 text-sm text-white/70 transition-colors hover:text-emerald"
            >
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden>
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
              </svg>
              {page.airport.shortName} transfers
            </Link>
          )}

          {identity?.keyFacts ? (
            <section
              data-landing-summary
              className="mt-6 rounded-3xl bg-white p-6 shadow-[0_18px_40px_-24px_rgba(7,28,56,0.35)] ring-1 ring-navy/5 sm:p-8"
            >
              <p className="text-xs font-bold uppercase tracking-[0.18em] text-emerald">
                {isFromAirport ? `${page.airport.shortName} · ${page.town.name}` : `${page.town.name} · ${page.airport.code}`}
              </p>
              {quoteFirstLede ? (
                <p className="mt-3 text-xl font-semibold leading-snug text-navy sm:text-2xl">{quoteFirstLede}</p>
              ) : null}
              <ul className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2">
                {identity.keyFacts.map((fact) => (
                  <li key={fact} className="flex items-center gap-3 rounded-2xl bg-[#F4F7FA] px-4 py-3 text-[0.95rem] font-semibold text-navy">
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-emerald/15 text-emerald" aria-hidden>
                      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                      </svg>
                    </span>
                    {fact}
                  </li>
                ))}
              </ul>
              <div className="mt-6 flex flex-col gap-4 border-t border-navy/10 pt-5 sm:flex-row sm:items-center sm:justify-between">
                {quoteFirstLede ? (
                  <p className="text-navy">
                    <span className="block text-xs font-semibold uppercase tracking-wider text-navy/60">Fixed price</span>
                    <span className="text-3xl font-extrabold text-emerald">Instant quote</span>
                    <span className="mt-1 block text-sm text-navy/70">
                      {isFromAirport
                        ? `Enter your ${page.town.name} address, travel date, flight arrival time, passengers and suitcases in the quote box for your exact price.`
                        : "Enter your address, travel date, time, passengers and suitcases in the quote box for your exact price."}
                    </span>
                  </p>
                ) : null}
                <GoogleReviewsBadge />
              </div>
            </section>
          ) : (
          <header className="mt-6">
            <p className="text-sm font-semibold uppercase tracking-widest text-emerald">
              {isFromAirport
                ? `${page.airport.shortName} · ${page.town.name}`
                : `${page.town.name} · ${page.airport.code}`}
            </p>
            {quoteFirstLede ? (
              <>
                <p className="mt-4 text-lg leading-relaxed text-white/80">{quoteFirstLede}</p>
                <p className="mt-3 text-base font-semibold text-emerald">
                  Enter your address, travel date, time, passengers and suitcases above for your exact fixed price.
                </p>
              </>
            ) : (
              introDetails
            )}
            <div className="mt-5">
              <GoogleReviewsBadge />
            </div>
          </header>
          )}
        </div>


        {quoteFirstLede ? (
          identity?.keyFacts ? (
            <div className="mx-auto mb-8 mt-6 max-w-3xl px-4 sm:px-6 lg:px-8">
              <div data-landing-intro-card className="rounded-3xl bg-white p-6 ring-1 ring-navy/5 sm:p-8 [&>p:first-child]:mt-0 [&_p]:text-navy/80 [&>p:first-child]:text-base [&>p:first-child]:leading-7">{introDetails}</div>
            </div>
          ) : (
            <div className="mx-auto mb-8 max-w-3xl px-4 sm:px-6 lg:px-8">{introDetails}</div>
          )
        ) : null}

        <div className="mx-auto max-w-3xl px-4 sm:px-6 lg:px-8">
          <section className="mb-8 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
            <h2 className="text-lg font-bold text-white">Vehicles, luggage and airport access</h2>
            <p className="mt-4 text-sm leading-relaxed text-white/65">
              Saloon and Estate carry up to 4 passengers; Business Class carries up to 3 passengers. For larger groups,
              choose a 7 Seater Minibus when available. Enter your travel date and time, all passengers and suitcases
              before choosing your vehicle; the quote shows the options and fixed fare.
            </p>
            <p className="mt-4 text-sm leading-relaxed text-white/65">
              {page.airport.code === "BFS" || page.airport.code === "BHD"
                ? "Express Pickup or Express Drop-Off and the applicable airport access charge are included in the fixed fare."
                : page.airport.code === "DUB"
                  ? "Applicable M1 tolls are included. Dublin Airport collections also include the pickup and parking allowance shown in your quote. Share your terminal and flight number for the collection."
                  : "Applicable airport pickup or drop-off charges are included in your fixed fare."}
              {" "}
              {/* The last sentence depends on the airport: every Dublin Airport passenger is met in Arrivals
                  (owner, Oct 2026, confirmed 27 Dec 2026), while every other airport keeps the agreed pickup
                  point. It is one string, so the other airports' pages render exactly as before. */}
              {`Airport pickups include up to 60 minutes complimentary waiting. Business Class airport pickups include Meet & Greet with a name board and luggage assistance. ${
                page.airport.code === "DUB"
                  ? "At Dublin Airport, Saloon, Estate and 7 Seater passengers are met by their driver in Arrivals at Terminal 1 or Terminal 2."
                  : "Saloon, Estate and 7 Seater pickups use the agreed airport pickup point."
              }`}
            </p>
            {isFromAirport ? (
              // An arrivals page: the advice is about the landing, not a departure from the town.
              <p className="mt-4 text-sm leading-relaxed text-white/65">
                Landing late at night or early in the morning? Book ahead and add your flight number, so
                your collection follows the time your flight actually lands. Your fare is confirmed
                before payment, with any applicable time-of-day charges included in the quote.
              </p>
            ) : (
            <p className="mt-4 text-sm leading-relaxed text-white/65">
              For an early-morning departure from {page.town.name}, book ahead and allow time
              for the journey and your airline’s check-in requirements. Your fare is confirmed
              before payment, with any applicable time-of-day charges included in the quote.
            </p>
            )}
          </section>
          {isLanding ? (
            <>
              <section className="rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
                <h2 className="text-lg font-bold text-white">Journey information</h2>
                <p className="mt-4 text-sm leading-relaxed text-white/65">{page.journeyInfo}</p>
              </section>

              {isFromAirport ? (
                <>
                  <section className="mt-8 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
                    <h2 className="text-lg font-bold text-white">
                      {page.airport.shortName} to {page.town.name}
                    </h2>
                    <p className="mt-4 text-sm leading-relaxed text-white/65">{page.fromAirport}</p>
                  </section>

                  <section className="mt-8 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
                    <h2 className="text-lg font-bold text-white">
                      Travelling from {page.town.name} to {page.airport.shortName}
                    </h2>
                    <p className="mt-4 text-sm leading-relaxed text-white/65">{page.goingToAirport}</p>
                  </section>
                </>
              ) : (
                <>
                  <section className="mt-8 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
                    <h2 className="text-lg font-bold text-white">
                      Travelling from {page.town.name} to {page.airport.shortName}
                    </h2>
                    <p className="mt-4 text-sm leading-relaxed text-white/65">{page.goingToAirport}</p>
                  </section>

                  <section className="mt-8 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
                    <h2 className="text-lg font-bold text-white">
                      {page.airport.shortName} to {page.town.name}
                    </h2>
                    <p className="mt-4 text-sm leading-relaxed text-white/65">{page.fromAirport}</p>
                  </section>
                </>
              )}

              {page.comparison ? (
                // The ways to make this journey, side by side (owner, 26 Dec 2026). Facts only.
                <section data-route-comparison className="mt-8 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
                  <h2 className="text-lg font-bold text-white">{page.comparison.title}</h2>
                  <dl className="mt-4 space-y-4">
                    {page.comparison.options.map((option) => (
                      <div key={option.name}>
                        <dt className="text-sm font-semibold text-white">{option.name}</dt>
                        <dd className="mt-1 text-sm leading-relaxed text-white/65">{option.text}</dd>
                      </div>
                    ))}
                  </dl>
                </section>
              ) : null}

              <section className="mt-8 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
                <h2 className="text-lg font-bold text-white">Why book with {SITE.name}?</h2>
                {page.whyBookIntro ? (
                  <p className="mt-4 text-sm leading-relaxed text-white/65">{page.whyBookIntro}</p>
                ) : null}
                <ul className="mt-4 space-y-4">
                  {LANDING_WHY_BOOK.map((item) => (
                    <li key={item.title}>
                      <p className="text-sm font-semibold text-white">{item.title}</p>
                      <p className="mt-1 text-sm leading-relaxed text-white/65">{item.text}</p>
                    </li>
                  ))}
                </ul>
              </section>

              {page.localAreasText ? (
                <section className="mt-8 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
                  <h2 className="text-lg font-bold text-white">
                    Areas around {page.town.name} we cover
                  </h2>
                  <p className="mt-4 text-sm leading-relaxed text-white/65">{page.localAreasText}</p>
                </section>
              ) : null}
            </>
          ) : (
            <section className="rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
              <h2 className="text-lg font-bold text-white">Journey notes</h2>
              <ul className="mt-4 space-y-3 text-sm leading-relaxed text-white/65">
                {page.journeyNotes.map((note) => (
                  <li key={note} className="flex gap-3">
                    <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald" aria-hidden />
                    <span>{note}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-6 text-sm text-white/45">
                Get your fixed price based on your journey. {page.airport.durationNote}
              </p>
            </section>
          )}

          {page.faqs?.length ? (
            <section className="mt-8 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
              <h2 className="text-lg font-bold text-white">Frequently asked questions</h2>
              <dl className="mt-4 space-y-5">
                {page.faqs.map((faq) => (
                  <div key={faq.question}>
                    <dt className="text-sm font-semibold text-white">{faq.question}</dt>
                    <dd className="mt-1.5 text-sm leading-relaxed text-white/65">{faq.answer}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ) : null}

          {otherFromTown.length > 0 ? (
            <section className="mt-8">
              <h2 className="text-lg font-bold text-white">
                {isFromAirport
                  ? `Other ${page.town.name} airport transfers`
                  : `Other airports from ${page.town.name}`}
              </h2>
              <ul className="mt-4 grid gap-2 sm:grid-cols-2">
                {otherFromTown.map((route) => (
                  <li key={route.slug}>
                    <Link
                      href={`/transfers/${route.slug}/`}
                      className="block rounded-xl border border-white/10 bg-white/[0.03] px-4 py-3 text-sm text-white/75 transition-colors hover:border-emerald/40 hover:text-emerald"
                    >
                      {route.direction === "from-airport"
                        ? `${route.airport.shortName} to ${route.town.name}`
                        : `${page.town.name} to ${route.airport.name}`}
                    </Link>
                  </li>
                ))}
              </ul>
              {page.hubSlug ? (
                <p className="mt-4 text-sm text-white/50">
                  Back to{" "}
                  <Link href={hubHref} className="text-emerald hover:text-emerald-light">
                    {page.town.name} airport taxis
                  </Link>
                  {getTownHubByTownSlug(page.town.slug)?.relatedTownSlugs.map((townSlug) => {
                    const related = TOWN_HUB_PAGES.find((hub) => hub.town.slug === townSlug);
                    if (!related) return null;
                    return (
                      <span key={related.slug}>
                        {" · "}
                        <Link
                          href={`/locations/${related.slug}/`}
                          className="text-emerald hover:text-emerald-light"
                        >
                          {related.town.name}
                        </Link>
                      </span>
                    );
                  })}
                  {" · "}
                  <Link
                    href={`/airports/${page.airport.slug}/`}
                    className="text-emerald hover:text-emerald-light"
                  >
                    {page.airport.shortName} transfers
                  </Link>
                  {" · "}
                  <Link href="/airports/" className="text-emerald hover:text-emerald-light">
                    All airport transfers
                  </Link>
                </p>
              ) : page.town.slug === "belfast" ? (
                <p className="mt-4 text-sm leading-relaxed text-white/50">
                  <Link href="/" className="text-emerald hover:text-emerald-light">
                    Belfast airport transfers
                  </Link>{" "}
                  are quoted from the homepage. This journey also sits on the{" "}
                  <Link
                    href={`/airports/${page.airport.slug}/`}
                    className="text-emerald hover:text-emerald-light"
                  >
                    {page.airport.shortName} transfers
                  </Link>{" "}
                  guide. Arriving by train or coach? <Link href="/belfast-grand-central-station-taxi/" className="text-emerald underline underline-offset-4">Arrange a Belfast Grand Central Station transfer</Link> for your onward airport connection.
                </p>
              ) : null}
              {page.airport.code === "DUB" && page.town.slug !== "belfast" ? (
                <p data-dublin-route-links className="mt-4 text-sm text-white/50">
                  Starting in Belfast instead? See{" "}
                  <Link href="/transfers/belfast-to-dublin-airport/" className="text-emerald hover:text-emerald-light">
                    Belfast to Dublin Airport transfers
                  </Link>
                  . For how we meet you in Arrivals on the way home, see{" "}
                  <Link href="/transfers/dublin-airport-to-belfast/" className="text-emerald hover:text-emerald-light">
                    Dublin Airport to Belfast transfers
                  </Link>
                  .
                </p>
              ) : null}
            </section>
          ) : null}

          {page.slug === "belfast-to-dublin-airport" ? (
            <>
              <p className="mt-8 text-sm leading-relaxed text-white/65">
                Landing at Dublin Airport and travelling to Belfast? Use{" "}
                <Link
                  href="/transfers/dublin-airport-to-belfast/"
                  className="text-emerald hover:text-emerald-light"
                >
                  Dublin Airport to Belfast taxi
                </Link>
                .
              </p>
              <p className="mt-4 text-sm leading-relaxed text-white/65">
                Business Class is a selectable upgrade in the quote for this journey.{" "}
                <Link
                  href="/transfers/business-class-dublin-airport/"
                  className="text-emerald hover:text-emerald-light"
                >
                  Business Class Belfast–Dublin executive transfers
                </Link>{" "}
                sets out what is included on a pickup and on a drop-off.
              </p>
              <p className="mt-4 text-sm leading-relaxed text-white/65">
                Going between Belfast and Dublin city instead? See{" "}
                <Link href="/transfers/belfast-to-dublin-city/" className="text-emerald hover:text-emerald-light">
                  Belfast to Dublin city taxi
                </Link>
                , or{" "}
                <Link href="/transfers/belfast-dublin-christmas-taxi/" className="text-emerald hover:text-emerald-light">
                  Christmas shopping, markets, work parties and New Year trips between Belfast and Dublin
                </Link>
                .
              </p>
              <EmergeDiscoveryPromo description="Flying into Dublin for EMERGE? Pre-book your airport, hotel or return transfer for 29–30 August 2026." />
            </>
          ) : null}

          {page.slug === "dublin-airport-to-belfast" ? (
            <>
              <p className="mt-8 text-sm leading-relaxed text-white/65">
                Travelling from Belfast to Dublin Airport? Use{" "}
                <Link
                  href="/transfers/belfast-to-dublin-airport/"
                  className="text-emerald hover:text-emerald-light"
                >
                  Belfast to Dublin Airport taxi
                </Link>
                .
              </p>
              <p className="mt-4 text-sm leading-relaxed text-white/65">
                Business Class is a selectable upgrade in the quote for this journey.{" "}
                <Link
                  href="/transfers/business-class-dublin-airport/"
                  className="text-emerald hover:text-emerald-light"
                >
                  Business Class Belfast–Dublin executive transfers
                </Link>{" "}
                sets out what is included on a pickup and on a drop-off.
              </p>
              <p className="mt-4 text-sm leading-relaxed text-white/65">
                Starting from a Dublin city address rather than the airport? See{" "}
                <Link href="/transfers/dublin-to-belfast/" className="text-emerald hover:text-emerald-light">
                  Dublin city to Belfast taxi
                </Link>
                . Travelling the other way, see{" "}
                <Link href="/transfers/belfast-to-dublin-city/" className="text-emerald hover:text-emerald-light">
                  Belfast to Dublin city taxi
                </Link>
                , or{" "}
                <Link href="/transfers/belfast-dublin-christmas-taxi/" className="text-emerald hover:text-emerald-light">
                  Christmas shopping, markets, work parties and New Year trips between Belfast and Dublin
                </Link>
                .
              </p>
            </>
          ) : null}

          {isLanding ? (
            <section className="mt-8 rounded-2xl border border-emerald/30 bg-emerald/10 px-6 py-8 text-center sm:px-10">
              <h2 className="text-lg font-bold text-white">
                {isFromAirport
                  ? `Get your ${page.airport.shortName} to ${page.town.name} transfer quote`
                  : `Get your ${page.town.name} transfer quote`}
              </h2>
              <p className="mx-auto mt-3 max-w-lg text-sm leading-relaxed text-white/75">
                {isFromAirport
                  ? `${page.airport.shortName} is already selected as the pickup. Enter your ${page.town.name} address, travel date, flight arrival time, passengers and suitcases to see your fixed price, or message us on WhatsApp.`
                  : `${page.airport.shortName} is already selected in the quote box. Enter your ${page.town.name} address, travel date, pickup time, passengers and suitcases to see your fixed price, or message us on WhatsApp.`}
              </p>
              <div className="flex justify-center">
                <LandingCtaRow
                  quoteLabel="Get Your Fixed Quote"
                  whatsappMessage={whatsappMessage}
                />
              </div>
            </section>
          ) : null}
        </div>
      </main>
      <Footer />
    </>
  );
}
