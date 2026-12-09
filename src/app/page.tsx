import type { Metadata } from "next";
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
import DriverUpdatesBenefits from "@/components/DriverUpdatesBenefits";
import FAQSection from "@/components/FAQSection";
import ToursTeaserSection from "@/components/ToursTeaserSection";
import VehiclesSection from "@/components/VehiclesSection";
import ChauffeurSection from "@/components/ChauffeurSection";
import EmergePromoCard from "@/components/EmergePromoCard";
import Footer from "@/components/Footer";
import { HOMEPAGE_SEO_DESCRIPTION, HOMEPAGE_SEO_TITLE, SERVICE_FLAGS, SITE } from "@/lib/data";
import { absoluteSiteUrl } from "@/lib/paths";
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
      <Header />
      <main className="overflow-x-clip">
        {/* Desktop (1200px+): no rotating boxes; the wording has more room and the quote tool
            sits lower and bigger (owner, 17 Nov 2026). Phones and tablets are unchanged. */}
        <HeroSlideshow homepageQuickPicks desktopRoomy />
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
        <div className="mx-auto max-w-7xl px-4 pb-10 sm:px-6 lg:max-w-[1400px] lg:px-10" id="driver-updates">
          <DriverUpdatesBenefits />
        </div>
        {/* Soft-hidden via SERVICE_FLAGS.liveDriverTracking — set true in data.ts to restore */}
        {SERVICE_FLAGS.liveDriverTracking ? <DriverTrackingSection /> : null}
        <EmergePromoCard />
        <FAQSection />
      </main>
      <Footer />
    </>
  );
}
