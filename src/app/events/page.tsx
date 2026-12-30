import type { Metadata } from "next";
// White page and navy quote card, as on the home page (#1391). Every rule starts from <main data-white-quote>.
import "../home-white-canvas.css";
import "../white-quote-pages.css";
import Link from "next/link";
import { notFound } from "next/navigation";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import HeroSlideshow from "@/components/HeroSlideshow";
import DriverUpdatesShowcase from "@/components/DriverUpdatesShowcase";
import LandingBreadcrumbs from "@/components/LandingBreadcrumbs";
import BelfastEventsList from "@/components/BelfastEventsList";
import PopularEventPicker from "@/components/PopularEventPicker";
import { SITE } from "@/lib/data";
import { eventRequestHref } from "@/lib/event-request-href";
import { loadBuildTimeEventTours } from "@/lib/event-tours-build";
import { EVENTS_REQUEST_PAGES_ENABLED } from "@/lib/events-public";
import { LANDING_PAGE_MAIN_CLASS, LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS } from "@/lib/landing-page-layout";
import { EVENTS_HUB_PATH, EVENTS_HUB_PUBLIC_ENABLED, EVENT_TRANSFER_REQUEST_PATH } from "@/lib/bespoke-public";
import {
  EVENTS_HUB_INSTANT_H1,
  EVENTS_HUB_INSTANT_INTRO,
  EVENTS_HUB_INSTANT_SEO_DESCRIPTION,
  EVENTS_HUB_INSTANT_SEO_TITLE,
  EVENTS_HUB_INTRO as REQUEST_INTRO,
  EVENTS_HUB_PERSONALISED_SEO_DESCRIPTION,
  EVENT_FAQS as REQUEST_FAQS,
  EVENT_GROUP_NOTE,
  EVENT_INSTANT_FAQS,
  EVENT_INSTANT_STEPS,
  EVENT_STEPS as REQUEST_STEPS,
} from "@/lib/belfast-events-content";
import { bookingHelpWhatsAppUrl } from "@/lib/booking-help-whatsapp";
import { loadBuildTimeBelfastEvents } from "@/lib/belfast-events-snapshot";
import { getBreadcrumbJsonLd, getFaqPageJsonLd, getServiceAreaJsonLd } from "@/lib/structured-data";
import { getEventsDesign3HeroImageUrl } from "@/lib/events-design3-hero";
import { BELFAST_VENUES } from "../../../shared/belfast-events";

// Concerts & Events switch (src/lib/events-public.ts, owner decision Dec 2026).
//  - OFF (the live site until the owner activates Events): this page is exactly as before, with
//    its own instant quote tool, its existing copy and its existing meta description.
//  - ON: personalised requests replace the instant calculator on this page only. The SEO title
//    and H1 stay the same; the meta description says "personalised quote" instead of instant prices.
const FORMS = EVENTS_REQUEST_PAGES_ENABLED;
const EVENTS_HUB_H1 = EVENTS_HUB_INSTANT_H1;
const EVENTS_HUB_INTRO = FORMS ? REQUEST_INTRO : EVENTS_HUB_INSTANT_INTRO;
const EVENTS_HUB_SEO_TITLE = EVENTS_HUB_INSTANT_SEO_TITLE;
const EVENTS_HUB_SEO_DESCRIPTION = FORMS ? EVENTS_HUB_PERSONALISED_SEO_DESCRIPTION : EVENTS_HUB_INSTANT_SEO_DESCRIPTION;
const EVENT_STEPS = FORMS ? REQUEST_STEPS : EVENT_INSTANT_STEPS;
const EVENT_FAQS = FORMS ? REQUEST_FAQS : EVENT_INSTANT_FAQS;
const REQUEST_HREF = eventRequestHref(EVENT_TRANSFER_REQUEST_PATH, bookingHelpWhatsAppUrl("Hi, I'd like a personalised quote for an event transfer."));

export function generateMetadata(): Metadata {
  if (!EVENTS_HUB_PUBLIC_ENABLED) {
    return { title: "Page not found", robots: { index: false, follow: false } };
  }
  return {
    title: { absolute: `${EVENTS_HUB_SEO_TITLE} | ${SITE.name}` },
    description: EVENTS_HUB_SEO_DESCRIPTION,
    alternates: { canonical: EVENTS_HUB_PATH },
    openGraph: { title: EVENTS_HUB_SEO_TITLE, description: EVENTS_HUB_SEO_DESCRIPTION, url: EVENTS_HUB_PATH, type: "website" },
  };
}

export default async function BelfastEventsHubPage() {
  // Public launch needs owner approval: 404 (and no sitemap entry) until then.
  if (!EVENTS_HUB_PUBLIC_ENABLED) notFound();
  const initialEvents = await loadBuildTimeBelfastEvents();
  // Artist / tour pages that exist in THIS build (published ones; a draft only on the private preview).
  const tourLinks = FORMS ? await loadBuildTimeEventTours() : [];
  // Listing → tour page links only for tour pages PUBLISHED in this build (never a draft preview).
  const builtTourPages: Record<string, string> = Object.fromEntries(tourLinks.filter((t) => t.published).map((t) => [t.tour.id, t.tour.path]));

  const breadcrumb = getBreadcrumbJsonLd([
    { name: "Home", path: "/" },
    { name: EVENTS_HUB_H1, path: EVENTS_HUB_PATH },
  ]);
  // Service + FAQ only. No Event markup: we provide transport, not the events or tickets.
  const serviceLd = getServiceAreaJsonLd({
    name: `${SITE.name} — ${EVENTS_HUB_H1}`,
    description: EVENTS_HUB_SEO_DESCRIPTION,
    path: EVENTS_HUB_PATH,
    areaServed: FORMS ? ["Belfast", ...BELFAST_VENUES.slice(0, 8).map((v) => v.name)] : ["Belfast", "Dublin"],
    serviceType: "Private event transfer",
  });
  const faqLd = getFaqPageJsonLd(EVENT_FAQS);

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumb) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(serviceLd) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(faqLd) }} />
      <Header />
      <main className={FORMS ? LANDING_PAGE_MAIN_CLASS : LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS} data-belfast-events-hub data-white-quote={FORMS ? undefined : ""}>
        {FORMS ? (
          <div className="mx-auto max-w-6xl px-4 pt-6 sm:px-6 lg:px-8">
            <section data-events-request-hero className="overflow-hidden rounded-3xl px-6 py-10 sm:px-12 sm:py-14" style={{ background: "linear-gradient(135deg,#071C38 0%,#0C2A52 100%)", color: "#FFFFFF" }}>
              <h1 className="max-w-3xl text-4xl font-bold sm:text-5xl" style={{ color: "#FFFFFF", WebkitTextFillColor: "#FFFFFF", textWrap: "balance" }}>
                Taxis to <span style={{ color: "#2FBF4A", WebkitTextFillColor: "#2FBF4A" }}>Concerts &amp; Events</span>
              </h1>
              <p className="mt-5 max-w-2xl text-lg leading-relaxed" style={{ color: "rgba(255,255,255,.85)", WebkitTextFillColor: "rgba(255,255,255,.85)" }}>
                Private transport to and from concerts, sport and shows. Tell us where you are going and when, and we send you a personal quotation. Choose address, hotel or airport, with a different return journey and collections after midnight.
              </p>
              <div className="mt-8 flex flex-wrap gap-3">
                <Link href={REQUEST_HREF} data-events-hero-cta className="inline-flex min-h-12 items-center rounded-full px-6 text-sm font-extrabold" style={{ background: "#2FBF4A", color: "#071C38", WebkitTextFillColor: "#071C38" }}>
                  Request a Personalised Quote
                </Link>
                {tourLinks.map(({ tour, published }) => (
                  <Link key={tour.id} href={tour.path} data-events-tour-link={published ? "published" : "draft"} className="inline-flex min-h-12 items-center rounded-full border-2 px-6 text-sm font-bold" style={{ borderColor: "rgba(255,255,255,.5)", color: "#FFFFFF", WebkitTextFillColor: "#FFFFFF" }}>
                    {tour.tourName.toLowerCase().includes(tour.artist.toLowerCase()) ? tour.tourName : `${tour.artist} ${tour.tourName}`.trim()}
                    {published ? "" : " (draft preview)"}
                  </Link>
                ))}
              </div>
              <p className="mt-4 text-sm" style={{ color: "rgba(255,255,255,.7)", WebkitTextFillColor: "rgba(255,255,255,.7)" }}>All journeys are subject to availability and our approval of the price. A request is not a booking.</p>
            </section>
          </div>
        ) : (
          /* The quote form offers the venue when a customer selects an event below. */
          <HeroSlideshow
            heading="Taxis to Concerts & Events"
            headingSubject="Concerts & Events"
            intro="Fixed-price taxis to concerts, sport and shows in Belfast and Dublin. Tap a popular event to fill the venue, or enter your hotel as the pickup or drop-off."
            navId="events"
            quoteCardTitle="Concerts & Events"
            benefits="city"
            eventChoices={<PopularEventPicker initialEvents={initialEvents} />}
            journey={{ eventTransfer: true, bookingIntroduction: "Book your event transfer in just a few clicks." }}
            design3TownHero
            desktopRoomy
            design3HeroImageUrl={getEventsDesign3HeroImageUrl()}
          />
        )}
        {/* Homepage "Book. Stay informed. Relax." showcase, once per hub, below the quote area (owner, 18 Dec 2026). */}
        <DriverUpdatesShowcase />
        <div className={`mx-auto max-w-6xl px-4 ${FORMS ? "pt-4" : "pt-8"} sm:px-6 lg:px-8`}>
          <LandingBreadcrumbs items={[{ name: "Home", href: "/" }, { name: "Concerts & Events" }]} />

          <header className="mt-6 max-w-3xl">
            <p className="text-sm font-semibold uppercase tracking-widest text-emerald">Belfast &amp; Dublin events</p>
            <h2 className="mt-2 text-2xl font-bold text-white sm:text-3xl">{EVENTS_HUB_H1}</h2>
            <p className="mt-5 text-lg leading-relaxed text-white/70">{EVENTS_HUB_INTRO}</p>
            {FORMS ? (
              <>
                <div className="mt-6 flex flex-wrap items-center gap-3">
                  <Link href={REQUEST_HREF} className="inline-flex min-h-12 items-center rounded-full bg-emerald px-6 text-sm font-extrabold text-navy [-webkit-text-fill-color:#071c38] hover:bg-emerald-dark">
                    Request a Personalised Quote
                  </Link>
                </div>
                <p className="mt-4 max-w-2xl text-sm leading-relaxed text-white/70">
                  Prefer to message?{" "}
                  <a
                    href={bookingHelpWhatsAppUrl("Hi, I'd like a price for an event transfer.")}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-semibold text-emerald underline underline-offset-2"
                  >
                    WhatsApp @belfasttaxi
                  </a>
                  .
                </p>
              </>
            ) : (
              <>
            {/* Instant price for standard journeys; personalised transport for groups, complex itineraries
                and special requirements (owner, 7 Dec 2026). */}
            <div className="mt-6 flex flex-wrap items-center gap-3">
              <a
                href="#quote"
                className="inline-flex min-h-12 items-center rounded-full bg-[#2fbf4a] px-6 text-sm font-extrabold text-[#071c38] [-webkit-text-fill-color:#071c38] hover:bg-[#28a83f]"
              >
                Get My Event Quote
              </a>
              <a
                href="/contact/email/"
                className="inline-flex min-h-12 items-center rounded-full border-2 !border-[#071c38] !bg-transparent px-6 text-sm font-bold !text-[#071c38] [-webkit-text-fill-color:#071c38] hover:!border-[#16803c]"
              >
                Request Personalised Transport
              </a>
            </div>
            <p className="mt-4 max-w-2xl text-sm leading-relaxed text-white/70">
              <strong className="text-white">Instant quote:</strong> a fixed price you can book online for a standard journey to or from the venue.{" "}
              <strong className="text-white">Personalised transport:</strong> for larger groups, several stops or special requirements, tell us what you need and we
              reply with a personalised quote. Prefer to message?{" "}
              <a
                href={bookingHelpWhatsAppUrl("Hi, I'd like a price for an event transfer.")}
                target="_blank"
                rel="noopener noreferrer"
                className="font-semibold text-emerald underline underline-offset-2"
              >
                WhatsApp @belfasttaxi
              </a>
              .
            </p>
              </>
            )}
          </header>

          <section aria-labelledby="how-it-works" className="mt-12">
            <h2 id="how-it-works" className="text-xl font-bold text-white">How it works</h2>
            <ol className="mt-5 grid gap-4 md:grid-cols-3">
              {EVENT_STEPS.map((step, i) => (
                <li key={step.title} className="rounded-2xl border border-white/10 bg-white/[0.03] p-5">
                  <span className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-emerald text-sm font-bold text-navy" aria-hidden="true">
                    {i + 1}
                  </span>
                  <h3 className="mt-3 text-base font-bold text-white">{step.title}</h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-white/65">{step.body}</p>
                </li>
              ))}
            </ol>
          </section>

          <section aria-labelledby="upcoming-events" className="mt-14">
            <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
              <h2 id="upcoming-events" className="text-xl font-bold text-white">{FORMS ? "Upcoming events" : "Upcoming big events"}</h2>
              <p className="text-sm text-white/55">Concerts, sport, theatre, comedy, festivals and exhibitions.</p>
            </div>
            <div className="mt-5">
              <BelfastEventsList initialEvents={initialEvents} builtTourPages={builtTourPages} />
            </div>
            <p className="mt-5 text-sm text-white/55">
              Not listed?{" "}
              {FORMS ? (
                <Link href={REQUEST_HREF} className="font-semibold text-emerald underline">
                  Request a transfer for any Belfast event
                </Link>
              ) : (
                <a href="#quote" className="font-semibold text-emerald underline">
                  Get a fixed price for your journey
                </a>
              )}
              . We don&apos;t sell tickets; please buy them from the official seller.
            </p>
          </section>

          <div className="mt-14 grid gap-4 lg:grid-cols-2">
            <section aria-labelledby="groups" className="rounded-2xl border border-white/10 bg-white/[0.03] p-6">
              <h2 id="groups" className="text-lg font-bold text-white">{EVENT_GROUP_NOTE.title}</h2>
              <p className="mt-2 text-sm leading-relaxed text-white/70">{EVENT_GROUP_NOTE.body}</p>
            </section>
{FORMS ? (
                        <section aria-labelledby="business-class" className="rounded-2xl border border-white/10 bg-white/[0.03] p-6">
              <h2 id="business-class" className="text-lg font-bold text-white">Business Class for your night out</h2>
              <p className="mt-2 text-sm leading-relaxed text-white/70">
                For up to 3 passengers who&apos;d like our Business Class car, tell us on your request or see our Business Class page.
              </p>
              <Link href="/business-class/" className="mt-3 inline-flex min-h-11 items-center text-sm font-semibold text-emerald underline">
                See Business Class
              </Link>
            </section>
            ) : (
            <section aria-labelledby="business-class" className="rounded-2xl border border-white/10 bg-white/[0.03] p-6">
              <h2 id="business-class" className="text-lg font-bold text-white">Business Class for your night out</h2>
              <p className="mt-2 text-sm leading-relaxed text-white/70">
                For up to 3 passengers, choose Business Class in our quote tool for a premium car and an instant fixed price.
              </p>
              <Link href="#quote" className="mt-3 inline-flex min-h-11 items-center text-sm font-semibold text-emerald underline">
                Get a Business Class price
              </Link>
            </section>
            )}
          </div>

          <section aria-labelledby="venues" className="mt-14">
            <h2 id="venues" className="text-xl font-bold text-white">{FORMS ? "Belfast venues we cover" : "Venues we cover"}</h2>
            <ul className="mt-5 grid gap-x-6 gap-y-2 text-sm text-white/70 sm:grid-cols-2 lg:grid-cols-3">
              {BELFAST_VENUES.map((v) => (
                <li key={v.id} className="flex gap-2">
                  <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald" aria-hidden="true" />
                  <span>
                    <span className="font-semibold text-white">{v.name}</span>
                    <span className="block text-white/55">{v.area}</span>
                  </span>
                </li>
              ))}
            </ul>
          </section>

          <section aria-labelledby="faqs" className="mt-14 max-w-3xl">
            <h2 id="faqs" className="text-xl font-bold text-white">Event transfer questions</h2>
            <dl className="mt-6 space-y-5">
              {EVENT_FAQS.map((faq) => (
                <div key={faq.question}>
                  <dt className="text-base font-semibold text-white">{faq.question}</dt>
                  <dd className="mt-1.5 text-sm leading-relaxed text-white/65">{faq.answer}</dd>
                </div>
              ))}
            </dl>
          </section>

          <section className="mt-14 rounded-2xl border border-emerald/30 bg-emerald/10 px-6 py-8 sm:px-10">
            <h2 className="text-lg font-bold text-white">Flying instead?</h2>
            <p className="mt-2 text-sm leading-relaxed text-white/75">
              Airport transfers have instant fixed prices, including our Business Class option.{" "}
              {FORMS ? (
                <Link href="/" className="font-semibold text-emerald underline">
                  Get an instant airport quote on our homepage
                </Link>
              ) : (
                <Link href="#quote" className="font-semibold text-emerald underline">
                  Get an instant airport quote
                </Link>
              )}
            </p>
            <p data-dublin-route-links className="mt-2 text-sm leading-relaxed text-white/75">
              Flying in or out of Dublin for a show? See{" "}
              <Link href="/transfers/dublin-airport-to-belfast/" className="font-semibold text-emerald underline">
                Dublin Airport to Belfast taxi
              </Link>{" "}
              and{" "}
              <Link href="/transfers/belfast-to-dublin-airport/" className="font-semibold text-emerald underline">
                Belfast to Dublin Airport taxi
              </Link>
              .
            </p>
          </section>
        </div>
      </main>
      <Footer />
    </>
  );
}
