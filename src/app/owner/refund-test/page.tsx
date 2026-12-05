import type { Metadata } from "next";
import OwnerStripeRefundTestClient from "@/components/OwnerStripeRefundTestClient";
import { SITE } from "@/lib/data";

export const metadata: Metadata = {
  title: `Refund Test (Stripe test mode) | ${SITE.name}`,
  description: "Owner-only refund test in Stripe test mode. No real money. Not for customers.",
  robots: {
    index: false,
    follow: false,
  },
  alternates: {
    canonical: "/owner/refund-test/",
  },
};

export default function OwnerRefundTestPage() {
  return <OwnerStripeRefundTestClient />;
}
