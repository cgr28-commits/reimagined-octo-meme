import type { Metadata } from "next";
import ReviewLinkClient from "./ReviewLinkClient";

export const metadata: Metadata = {
  title: "Leave a Google Review | My Airport Taxi NI",
  robots: {
    index: false,
    follow: false,
    googleBot: { index: false, follow: false },
  },
  referrer: "no-referrer",
};

/**
 * Where the buttons in a review email or WhatsApp reminder lead. Not linked from the site and not
 * in the sitemap. The random token is read in the browser from ?t= and taken off the address bar
 * straight away; it says nothing about the customer.
 */
export default function ReviewPage() {
  return <ReviewLinkClient />;
}
