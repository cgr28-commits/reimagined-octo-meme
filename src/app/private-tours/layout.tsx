import type { Metadata } from "next";
import Link from "next/link";
import "./private-tours.css";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import FloatingItinerary from "@/components/private-tours/FloatingItinerary";
import ToursNav from "@/components/private-tours/ToursNav";
import { TOURS_LIVE } from "@/lib/private-tours-mode";

export const metadata: Metadata = TOURS_LIVE
  ? {
      title: { default: "Private Tours from Belfast | My Airport Taxi NI", template: "%s | My Airport Taxi NI" },
      description: "Private tours from Belfast with a private local driver. Choose a signature tour or build your own day, then request a personal quote.",
      alternates: { canonical: "/private-tours/" },
      robots: { index: true, follow: true },
    }
  : {
      title: "Private Tours (staging preview)",
      description: "Private tours from Belfast with a private local driver. Staging preview: not live.",
      robots: { index: false, follow: false },
    };

export default function PrivateToursLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Header />
      <div className="pt">
        <ToursNav />
        {TOURS_LIVE ? null : <div className="pt-banner" role="note"><b>Staging preview.</b> Provisional journey estimates and prices. Nothing here is live, bookable or charged.</div>}
        <main id="pt-main">{children}</main>
        <FloatingItinerary />
        <aside className="pt-foot" aria-label="About our private tours">
          <p>
            Your driver is a private local driver. Tours are driven, not guided. Journey times are provisional estimates until your private quote is confirmed.
            Entry tickets are not included unless your quote says so.
          </p>
          <p className="pt-foot-links">
            <Link href="/private-tours/">Private Tours home</Link>
            <Link href="/private-tours/#tours">Signature tours</Link>
            <Link href="/">Main website</Link>
          </p>
        </aside>
      </div>
      <Footer />
    </>
  );
}
