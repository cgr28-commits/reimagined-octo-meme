"use client";

import { useEffect, useState } from "react";
import { fetchPartnerListings } from "@/lib/accommodation-partners-api";

/** Until the owner switches guest discounts on, the page says plainly that they aren't running yet. */
export default function PartnerLaunchNote() {
  const [live, setLive] = useState(false);
  useEffect(() => {
    let on = true;
    void fetchPartnerListings().then((r) => { if (on && r?.discountsLive) setLive(true); });
    return () => { on = false; };
  }, []);
  return (
    <p data-soft data-partner-launch={live ? "live" : "opening"} className="mt-5 max-w-xl text-[0.95rem] leading-relaxed">
      {live
        ? "Each guest link is switched on once we’ve approved your application and checked your website."
        : "Applications are open. Guest discounts aren’t running yet: we’ll tell approved partners as soon as their links are switched on."}
    </p>
  );
}
