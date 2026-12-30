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
import { SERVICE_FLAGS, SITE } from "@/lib/data";
import { firstSentence, LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS } from "@/lib/landing-page-layout";
import {
  LONG_DISTANCE_EXAMPLE_ROUTES,
  LONG_DISTANCE_HIGHLIGHTS,
  LONG_DISTANCE_INTRO,
  LONG_DISTANCE_PAGE_TITLE,
  LONG_DISTANCE_SEO_DESCRIPTION,
  LONG_DISTANCE_SEO_TITLE,
  LONG_DISTANCE_SERVICE_NOTES,
} from "@/lib/long-distance-content";
import { notFound } from "next/navigation";

export const metadata: Metadata = {
  title: `${LONG_DISTANCE_SEO_TITLE} | ${SITE.name}`,
  description: LONG_DISTANCE_SEO_DESCRIPTION,
  alternates: {
    canonical: "/long-distance-transfers/",
  },
};

export default function LongDistanceTransfersPage() {
  if (!SERVICE_FLAGS.addressToAddress) {
    notFound();
  }

  return (
    <>
      <Header />
      <main className={LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS} data-white-quote="">
        {/* Quote tool first: the same quote hero as the homepage, with this page's heading. */}
        <HeroSlideshow
          heading={LONG_DISTANCE_PAGE_TITLE}
          headingSubject="Long-Distance Transfers"
          navId="long-distance"
          intro={firstSentence(LONG_DISTANCE_INTRO)}
          benefits="city"
        />
        {/* Homepage "Book. Stay informed. Relax." showcase, once per hub, below the quote area (owner, 18 Dec 2026). */}
        <DriverUpdatesShowcase />
        <div className="relative overflow-hidden">
          <div className="relative mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
            <Link
              href="/"
              className="inline-flex min-h-11 items-center gap-2 text-sm text-white/50 transition-colors hover:text-emerald"
            >
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
              </svg>
              Back to home
            </Link>

            <div className="mt-8 max-w-3xl">
              <p className="text-lg leading-relaxed text-white/70">{LONG_DISTANCE_INTRO}</p>
            </div>
          </div>
        </div>


        <div className="relative overflow-hidden">
          <div className="relative mx-auto max-w-7xl px-4 pb-20 sm:px-6 lg:px-8">
            <div className="grid gap-6 sm:grid-cols-2">
              {LONG_DISTANCE_HIGHLIGHTS.map((item) => (
                <div
                  key={item.title}
                  className="rounded-2xl border border-white/10 bg-white/[0.03] p-6"
                >
                  <h3 className="text-lg font-semibold text-white">{item.title}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-white/65">{item.description}</p>
                </div>
              ))}
            </div>

            <section className="mt-16">
              <h2 className="text-xl font-bold text-white sm:text-2xl">Example routes</h2>
              <p className="mt-2 max-w-2xl text-sm leading-relaxed text-white/60">
                These are examples only — enter your exact pickup and destination on the quote form.{" "}
                {LONG_DISTANCE_SERVICE_NOTES[0]}
              </p>
              <ul className="mt-6 grid gap-3 sm:grid-cols-2">
                {LONG_DISTANCE_EXAMPLE_ROUTES.map((route) => (
                  <li
                    key={route}
                    className="rounded-xl border border-white/10 bg-navy-light/50 px-4 py-3 text-sm text-white/80"
                  >
                    {route}
                  </li>
                ))}
              </ul>
            </section>

            <section className="mt-10">
              <h2 className="text-xl font-bold text-white">Belfast and Dublin city taxi</h2>
              <p className="mt-3 max-w-2xl leading-relaxed text-white/70">A private, door-to-door taxi between Belfast and Dublin city addresses, in either direction, with a fixed price agreed before you pay.</p>
              <div className="mt-4 flex flex-wrap gap-4 font-semibold text-emerald">
                <Link href="/transfers/belfast-to-dublin-city/" className="underline underline-offset-4">Belfast to Dublin City Taxi</Link>
                <Link href="/transfers/dublin-to-belfast/" className="underline underline-offset-4">Dublin to Belfast Taxi</Link>
              </div>
            </section>
            <section className="mt-10">
              <h2 className="text-xl font-bold text-white">Belfast and Dublin Airport transfers</h2>
              <p className="mt-3 max-w-2xl leading-relaxed text-white/70">A private taxi between Belfast and Dublin Airport, in either direction, door to door with M1 tolls included and your flight tracked on arrival.</p>
              <div className="mt-4 flex flex-wrap gap-4 font-semibold text-emerald">
                <Link href="/transfers/belfast-to-dublin-airport/" className="underline underline-offset-4">Belfast to Dublin Airport Taxi</Link>
                <Link href="/transfers/dublin-airport-to-belfast/" className="underline underline-offset-4">Dublin Airport to Belfast Taxi</Link>
              </div>
            </section>
            <section className="mt-10">
              <h2 className="text-xl font-bold text-white">Belfast and Cork private transfers</h2>
              <p className="mt-3 max-w-2xl leading-relaxed text-white/70">Read our route guides for door-to-door journeys between Belfast and Cork, including Belfast airport collections and personalised Cork pickups.</p>
              <div className="mt-4 flex flex-wrap gap-4 font-semibold text-emerald">
                <Link href="/transfers/belfast-to-cork/" className="underline underline-offset-4">Belfast to Cork</Link>
                <Link href="/transfers/cork-to-belfast/" className="underline underline-offset-4">Cork to Belfast</Link>
                <Link href="/transfers/belfast-to-derry/" className="underline underline-offset-4">Belfast to Derry</Link>
              </div>
            </section>
            <div className="mt-14 rounded-2xl border border-emerald/30 bg-emerald/10 px-6 py-8 text-center sm:px-10">
              <p className="text-sm font-medium uppercase tracking-wider text-emerald">Get a quote</p>
              <p className="mx-auto mt-3 max-w-lg text-sm leading-relaxed text-white/75">
                Use our fixed quote tool for Greater Belfast pickups, airport collections, and
                Northern Ireland pickups into Greater Belfast. Online prices apply where available;
                other out-of-area requests use Request Fixed Quote for manual approval.
              </p>
              <Link
                href="/#quote"
                className="mt-6 inline-flex rounded-full bg-emerald px-8 py-3.5 text-sm font-bold text-navy shadow-lg shadow-emerald/25 transition-all hover:bg-emerald-light"
              >
                Request a Fixed Quote
              </Link>
            </div>
          </div>
        </div>
        <LandingPageStickyQuoteCta />
      </main>
      <Footer />
    </>
  );
}
