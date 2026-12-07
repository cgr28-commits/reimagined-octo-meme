"use client";

/**
 * Owner-only preview of any tour page (draft or published) exactly as visitors will see it.
 * The owner key arrives from the dashboard tab that opened this one, by postMessage on this
 * origin only. It is never put in the URL or stored.
 */
import { useEffect, useState } from "react";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import LandingBreadcrumbs from "@/components/LandingBreadcrumbs";
import EventTourPageView from "@/components/EventTourPageView";
import { LANDING_PAGE_MAIN_CLASS } from "@/lib/landing-page-layout";
import { EVENTS_HUB_PATH } from "@/lib/bespoke-public";
import { fetchOwnerEventTours, fetchOwnerHeroObjectUrl } from "@/lib/event-tours-api";
import { toTourView, type EventTourRecord } from "../../shared/event-tours";

export default function EventTourPreviewClient() {
  const [state, setState] = useState<{ record: EventTourRecord; hero?: string } | null>(null);
  const [message, setMessage] = useState("Waiting for the Owner Dashboard…");

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("id") ?? "";
    async function onMessage(event: MessageEvent) {
      if (event.origin !== window.location.origin || event.data?.type !== "tour-preview-key" || typeof event.data.ownerKey !== "string") return;
      window.removeEventListener("message", onMessage);
      try {
        const { tours } = await fetchOwnerEventTours(event.data.ownerKey);
        const record = tours.find((t) => t.id === id);
        if (!record) return setMessage("That page was not found.");
        const hero = record.hero ? await fetchOwnerHeroObjectUrl(event.data.ownerKey, id) : null;
        setState({ record, ...(hero ? { hero } : {}) });
      } catch {
        setMessage("Could not load the preview. Open it again from the Owner Dashboard.");
      }
    }
    window.addEventListener("message", onMessage);
    window.opener?.postMessage({ type: "tour-preview-ready" }, window.location.origin);
    if (!window.opener) setMessage("Open this preview from the Owner Dashboard (Tour pages → Preview).");
    return () => window.removeEventListener("message", onMessage);
  }, []);

  if (!state) return <main className="p-8 text-center text-sm text-slate-700" data-tour-preview-waiting>{message}</main>;
  const tour = toTourView(state.record);
  return (
    <>
      <Header />
      <main className={LANDING_PAGE_MAIN_CLASS} data-tour-preview>
        <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
          <LandingBreadcrumbs items={[{ name: "Home", href: "/" }, { name: "Concerts & events", href: EVENTS_HUB_PATH }, { name: tour.tourName }]} />
          <div className="mt-6">
            <EventTourPageView tour={tour} published={false} heroOverride={state.hero ? { src: state.hero, alt: tour.hero?.alt ?? "" } : undefined} />
          </div>
        </div>
      </main>
      <Footer />
    </>
  );
}
