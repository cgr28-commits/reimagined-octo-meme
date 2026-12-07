"use client";

import { useMemo, useState } from "react";
import EventRequestForm from "@/components/EventRequestForm";
import { tourDateAsEvent, type EventTour } from "@/lib/event-tours";

function dayLabel(iso: string) {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "long", timeZone: "UTC" });
}

/** City + date picker that fills the personalised request form with the chosen concert. */
export default function EventTourRequestClient({ tour }: { tour: EventTour }) {
  const [citySlug, setCitySlug] = useState(tour.cities[0].slug);
  const [dateId, setDateId] = useState(tour.cities[0].dates[0].id);
  const city = tour.cities.find((c) => c.slug === citySlug) ?? tour.cities[0];
  const date = city.dates.find((d) => d.id === dateId) ?? city.dates[0];
  const event = useMemo(() => tourDateAsEvent(tour, city, date), [tour, city, date]);

  const chip = (on: boolean) =>
    `min-h-11 rounded-full border px-4 text-sm font-semibold transition ${on ? "border-emerald bg-emerald text-navy" : "border-white/20 bg-white/5 text-white hover:border-emerald/60"}`;

  return (
    <div data-tour-request>
      <fieldset className="rounded-2xl border border-white/10 bg-white/[0.03] p-5">
        <legend className="px-1 text-sm font-semibold uppercase tracking-widest text-emerald">1. Choose your concert</legend>
        <p className="text-sm text-white/70">City</p>
        <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="Concert city">
          {tour.cities.map((c) => (
            <button
              key={c.slug}
              type="button"
              data-tour-city={c.slug}
              aria-pressed={c.slug === city.slug}
              className={chip(c.slug === city.slug)}
              onClick={() => {
                setCitySlug(c.slug);
                setDateId(c.dates[0].id);
              }}
            >
              {c.city}
            </button>
          ))}
        </div>
        <p className="mt-4 text-sm text-white/70">Date at {city.venueName}</p>
        <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="Concert date">
          {city.dates.map((d) => (
            <button key={d.id} type="button" data-tour-date={d.date} aria-pressed={d.id === date.id} className={chip(d.id === date.id)} onClick={() => setDateId(d.id)}>
              {dayLabel(d.date)}
            </button>
          ))}
        </div>
        <p className="mt-4 text-sm text-white/80" data-tour-selected>
          {tour.artist} · {city.venueName}, {city.city} · {dayLabel(date.date)} {date.date.slice(0, 4)}
        </p>
      </fieldset>
      <div className="mt-8">
        <h2 className="mb-4 text-sm font-semibold uppercase tracking-widest text-emerald">2. Request a personalised quote</h2>
        <EventRequestForm key={event.id} event={event} />
      </div>
    </div>
  );
}
