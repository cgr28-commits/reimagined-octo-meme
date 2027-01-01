import type { Metadata } from "next";
// White canvas and navy quote card, home page only (#1386). Every rule starts from <main data-home-white>.
import "./home-white-canvas.css";
import ChristmasVideoSection from "@/components/ChristmasVideoSection";
import Design3QuickLinks from "@/components/Design3QuickLinks";
import Header from "@/components/Header";
import HeroSlideshow from "@/components/HeroSlideshow";
import AirportsSection from "@/components/AirportsSection";
import PopularBelfastTransfers from "@/components/PopularBelfastTransfers";
import VitoGroupTransfersSection from "@/components/VitoGroupTransfersSection";
import FlightStatusSection from "@/components/FlightStatusSection";
import AreasSection from "@/components/AreasSection";
import WhyChooseUsSection from "@/components/WhyChooseUsSection";
import DriverTrackingSection from "@/components/DriverTrackingSection";
import DriverUpdatesShowcase from "@/components/DriverUpdatesShowcase";
import FAQSection from "@/components/FAQSection";
import ToursTeaserSection from "@/components/ToursTeaserSection";
import VehiclesSection from "@/components/VehiclesSection";
import ChauffeurSection from "@/components/ChauffeurSection";
import EmergePromoCard from "@/components/EmergePromoCard";
import Footer from "@/components/Footer";
import { HOMEPAGE_SEO_DESCRIPTION, HOMEPAGE_SEO_TITLE, SERVICE_FLAGS, SITE } from "@/lib/data";
import { THREE_AIRPORTS_HERO } from "@/lib/homepage-desktop-hero";
import { HOMEPAGE_FRAMED_PHOTO_PRELOAD } from "@/lib/homepage-hero-preload";
import { absoluteSiteUrl, withBasePath } from "@/lib/paths";
import { isChristmasVideoLive } from "@/lib/seasonal";
import { getFaqPageJsonLd } from "@/lib/structured-data";

export const metadata: Metadata = {
  title: HOMEPAGE_SEO_TITLE,
  description: HOMEPAGE_SEO_DESCRIPTION,
  alternates: {
    canonical: "/",
  },
  openGraph: {
    title: HOMEPAGE_SEO_TITLE,
    description: HOMEPAGE_SEO_DESCRIPTION,
    url: "/",
    // Page-level openGraph replaces the layout's, so the share image must be repeated here.
    images: [
      {
        url: absoluteSiteUrl("/og-image-square.png?v=20261113b"),
        width: 1200,
        height: 1200,
        alt: `${SITE.name} — Premium Airport Transfers`,
      },
    ],
  },
};

export default function Home() {
  const faqLd = getFaqPageJsonLd();

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(faqLd) }}
      />
      {/* Phones: start the hero photo with the page, not after the stylesheet (23 Dec 2026).
          Loading only: nothing on the page looks different. See src/lib/homepage-hero-preload.ts.
          Since the white home page (#1386) the phone photo is the framed picture of the three airports. */}
      <link
        rel="preload"
        as="image"
        href={withBasePath(HOMEPAGE_FRAMED_PHOTO_PRELOAD.href)}
        type={HOMEPAGE_FRAMED_PHOTO_PRELOAD.type}
        media={HOMEPAGE_FRAMED_PHOTO_PRELOAD.media}
        fetchPriority="high"
      />
      <Header />
      {/* data-home-white: the home page's white canvas and navy quote card (src/app/home-white-canvas.css).
          A styling hook only; no other page sets it. */}
      <main className="overflow-x-clip" data-white-quote="" data-home-white="">
        {/* Desktop (1200px+): no rotating boxes; the wording has more room and the quote tool
            sits lower and bigger (owner, 17 Nov 2026). Phones and tablets are unchanged.
            The photograph is the home page's own: Belfast International, Dublin Airport and Belfast City
            side by side (owner, 29 Dec 2026, white home page preview #1386; before that, the two-airport
            picture of 25 Dec 2026, which the airports hub and the Belfast and Dublin Airport pages keep).
            See src/lib/homepage-desktop-hero.ts. */}
        <HeroSlideshow homepageQuickPicks desktopRoomy heroBackground={THREE_AIRPORTS_HERO} />
        {/* "Book. Stay informed. Relax." driver updates showcase, directly below the quote
            calculator (owner, 12 Dec 2026). Replaces the Stay Connected card further down. */}
        <DriverUpdatesShowcase />
        {/* Christmas video below the quote calculator — dates in CHRISTMAS_VIDEO (src/lib/seasonal.ts) */}
        <ChristmasVideoSection initiallyLive={isChristmasVideoLive()} />
        <Design3QuickLinks />
        <AirportsSection />
        <PopularBelfastTransfers />
        <VitoGroupTransfersSection />
        <FlightStatusSection />
        <AreasSection />
        {/* Soft-hidden via SERVICE_FLAGS — set dayTrips: true in data.ts to restore */}
        {SERVICE_FLAGS.dayTrips ? <ToursTeaserSection /> : null}
        <VehiclesSection />
        {/* Soft-hidden via SERVICE_FLAGS — set chauffeur: true in data.ts to restore */}
        {SERVICE_FLAGS.chauffeur ? <ChauffeurSection /> : null}
        <WhyChooseUsSection />
        {/* Soft-hidden via SERVICE_FLAGS.liveDriverTracking — set true in data.ts to restore */}
        {SERVICE_FLAGS.liveDriverTracking ? <DriverTrackingSection /> : null}
        <EmergePromoCard />
        <FAQSection />
      </main>
      <Footer />
    </>
  );
}
