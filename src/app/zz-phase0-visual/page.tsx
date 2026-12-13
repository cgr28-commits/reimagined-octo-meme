"use client";
// Staging-test branch only (never merged): renders the two owner panels PR #1177 changes, for the
// WebKit (Safari engine) screenshots. Every request it makes is answered by sample data in the test.
import OwnerEmptyLegsPanel from "@/components/OwnerEmptyLegsPanel";
import OwnerSmartAvailabilityPanel from "@/components/OwnerSmartAvailabilityPanel";

export default function Phase0VisualCheckPage() {
  return (
    <main>
      <div>
        <OwnerEmptyLegsPanel ownerKey="visual-check-only" />
        <OwnerSmartAvailabilityPanel ownerKey="visual-check-only" />
      </div>
    </main>
  );
}
