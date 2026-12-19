import "./return-book.css";
import { businessWhatsAppChatUrl } from "../../../shared/business-email";
import type { Metadata } from "next";
import Link from "next/link";
import Logo from "@/components/Logo";
import ReturnOfferBookClient from "./ReturnOfferBookClient";
import StandaloneBrandBar from "@/components/StandaloneBrandBar";

export const metadata: Metadata = {
  title: "Book your return | My Airport Taxi NI",
  description: "Book your return airport transfer with a 5% return journey saving.",
  robots: { index: false, follow: false },
};

/**
 * Static-export friendly: the secure token is read from ?returnOffer= in the client.
 * Fare is never taken from the URL — the Worker validates the token and requotes.
 */
export default function BookReturnOfferPage() {
  return (
    <div className="min-h-screen bg-[#e9eef4]">
      <StandaloneBrandBar />
      <div className="mx-auto max-w-[640px] sm:py-8">
        <div className="border-b-4 border-[#2fbf4a] bg-[#071c38] px-5 py-5 text-center sm:rounded-t-2xl min-[75rem]:py-0">
          <Link href="/" aria-label="My Airport Taxi NI home" className="inline-block min-[75rem]:hidden">
            <Logo wide className="mx-auto h-11 w-auto max-w-full" priority />
          </Link>
        </div>
        <main data-customer-standalone data-return-book className="min-w-0 bg-white px-3 py-5 sm:px-6">
          <ReturnOfferBookClient />
        </main>
        <footer className="bg-[#071c38] px-4 py-6 text-center text-sm leading-7 text-[#c9d4e2] sm:rounded-b-2xl">
          <Link className="font-bold text-[#2fbf4a]" href="/">www.myairporttaxini.co.uk</Link>
          <div><a href={businessWhatsAppChatUrl()}>WhatsApp</a> · <Link href="/contact/">Contact</Link></div>
          <div><Link href="/terms/">Terms</Link> · <Link href="/privacy/">Privacy</Link></div>
        </footer>
      </div>
    </div>
  );
}
