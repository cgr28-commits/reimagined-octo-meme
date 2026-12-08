import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { EVENTS_REQUEST_PAGES_ENABLED } from "@/lib/events-public";
import EventTourPreviewClient from "@/components/EventTourPreviewClient";

export const metadata: Metadata = { title: "Tour page preview", robots: { index: false, follow: false } };

export default function EventTourPreviewPage() {
  if (!EVENTS_REQUEST_PAGES_ENABLED) notFound();
  return <EventTourPreviewClient />;
}
