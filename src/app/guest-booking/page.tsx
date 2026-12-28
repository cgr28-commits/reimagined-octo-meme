import type { Metadata } from "next";
import "./guest-booking.css";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import { LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS } from "@/lib/landing-page-layout";
import { SITE } from "@/lib/data";
import { GUEST_LINK_SCRIPT } from "@/lib/guest-link";
import GuestBookingClient from "./GuestBookingClient";

export const metadata: Metadata = {
  title: { absolute: `Guest Booking | ${SITE.name}` },
  description: "Book your transfer with your accommodation's guest offer.",
  // Reached only from a partner's own website. Never in search results.
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default function GuestBookingPage() {
  return (
    <>
      {/* Before anything else runs: takes the link's key out of the address bar, so it isn't in page views or shared by accident. */}
      <script dangerouslySetInnerHTML={{ __html: GUEST_LINK_SCRIPT }} />
      <Header />
      <main data-guest-booking className={LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS}>
        <GuestBookingClient />
      </main>
      <Footer />
    </>
  );
}
