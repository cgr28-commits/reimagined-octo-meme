import type { Metadata } from "next";
import OwnerRefundTestClient from "@/components/OwnerRefundTestClient";
import { SITE } from "@/lib/data";

export const metadata: Metadata = {
  title: `Legacy SumUp test bookings | ${SITE.name}`,
  description: "Owner-only. Refunds for £1 SumUp test bookings made before 5 Dec 2026. Not for customers.",
  robots: {
    index: false,
    follow: false,
  },
  alternates: {
    canonical: "/owner/refund-test/sumup/",
  },
};

export default function OwnerLegacySumUpRefundTestPage() {
  return <OwnerRefundTestClient />;
}
