import type { Metadata } from "next";
import "../../../home-white-canvas.css";
import "../../../white-quote-pages.css";
import AddAStopPreviewClient from "@/components/AddAStopPreviewClient";
import { SITE } from "@/lib/data";

export const metadata: Metadata = {
  title: `Add a stop preview | ${SITE.name}`,
  description: "Preview only. Made-up addresses and example prices. Nothing can be booked.",
  robots: { index: false, follow: false },
};

export default function AddAStopPreviewPage() {
  return <AddAStopPreviewClient />;
}
