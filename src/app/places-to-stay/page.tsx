import type { Metadata } from "next";
import Link from "next/link";
import "../accommodation-partners/accommodation-partners.css";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import PartnerListings from "@/components/accommodation-partners/PartnerListings";
import { SITE } from "@/lib/data";
import { PARTNER_LISTING_PATH, PARTNER_PAGE_PATH } from "../../../shared/accommodation-partners";

export const metadata: Metadata = {
  title: { absolute: `Places to Stay | ${SITE.name}` },
  description: "Hotels, guest houses and B&Bs that partner with My Airport Taxi NI.",
  alternates: { canonical: PARTNER_LISTING_PATH },
  // Kept out of search results while the owner's SEO stability freeze is in place (AGENTS.md).
  robots: { index: false, follow: true },
};

export default function PlacesToStayPage() {
  return (
    <>
      <Header />
      <main className="partner-page min-h-screen overflow-x-clip pb-20 pt-28 md:pt-40">
        <div className="mx-auto w-full max-w-[1200px] px-[clamp(16px,4vw,32px)]">
          <h1 className="partner-display text-[clamp(36px,9vw,58px)] leading-[1.05] text-[#071c38]">Places to stay</h1>
          <p className="mt-4 max-w-2xl text-lg leading-relaxed">Accommodation that partners with My Airport Taxi NI. Please book your stay with the property itself.</p>
          <PartnerListings />
          <p className="mt-12 leading-relaxed">Run a hotel, guest house or B&amp;B? <Link href={PARTNER_PAGE_PATH} className="inline-flex min-h-11 items-center font-bold text-[#071c38] underline decoration-[#2fbf4a] decoration-2 underline-offset-4">See our Accommodation Partner Programme</Link></p>
        </div>
      </main>
      <Footer />
    </>
  );
}
