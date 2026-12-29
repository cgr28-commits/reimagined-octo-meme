"use client";

import { useEffect, useState } from "react";
import PartnerListingCard from "./PartnerListingCard";
import { fetchPartnerListings, partnerPhotoUrl } from "@/lib/accommodation-partners-api";
import type { PublicPartnerListing } from "../../../shared/accommodation-partners";

export default function PartnerListings() {
  const [listings, setListings] = useState<PublicPartnerListing[] | null | "failed">(null);
  useEffect(() => {
    let on = true;
    void fetchPartnerListings().then((r) => { if (on) setListings(r ? r.listings : "failed"); });
    return () => { on = false; };
  }, []);
  if (listings === null) return <p role="status" className="mt-8 text-lg">Loading places to stay…</p>;
  if (listings === "failed") return <p role="alert" className="mt-8 text-lg">We couldn’t load the list just now. Please refresh the page.</p>;
  if (!listings.length) return <p data-partner-listings="none" className="mt-8 rounded-[20px] border border-[#dce3ec] bg-white p-6 text-lg">Our first accommodation partners will appear here soon.</p>;
  return (
    <div data-partner-listings={listings.length} className="mt-8 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
      {listings.map((l) => <PartnerListingCard key={l.id} name={l.name} location={l.location} type={l.type} description={l.description} website={l.website} image={l.photoId ? partnerPhotoUrl(l.photoId) : null} />)}
    </div>
  );
}
