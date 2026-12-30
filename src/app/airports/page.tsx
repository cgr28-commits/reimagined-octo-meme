import type { Metadata } from "next";
// White page and navy quote card, as on the home page (#1391). Every rule starts from <main data-white-quote>.
import "../home-white-canvas.css";
import "../white-quote-pages.css";
import Link from "next/link";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import { LandingPageStickyQuoteCta } from "@/components/LandingPageQuoteCta";
import HeroSlideshow from "@/components/HeroSlideshow";
import DriverUpdatesShowcase from "@/components/DriverUpdatesShowcase";
import { LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS } from "@/lib/landing-page-layout";
import { HOMEPAGE_DESKTOP_HERO } from "@/lib/homepage-desktop-hero";
import { AIRPORTS_FRAMED_PHOTO_PRELOAD } from "@/lib/homepage-hero-preload";
import { withBasePath } from "@/lib/paths";
import { AIRPORT_PAGES } from "@/lib/location-pages";
import { getBreadcrumbJsonLd } from "@/lib/structured-data";

export const metadata: Metadata = {
  title: "Airport Taxi & Transfers | Belfast, Dublin & Derry",
  description:
    "Fixed-price transfers to Belfast International, Belfast City, Dublin and City of Derry airports, with flight monitoring and licensed drivers.",
  alternates: { canonical: "/airports/" },
};

export default function AirportsIndexPage() {
  const breadcrumb = getBreadcrumbJsonLd([
    { name: "Home", path: "/" },
    { name: "Airports", path: "/airports/" },
  ]);

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumb) }}
      />
      <link
        rel="preload"
        as="image"
        href={withBasePath(AIRPORTS_FRAMED_PHOTO_PRELOAD.href)}
        type={AIRPORTS_FRAMED_PHOTO_PRELOAD.type}
        media={AIRPORTS_FRAMED_PHOTO_PRELOAD.media}
        fetchPriority="high"
      />
      <Header />
      <main className={LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS} data-white-quote="">
        {/* Quote tool first: the same quote hero as the homepage, with this page's heading. */}
        <HeroSlideshow
          heading="Airport transfers"
          headingSubject="Airport"
          navId="airports-index"
          intro="Fixed-price transfers to and from Belfast International, Belfast City and Dublin Airport."
          airportQuickPicks
          desktopRoomy
          heroBackground={HOMEPAGE_DESKTOP_HERO}
          heroBackgroundFrom={1200}
        />
        {/* Homepage "Book. Stay informed. Relax." showcase, once per hub, below the quote area (owner, 18 Dec 2026). */}
        <DriverUpdatesShowcase />
        <div className="mx-auto max-w-3xl px-4 sm:px-6 lg:px-8">
          <p className="text-sm font-semibold uppercase tracking-widest text-emerald">Destinations</p>
          <p className="mt-4 text-lg leading-relaxed text-white/65">
            Dedicated transfer pages for each airport we serve — with local tips and a quote tool
            preselected for that destination.
          </p>
        </div>


        <div className="mx-auto max-w-3xl px-4 sm:px-6 lg:px-8">
          <h2 className="text-xl font-bold text-white">Airport guides</h2>
          <ul className="mt-6 space-y-4">
            {AIRPORT_PAGES.map((page) => (
              <li key={page.slug}>
                <Link
                  href={`/airports/${page.slug}/`}
                  className="block rounded-2xl border border-white/10 bg-white/[0.03] p-6 transition-colors hover:border-emerald/40"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="rounded-lg bg-emerald/15 px-2.5 py-1 text-xs font-bold tracking-wider text-emerald">
                      {page.code}
                    </span>
                    <span className="text-sm font-semibold text-emerald">Get a fixed quote</span>
                  </div>
                  <h2 className="mt-3 text-xl font-bold text-white">{page.title}</h2>
                  <p className="mt-2 text-sm leading-relaxed text-white/60">{page.intro}</p>
                </Link>
              </li>
            ))}
          </ul>
          <p data-dublin-route-links className="mt-6 text-sm leading-relaxed text-white/60">
            Travelling between Belfast and Dublin Airport? See{" "}
            <Link href="/transfers/belfast-to-dublin-airport/" className="text-emerald underline underline-offset-4">
              Belfast to Dublin Airport transfers
            </Link>{" "}
            and{" "}
            <Link href="/transfers/dublin-airport-to-belfast/" className="text-emerald underline underline-offset-4">
              Dublin Airport to Belfast transfers
            </Link>
            .
          </p>
        </div>
        <LandingPageStickyQuoteCta />
      </main>
      <Footer />
    </>
  );
}
