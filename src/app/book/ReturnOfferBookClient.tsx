"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import QuoteCard from "@/components/QuoteCard";
import { fetchReturnOfferByToken, type ReturnOfferDetails } from "@/lib/return-offer-api";
import { useMobileDesign3 } from "@/lib/use-mobile-design3";
import { formatUkDate, todayLondonDate } from "../../../shared/uk-time";

function readTokenFromLocation(): string {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.search).get("returnOffer")?.trim() ?? "";
}

/** 5% loyalty offer: the customer enters any airport transfer; the Worker checks the link and the fare. */
function LoyaltyOfferInner() {
  const searchParams = useSearchParams();
  // Phones and tablets (Design 3, below 1200px) use the current homepage-style quote: Design 3 hides a
  // standard quote's price card and shows a bottom price bar only on homepage-style quotes. Desktop keeps
  // the standard quote layout (approved 19 Dec 2026).
  const phoneDesign = useMobileDesign3();
  const [token, setToken] = useState(
    () => searchParams.get("returnOffer")?.trim() ?? "",
  );
  const [loadedToken, setLoadedToken] = useState("");
  const [offer, setOffer] = useState<ReturnOfferDetails | null>(null);
  const [error, setError] = useState("");
  const [state, setState] = useState<"loading" | "ok" | "invalid">("loading");

  useEffect(() => {
    setToken(searchParams.get("returnOffer")?.trim() ?? readTokenFromLocation());
  }, [searchParams]);

  useEffect(() => {
    if (!token) {
      setState("invalid");
      setError("This offer link is invalid or no longer available.");
      return;
    }
    let cancelled = false;
    (async () => {
      setState("loading");
      const loaded = await fetchReturnOfferByToken(token).catch(() => ({
        ok: false as const, error: "We couldn’t load your offer. Please refresh to try again.",
      }));
      if (cancelled) return;
      if (!loaded.ok) {
        setState("invalid");
        setError(loaded.error);
        setOffer(null);
        return;
      }
      setLoadedToken(token);
      setOffer(loaded.quote);
      setState("ok");
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  if (state === "loading" || (state === "ok" && token !== loadedToken)) {
    return <p className="text-center text-sm text-white/70">Loading your offer…</p>;
  }

  if (state === "invalid" || !offer) {
    return (
      <div className="mx-auto max-w-lg rounded-2xl border border-white/10 bg-navy/60 p-6 text-center">
        <p className="text-sm font-semibold text-white">Offer unavailable</p>
        <p className="mt-2 text-sm text-white/70">{error}</p>
        <Link href="/#quote" className="btn-primary mt-5 inline-flex">
          Get Your Fixed Quote
        </Link>
      </div>
    );
  }

  return (
    <>
      <div className="px-2 pb-5 text-[#071c38]" data-loyalty-offer>
        <h1 className="text-balance text-2xl font-bold tracking-tight">
          {offer.firstName ? `Welcome back, ${offer.firstName}` : "Welcome back"}
        </h1>
        <p className="mt-1 text-pretty text-sm leading-relaxed text-[#33445a]">
          Here’s {offer.discountPercentLabel} off your next airport transfer. Choose your pickup, destination, date and
          time, and we’ll apply it for you.
        </p>
        <p className="mt-2 text-xs leading-relaxed text-[#33445a]">
          One use only{offer.expiresAt ? `, valid until ${formatUkDate(todayLondonDate(new Date(offer.expiresAt)))}` : ""}.
          It can’t be combined with other discounts. Booking outbound and return together?{" "}
          <Link href="/#quote" className="font-semibold text-[#1a7f2e] underline underline-offset-2">Use our main quote page</Link>.
        </p>
      </div>
      {/* data-hub-quote only on phones/tablets. No id="quote": the #quote-scoped Design 3 rules assume the
          homepage hero layout and broke this page (checked 19 Dec 2026); the unscoped Design 3 rules,
          bottom bar and return-book.css give the current phone design here. */}
      <div data-hub-quote={phoneDesign ? "" : undefined}>
        <QuoteCard presentation={phoneDesign ? "homepage" : undefined} returnOfferToken={token} />
      </div>
    </>
  );
}

export default function ReturnOfferBookClient() {
  return (
    <Suspense fallback={<p className="text-center text-sm text-white/70">Loading your offer…</p>}>
      <LoyaltyOfferInner />
    </Suspense>
  );
}
