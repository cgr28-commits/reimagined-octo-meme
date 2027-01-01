import type { Metadata } from "next";
import OwnerJourneyStopsClient from "@/components/OwnerJourneyStopsClient";
import OwnerPortalHeader from "@/components/OwnerPortalHeader";
import { SITE } from "@/lib/data";

export const metadata: Metadata = {
  title: `Add a stop | ${SITE.name}`,
  description: "Owner-only switch and trial quote for journeys with stops.",
  robots: { index: false, follow: false },
};

export default function OwnerAddAStopPage() {
  return (
    <div className="min-h-screen overflow-x-clip bg-navy">
      <OwnerPortalHeader title="Add a stop" variant="owner" />
      <div className="pt-[calc(4.75rem+env(safe-area-inset-top))] md:pt-[calc(4.5rem+env(safe-area-inset-top))]">
        <OwnerJourneyStopsClient />
      </div>
    </div>
  );
}
