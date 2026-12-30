import type { Metadata } from "next";
// White page and navy quote card, as on the home page (#1391). Every rule starts from <main data-white-quote>.
import "../home-white-canvas.css";
import "../white-quote-pages.css";
import Link from "next/link";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import HeroSlideshow from "@/components/HeroSlideshow";
import DriverUpdatesShowcase from "@/components/DriverUpdatesShowcase";
import LandingBreadcrumbs from "@/components/LandingBreadcrumbs";
import LandingCtaRow from "@/components/LandingCtaRow";
import { LandingPageStickyQuoteCta } from "@/components/LandingPageQuoteCta";
import { SITE } from "@/lib/data";
import { LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS } from "@/lib/landing-page-layout";
import {
  CRUISE_TERMINAL_BOOKING_DETAILS,
  CRUISE_TERMINAL_FAQS,
  CRUISE_TERMINAL_H1,
  CRUISE_TERMINAL_INTRO,
  CRUISE_TERMINAL_JOURNEYS,
  CRUISE_TERMINAL_NOTES,
  CRUISE_TERMINAL_PATH,
  CRUISE_TERMINAL_SEO_DESCRIPTION,
  CRUISE_TERMINAL_SEO_TITLE,
  CRUISE_TERMINAL_WHATSAPP_MESSAGE,
} from "@/lib/cruise-terminal-content";
import { getBreadcrumbJsonLd, getFaqPageJsonLd, getServiceAreaJsonLd } from "@/lib/structured-data";

export const metadata: Metadata = {
  title: `${CRUISE_TERMINAL_SEO_TITLE} | ${SITE.name}`,
  description: CRUISE_TERMINAL_SEO_DESCRIPTION,
  alternates: {
    canonical: CRUISE_TERMINAL_PATH,
  },
};

export default function BelfastCruiseTerminalTransfersPage() {
  const breadcrumb = getBreadcrumbJsonLd([
    { name: "Home", path: "/" },
    { name: CRUISE_TERMINAL_H1, path: CRUISE_TERMINAL_PATH },
  ]);
  const serviceLd = getServiceAreaJsonLd({
    name: `${SITE.name} — ${CRUISE_TERMINAL_H1}`,
    description: CRUISE_TERMINAL_SEO_DESCRIPTION,
    path: CRUISE_TERMINAL_PATH,
    areaServed: [
      "Belfast Cruise Terminal",
      "Belfast",
      "Belfast International Airport",
      "George Best Belfast City Airport",
      "Dublin Airport",
    ],
    serviceType: "Private transfer",
  });
  const faqLd = getFaqPageJsonLd(CRUISE_TERMINAL_FAQS);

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
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(faqLd) }}
      />
      <Header />
      <main className={LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS} data-white-quote="">
        {/* Quote tool first: the same quote hero as the homepage, with this page's heading.
            Nothing is pre-filled — customers pick the cruise terminal or their own address. */}
        <HeroSlideshow
          heading={CRUISE_TERMINAL_H1}
          headingSubject="Belfast Cruise Terminal"
          benefits="city"
          intro="Pre-booked, fixed-price transfers to and from Belfast Cruise Terminal — airports, hotels and onward journeys."
          journey={{
            bookingIntroduction:
              "Enter Belfast Cruise Terminal as your pickup or destination, with your travel date, time, passengers and suitcases, to see your fixed price.",
          }}
        />
        {/* Homepage "Book. Stay informed. Relax." showcase, once per hub, below the quote area (owner, 18 Dec 2026). */}
        <DriverUpdatesShowcase />
        <div className="mx-auto max-w-3xl px-4 pt-8 sm:px-6 lg:px-8">
          <LandingBreadcrumbs
            items={[{ name: "Home", href: "/" }, { name: CRUISE_TERMINAL_H1 }]}
          />

          <header className="mt-6">
            <p className="text-sm font-semibold uppercase tracking-widest text-emerald">
              Cruise transfers
            </p>
            <p className="mt-4 text-lg leading-relaxed text-white/70">{CRUISE_TERMINAL_INTRO}</p>
            <LandingCtaRow whatsappMessage={CRUISE_TERMINAL_WHATSAPP_MESSAGE} />
            <p className="mt-4 text-sm text-white/55">
              Get your fixed price with the quote tool above — choose Belfast Cruise Terminal as
              your pickup or destination, then add your travel date, time, passengers and
              suitcases. We confirm the exact meeting point at the terminal before
              you travel. Prefer to talk it through?{" "}
              <Link href="/contact/" className="text-emerald hover:text-emerald-light">
                Contact us
              </Link>
              .
            </p>
          </header>

          <section className="mt-12">
            <h2 className="text-xl font-bold text-white">Journeys we arrange</h2>
            <p className="mt-3 text-sm leading-relaxed text-white/60">
              Typical Belfast Cruise Terminal transfer requests are airport connections, hotel
              drop-offs after you leave the ship, and hotel collections on departure morning.
            </p>
            <ul className="mt-6 grid gap-3">
              {CRUISE_TERMINAL_JOURNEYS.map((journey) => (
                <li
                  key={journey.title}
                  className="rounded-2xl border border-white/10 bg-white/[0.03] px-5 py-4"
                >
                  <p className="text-base font-bold text-white">{journey.title}</p>
                  <p className="mt-2 text-sm leading-relaxed text-white/60">{journey.description}</p>
                  {"href" in journey && journey.href ? (
                    <p className="mt-3 text-sm">
                      <Link
                        href={journey.href}
                        className="text-emerald hover:text-emerald-light"
                      >
                        {journey.linkLabel}
                      </Link>
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>

          <section className="mt-12 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
            <h2 className="text-lg font-bold text-white">What to send when you enquire</h2>
            <p className="mt-3 text-sm leading-relaxed text-white/60">
              A short WhatsApp or email with the details below is enough for us to confirm whether
              we can cover the journey and where to meet.
            </p>
            <ul className="mt-5 space-y-3 text-sm leading-relaxed text-white/70">
              {CRUISE_TERMINAL_BOOKING_DETAILS.map((item) => (
                <li key={item} className="flex gap-3">
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald" aria-hidden />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </section>

          <section className="mt-8 grid gap-4">
            {CRUISE_TERMINAL_NOTES.map((note) => (
              <article
                key={note.title}
                className="rounded-2xl border border-white/10 bg-white/[0.03] p-6"
              >
                <h2 className="text-lg font-bold text-white">{note.title}</h2>
                <p className="mt-2 text-sm leading-relaxed text-white/65">{note.body}</p>
              </article>
            ))}
          </section>

          <section className="mt-12">
            <h2 className="text-lg font-bold text-white">Airport guides</h2>
            <p className="mt-3 text-sm leading-relaxed text-white/60">
              If the next part of the trip is a flight, these guides explain the airport transfer
              service we already run:
            </p>
            <p className="mt-4 text-sm text-white/55">
              <Link href="/airports/" className="text-emerald hover:text-emerald-light">
                All airport transfers
              </Link>
              {" · "}
              <Link
                href="/airports/belfast-international/"
                className="text-emerald hover:text-emerald-light"
              >
                Belfast International
              </Link>
              {" · "}
              <Link href="/airports/belfast-city/" className="text-emerald hover:text-emerald-light">
                Belfast City
              </Link>
              {" · "}
              <Link href="/airports/dublin/" className="text-emerald hover:text-emerald-light">
                Dublin Airport
              </Link>
              {" · "}
              <Link href="/transfers/belfast-to-dublin-airport/" className="text-emerald hover:text-emerald-light">
                Belfast to Dublin Airport taxi
              </Link>
            </p>
          </section>

          <section className="mt-12">
            <h2 className="text-lg font-bold text-white">Cruise transfer questions</h2>
            <dl className="mt-6 space-y-5">
              {CRUISE_TERMINAL_FAQS.map((faq) => (
                <div key={faq.question}>
                  <dt className="text-sm font-semibold text-white">{faq.question}</dt>
                  <dd className="mt-2 text-sm leading-relaxed text-white/65">{faq.answer}</dd>
                </div>
              ))}
            </dl>
          </section>

          <section className="mt-12 rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
            <h2 className="text-lg font-bold text-white">Private tours from the cruise terminal</h2>
            <p className="mt-3 text-sm leading-relaxed text-white/65">
              In port for the day? See Belfast or the Giant&apos;s Causeway in your own car with a local driver,
              timed around your all-aboard time.{" "}
              <Link href="/tours/belfast-city/" className="text-emerald hover:underline">
                Belfast city tour
              </Link>{" "}
              ·{" "}
              <Link href="/tours/giants-causeway/" className="text-emerald hover:underline">
                Giant&apos;s Causeway tour
              </Link>{" "}
              ·{" "}
              <Link href="/tours/" className="text-emerald hover:underline">
                All day trips
              </Link>
            </p>
          </section>

          <section className="mt-12 rounded-2xl border border-emerald/30 bg-emerald/10 px-6 py-8 text-center sm:px-10">
            <h2 className="text-lg font-bold text-white">Book your Belfast cruise transfer</h2>
            <p className="mx-auto mt-3 max-w-lg text-sm leading-relaxed text-white/75">
              Get your fixed price online with the quote tool at the top of this page, or message
              us with the ship, date and destination and we&apos;ll arrange it for you.
            </p>
            <div className="flex justify-center">
              <LandingCtaRow whatsappMessage={CRUISE_TERMINAL_WHATSAPP_MESSAGE} />
            </div>
            <p className="mt-4 text-sm">
              <Link href="/contact/" className="text-emerald hover:text-emerald-light">
                Contact and WhatsApp details
              </Link>
            </p>
          </section>
        </div>
        <LandingPageStickyQuoteCta />
      </main>
      <Footer />
    </>
  );
}
