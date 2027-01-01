"use client";

import Link from "next/link";
import { useId, useState } from "react";
import type { CoverageLocation } from "@/lib/homepage-coverage";

/** Phones show this many first. Every link is always in the page's HTML. */
const PHONE_PREVIEW_COUNT = 8;

const chipClass =
  "flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm text-white/75 transition-colors hover:bg-emerald/10 hover:text-white";

const pin = (
  <svg className="h-4 w-4 shrink-0 text-emerald" fill="currentColor" viewBox="0 0 20 20" aria-hidden>
    <path
      fillRule="evenodd"
      d="M5.05 4.05a7 7 0 119.9 9.9L10 18.9l-4.95-4.95a7 7 0 010-9.9zM10 11a2 2 0 100-4 2 2 0 000 4z"
      clipRule="evenodd"
    />
  </svg>
);

export default function CoverageGroup({
  title,
  note,
  locations,
  columnsClass,
  className = "",
}: {
  title: string;
  note: string;
  locations: CoverageLocation[];
  columnsClass: string;
  className?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();

  return (
    <div
      data-coverage-group={title}
      className={`rounded-2xl border border-white/10 bg-white/[0.03] p-6 ${className}`}
    >
      <h3 className="text-lg font-bold text-white">{title}</h3>
      <p className="mt-1 text-sm text-white/55">{note}</p>
      {/* Chips sit directly in the grid: the phone styles for #areas target the grid's children. */}
      <div id={listId} className={`mt-4 grid grid-cols-2 gap-2 ${columnsClass}`}>
        {locations.map((location, index) => {
          const hiddenOnPhone = !expanded && index >= PHONE_PREVIEW_COUNT ? " max-md:hidden!" : "";
          return location.href ? (
            <Link key={location.name} href={location.href} className={chipClass + hiddenOnPhone}>
              {pin}
              {location.name}
            </Link>
          ) : (
            <div key={location.name} className={chipClass + hiddenOnPhone}>
              {pin}
              {location.name}
            </div>
          );
        })}
      </div>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => setExpanded((value) => !value)}
        className="mt-3 inline-flex min-h-11 items-center text-sm font-semibold text-emerald md:hidden"
      >
        {expanded ? "Show fewer" : `Show all ${locations.length} locations`}
      </button>
    </div>
  );
}
