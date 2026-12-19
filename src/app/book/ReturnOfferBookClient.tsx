"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import QuoteCard from "@/components/QuoteCard";
import { fetchReturnOfferByToken, type ReturnOfferDetails } from "@/lib/return-offer-api";
import { selectedPlaceFromReturnOffer } from "@/lib/selected-place";
import { useMobileDesign3 } from "@/lib/use-mobile-design3";

type TripDirection = "to-airport" | "from-airport";

function readTokenFromLocation(): string {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.search).get("returnOffer")?.trim() ?? "";
}

function ReturnOfferInner() {
  const searchParams = useSearchParams();
  // Phones and tablets (Design 3, below 1200px) use the current homepage-style quote: Design 3 hides a
  // standard quote's price card and shows a bottom price bar only on homepage-style quotes. Desktop keeps
  // the standard quote layout (approved 19 Dec 2026).
  const phoneDesign = useMobileDesign3();
  const [token, setToken] = useState(
    () => searchParams.get("returnOffer")?.trim() ?? "",
  );
  const [loadedToken, setLoadedToken] = useState("");
  const [quote, setQuote] = useState<ReturnOfferDetails | null>(null);
  const [error, setError] = useState("");
  const [state, setState] = useState<"loading" | "ok" | "invalid">("loading");

  useEffect(() => {
    setToken(searchParams.get("returnOffer")?.trim() ?? readTokenFromLocation());
  }, [searchParams]);

  useEffect(() => {
    if (!token) {
      setState("invalid");
      setError("This return offer link is invalid or no longer available.");
      return;
    }
    let cancelled = false;
    (async () => {
      setState("loading");
      const loaded = await fetchReturnOfferByToken(token).catch(() => ({
        ok: false as const, error: "We couldn’t load your journey. Please refresh to try again.",
      }));
      if (cancelled) return;
      if (!loaded.ok) {
        setState("invalid");
        setError(loaded.error);
        setQuote(null);
        return;
      }
      setLoadedToken(token);
      setQuote(loaded.quote);
      setState("ok");
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  if (state === "loading" || (state === "ok" && token !== loadedToken)) {
    return (
      <p className="text-center text-sm text-white/70">Loading your return journey…</p>
    );
  }

  if (state === "invalid" || !quote) {
    return (
      <div className="mx-auto max-w-lg rounded-2xl border border-white/10 bg-navy/60 p-6 text-center">
        <p className="text-sm font-semibold text-white">Return offer unavailable</p>
        <p className="mt-2 text-sm text-white/70">{error}</p>
        <Link href="/#quote" className="btn-primary mt-5 inline-flex">
          Get Your Fixed Quote
        </Link>
      </div>
    );
  }

  const direction: TripDirection =
    quote.direction === "airport_to_local" ? "to-airport" : "from-airport";
  const localAddress = quote.localAddressLabel;
  const confirmedPickup = selectedPlaceFromReturnOffer(quote.pickupPlace);
  const confirmedDropoff = selectedPlaceFromReturnOffer(quote.dropoffPlace);

  return (
    <>
      <div className="px-2 pb-5 text-[#071c38]">
        <h1 className="text-2xl font-bold tracking-tight">
          {quote.firstName ? `Welcome back, ${quote.firstName}` : "Welcome back"}
        </h1>
        <p className="mt-1 text-sm text-[#33445a]">We’ve reversed your original journey. Check the details below and choose your travel date and time.</p>
        <div className="mt-4 space-y-3 rounded-xl border border-[#dde4ec] bg-[#f4f7fa] p-4">
          {([["Pickup", quote.pickupLabel], ["Drop-off", quote.dropoffLabel]] as const).map(([label, address]) => (
            <div key={label} className="flex gap-3">
              <div aria-hidden="true" className="mt-1.5 h-3 w-3 shrink-0 rounded-full border-[3px] border-[#168039]" />
              <dl className="min-w-0">
                <dt className="text-xs font-semibold uppercase tracking-wider">{label}</dt>
                <dd className="mt-0.5 break-words font-semibold [overflow-wrap:anywhere]">{address}</dd>
              </dl>
            </div>
          ))}
        </div>
      </div>
      {/* data-hub-quote only on phones/tablets. No id="quote": the #quote-scoped Design 3 rules assume the
          homepage hero layout and broke this page (checked 19 Dec 2026); the unscoped Design 3 rules,
          bottom bar and return-book.css give the current phone design here. */}
      <div data-hub-quote={phoneDesign ? "" : undefined}>
      <QuoteCard
        presentation={phoneDesign ? "homepage" : undefined}
        initialAirportCode={quote.airportCode}
        initialDirection={direction}
        initialAddressHint={localAddress}
        initialJourneyIntent={direction}
        initialPickupPlace={confirmedPickup}
        initialDropoffPlace={confirmedDropoff}
        returnOfferToken={token}
      />
      </div>
    </>
  );
}

export default function ReturnOfferBookClient() {
  return (
    <Suspense
      fallback={
        <p className="text-center text-sm text-white/70">Loading your return journey…</p>
      }
    >
      <ReturnOfferInner />
    </Suspense>
  );
}
