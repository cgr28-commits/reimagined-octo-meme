"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import HeroSlideshow from "@/components/HeroSlideshow";
import { openGuestLink, type GuestLink } from "@/lib/accommodation-partners-api";
import { readGuestLinkKey } from "@/lib/guest-link";
import { selectedPlaceFromParts } from "@/lib/selected-place";

export default function GuestBookingClient() {
  const [key, setKey] = useState("");
  const [link, setLink] = useState<GuestLink | null>(null);
  const [direction, setDirection] = useState<"to" | "from">("to");
  useEffect(() => {
    let on = true;
    const open = () => {
      const k = readGuestLinkKey();
      setKey(k);
      setLink(null);
      void openGuestLink(k).then((r) => { if (on) setLink(r); });
    };
    open();
    window.addEventListener("hashchange", open);
    return () => { on = false; window.removeEventListener("hashchange", open); };
  }, []);

  if (!link) return <p role="status" className="px-4 pb-24 pt-40 text-center text-lg text-white">Opening your guest booking page…</p>;
  if (!link.ok) {
    return (
      <div data-guest-link="unavailable" className="mx-auto max-w-lg px-4 pb-24 pt-36 text-center text-white md:pt-44">
        <h1 className="text-2xl font-bold">This guest offer isn’t available</h1>
        <p role="alert" className="mt-3 leading-relaxed text-white/85">{link.message}</p>
        <Link className="btn-primary mt-6 inline-flex" href="/#quote">Get a standard quote</Link>
      </div>
    );
  }

  const { name, place: p } = link;
  const place = selectedPlaceFromParts({ ...p, displayAddress: p.label, postalCode: p.postcode });
  const banner = (
    <div data-guest-link="open" data-saved-quote-summary className="mx-auto flex max-w-[1400px] flex-col gap-3 rounded-2xl border border-emerald/40 bg-[#0b2a52] p-4 text-left text-white sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:p-5">
      <p className="text-sm leading-relaxed"><strong className="block text-base font-bold">Guest offer from {name}</strong>10% off Saloon and Estate fares to or from {name}. Excludes airport access charges and some busy dates.</p>
      <div role="group" aria-label="Which way are you travelling?" className="grid shrink-0 grid-cols-2 gap-2">
        {(["to", "from"] as const).map((d) => (
          <button key={d} type="button" aria-pressed={direction === d} onClick={() => setDirection(d)} data-guest-direction={d}
            className={`min-h-12 rounded-xl px-4 text-sm font-bold ${direction === d ? "bg-emerald text-navy" : "border border-white/40 text-white"}`}>
            {d === "to" ? "I’m arriving" : "I’m leaving"}
          </button>
        ))}
      </div>
    </div>
  );
  return (
    <HeroSlideshow
      // Changing direction starts a fresh quote with the property at the other end.
      key={`${key}-${direction}`}
      heading={direction === "to" ? `Your transfer to ${name}` : `Your transfer from ${name}`}
      intro="Your accommodation is already filled in. Add the rest of your journey for a fixed price."
      belowIntro={banner}
      quoteCardTitle="Your guest transfer"
      partner={{ token: key, name, place, direction }}
    />
  );
}
