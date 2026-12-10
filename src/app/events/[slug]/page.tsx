import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import LandingBreadcrumbs from "@/components/LandingBreadcrumbs";
import EventTourPageView from "@/components/EventTourPageView";
import { SITE } from "@/lib/data";
import { LANDING_PAGE_MAIN_CLASS } from "@/lib/landing-page-layout";
import { EVENTS_HUB_PATH } from "@/lib/bespoke-public";
import { EVENTS_REQUEST_PAGES_ENABLED } from "@/lib/events-public";
import { loadBuildTimeEventTours } from "@/lib/event-tours-build";
import { isRaceDayTour } from "@/lib/event-tour-style";
import { getBreadcrumbJsonLd, getFaqPageJsonLd } from "@/lib/structured-data";

export const dynamicParams = false;

export async function generateStaticParams() {
  const tours = await loadBuildTimeEventTours();
  // A placeholder keeps the static export valid when no tour page exists; it renders a 404.
  return tours.length ? tours.map(({ tour }) => ({ slug: tour.id })) : [{ slug: "no-tour-pages" }];
}

async function find(slug: string) {
  return (await loadBuildTimeEventTours()).find(({ tour }) => tour.id === slug) ?? null;
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const found = EVENTS_REQUEST_PAGES_ENABLED ? await find(slug) : null;
  if (!found) return { title: "Page not found", robots: { index: false, follow: false } };
  const { tour, published } = found;
  return {
    title: { absolute: `${tour.seo.title} | ${SITE.name}` },
    description: tour.seo.description,
    alternates: { canonical: tour.path },
    // Only an owner-published page is ever indexable. Drafts are always noindex.
    robots: published ? { index: true, follow: true } : { index: false, follow: false },
    openGraph: { title: tour.seo.title, description: tour.seo.description, url: tour.path, type: "website" },
  };
}

export default async function EventTourPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const found = EVENTS_REQUEST_PAGES_ENABLED ? await find(slug) : null;
  if (!found) notFound();
  const { tour, published } = found;
  const race = isRaceDayTour(tour);
  const breadcrumb = getBreadcrumbJsonLd([
    { name: "Home", path: "/" },
    { name: race ? "Events" : "Concerts & Events", path: EVENTS_HUB_PATH },
    { name: tour.tourName, path: tour.path },
  ]);
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumb) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(getFaqPageJsonLd(tour.faqs)) }} />
      <Header />
      <main className={LANDING_PAGE_MAIN_CLASS}>
        <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
          <LandingBreadcrumbs items={[{ name: "Home", href: "/" }, { name: race ? "Events" : "Concerts & events", href: EVENTS_HUB_PATH }, { name: tour.tourName }]} />
          <div className="mt-6">
            <EventTourPageView tour={tour} published={published} />
          </div>
        </div>
      </main>
      <Footer />
    </>
  );
}
