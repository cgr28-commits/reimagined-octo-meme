// REVIEW ONLY — never committed. Renders the Smart Journey panel against the isolated harness.
import OwnerSmartJourneyPanel from "@/components/OwnerSmartJourneyPanel";
export const metadata = { robots: { index: false, follow: false } };
export default function Page() {
  return (
    <main style={{ background: "#fff", minHeight: "100vh", padding: "8px 0" }}>
      <OwnerSmartJourneyPanel ownerKey="isolated-harness-owner-key" />
    </main>
  );
}
