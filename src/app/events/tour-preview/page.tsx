import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { BESPOKE_PUBLIC_PAGES_ENABLED } from "@/lib/bespoke-public";
import EventTourPreviewClient from "@/components/EventTourPreviewClient";

export const metadata: Metadata = { title: "Tour page preview", robots: { index: false, follow: false } };

export default function EventTourPreviewPage() {
  if (!BESPOKE_PUBLIC_PAGES_ENABLED) notFound();
  return <EventTourPreviewClient />;
}
