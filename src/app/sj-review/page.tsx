"use client";
// Review-only page on claude/stage2b-webkit-review (never merged).
import OwnerSmartJourneyPanel from "@/components/OwnerSmartJourneyPanel";
export default function Page() {
  return (
    <main style={{ maxWidth: 560, margin: "0 auto", padding: 12 }}>
      <OwnerSmartJourneyPanel ownerKey="isolated-harness-owner-key" />
    </main>
  );
}
