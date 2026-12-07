import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import LandingBreadcrumbs from "@/components/LandingBreadcrumbs";
import EventTourHero from "@/components/EventTourHero";
import EventTourRequestClient from "@/components/EventTourRequestClient";
import { SITE } from "@/lib/data";
import { LANDING_PAGE_MAIN_CLASS } from "@/lib/landing-page-layout";
import { BESPOKE_PUBLIC_PAGES_ENABLED, EVENTS_HUB_PATH } from "@/lib/bespoke-public";
import { EVENT_GROUP_NOTE } from "@/lib/belfast-events-content";
import { GARTH_BROOKS_IRELAND_2027 as TOUR, tourConcertCount, tourIsIndexable } from "@/lib/event-tours";
import { getBreadcrumbJsonLd, getFaqPageJsonLd } from "@/lib/structured-data";

const FAQS = [
  {
    question: "Which Garth Brooks Irish Tour 2027 concerts can you cover?",
    answer: `All ${tourConcertCount(TOUR)} concerts: Belfast (Boucher Road Playing Fields) on 21, 22 and 23 May; Galway (Pearse Stadium) on 29 and 30 May; Kilkenny (UPMC Nowlan Park) on 4 and 5 June; Limerick (TUS Gaelic Grounds) on 11 and 12 June; and Cork (SuperValu Páirc Uí Chaoimh) on 18 and 19 June 2027.`,
  },
  {
    question: "Is my journey confirmed when I send a request?",
    answer:
      "No. Your request is an enquiry. We check availability, send you a personal quotation by email, and your journey is only confirmed once you accept it and pay online.",
  },
  {
    question: "Can you collect me after midnight?",
    answer:
      "Yes. You can ask for a collection at any time after the concert, including after midnight, and choose a different drop-off from your outward pick-up. Every journey is subject to availability and our approval of the price.",
  },
  {
    question: "Can I be collected from an airport or hotel?",
    answer:
      "Yes. For each journey you can choose an address, a hotel or an airport, and your outward and return destinations, dates and times can be completely different.",
  },
  {
    question: "What about larger groups?",
    answer: `${EVENT_GROUP_NOTE.body}`,
  },
];

export function generateMetadata(): Metadata {
  if (!BESPOKE_PUBLIC_PAGES_ENABLED) return { title: "Page not found", robots: { index: false, follow: false } };
  return {
    title: { absolute: `${TOUR.seoTitle} | ${SITE.name}` },
    description: TOUR.seoDescription,
    alternates: { canonical: TOUR.path },
    // Draft until the owner approves this page for SEO; never indexed before then.
    robots: tourIsIndexable(TOUR) ? { index: true, follow: true } : { index: false, follow: false },
    openGraph: { title: TOUR.seoTitle, description: TOUR.seoDescription, url: TOUR.path, type: "website" },
  };
}

export default function GarthBrooksIreland2027Page() {
  if (!BESPOKE_PUBLIC_PAGES_ENABLED) notFound();
  const breadcrumb = getBreadcrumbJsonLd([
    { name: "Home", path: "/" },
    { name: "Concerts & Events", path: EVENTS_HUB_PATH },
    { name: TOUR.tourName, path: TOUR.path },
  ]);
  const faqLd = getFaqPageJsonLd(FAQS);
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumb) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(faqLd) }} />
      <Header />
      <main className={LANDING_PAGE_MAIN_CLASS} data-event-tour-page={TOUR.slug}>
        <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
          <LandingBreadcrumbs items={[{ name: "Home", href: "/" }, { name: "Concerts & events", href: EVENTS_HUB_PATH }, { name: TOUR.tourName }]} />
          <section className="mt-6 grid items-center gap-8 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)]" data-tour-hero>
            <div>
              <p className="text-sm font-semibold uppercase tracking-widest text-emerald">{TOUR.tourName}</p>
              <h1 className="mt-2 text-3xl font-bold text-white sm:text-5xl" style={{ textWrap: "balance" }}>{TOUR.h1}</h1>
              <p className="mt-4 text-base leading-relaxed text-white/75">{TOUR.intro}</p>
              <a href="#request" data-tour-cta className="mt-6 inline-flex min-h-12 items-center rounded-full bg-emerald px-6 font-bold text-navy hover:bg-emerald-dark">
                Request a Personalised Quote
              </a>
              <ul className="mt-6 grid gap-2 text-sm text-white/70 sm:grid-cols-2">
                <li>Address, hotel or airport pick-ups</li>
                <li>Different outward and return journeys</li>
                <li>Collections after midnight</li>
                <li>Groups subject to availability</li>
              </ul>
            </div>
            <div className="flex justify-center"><EventTourHero tour={TOUR} /></div>
          </section>

          <section className="mt-14" aria-labelledby="tour-dates" data-tour-dates>
            <h2 id="tour-dates" className="text-2xl font-bold text-white">All {tourConcertCount(TOUR)} Irish Tour 2027 dates and venues</h2>
            <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {TOUR.cities.map((c) => (
                <article key={c.slug} className="rounded-2xl border border-white/10 bg-white/[0.03] p-5">
                  <h3 className="text-lg font-bold text-white">{c.city}</h3>
                  <p className="text-sm text-emerald">{c.venueName}</p>
                  <ul className="mt-3 space-y-1 text-sm text-white/80">
                    {c.dates.map((d) => (
                      <li key={d.id}><time dateTime={d.date}>{new Date(`${d.date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })}</time></li>
                    ))}
                  </ul>
                </article>
              ))}
            </div>
          </section>

          <section id="request" className="mt-14 scroll-mt-24 max-w-3xl" aria-label="Request a personalised quote">
            <EventTourRequestClient tour={TOUR} />
          </section>

          <section className="mt-14" aria-labelledby="tour-cities">
            <h2 id="tour-cities" className="text-2xl font-bold text-white">Getting to each concert</h2>
            <div className="mt-5 grid gap-4 md:grid-cols-2">
              {TOUR.cities.map((c) => (
                <article key={c.slug} className="rounded-2xl border border-white/10 bg-white/[0.03] p-5">
                  <h3 className="text-lg font-bold text-white">{c.city}: {c.venueName}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-white/70">{c.about}</p>
                  <p className="mt-2 text-sm leading-relaxed text-white/70">{c.getThere}</p>
                </article>
              ))}
            </div>
          </section>

          <section className="mt-14 max-w-3xl" aria-labelledby="tour-faq">
            <h2 id="tour-faq" className="text-2xl font-bold text-white">Frequently asked questions</h2>
            <div className="mt-4 space-y-3">
              {FAQS.map((f) => (
                <details key={f.question} className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
                  <summary className="cursor-pointer font-semibold text-white">{f.question}</summary>
                  <p className="mt-2 text-sm leading-relaxed text-white/70">{f.answer}</p>
                </details>
              ))}
            </div>
            <p className="mt-6 text-xs text-white/50">
              We provide private transport only and do not sell concert tickets. All journeys are subject to manual availability and pricing approval.
            </p>
          </section>
        </div>
      </main>
      <Footer />
    </>
  );
}
