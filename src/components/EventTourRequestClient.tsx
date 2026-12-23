"use client";

import { useMemo, useState } from "react";
import EventRequestForm from "@/components/EventRequestForm";
import { isInstantEventId } from "@/lib/event-instant-api";
import { isRaceDayTour } from "@/lib/event-tour-style";
import { tourPerformanceAsEvent, tourVenueGroups, type EventTourPublic } from "../../shared/event-tours";

export function dayLabel(iso: string) {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "long", timeZone: "UTC" });
}

/** City + date picker that fills the personalised request form with the chosen performance. */
export default function EventTourRequestClient({ tour }: { tour: EventTourPublic }) {
  const groups = useMemo(() => tourVenueGroups(tour), [tour]);
  const [venueKey, setVenueKey] = useState(groups[0]?.venue.key ?? "");
  const [perfId, setPerfId] = useState(groups[0]?.dates[0]?.id ?? "");
  const group = groups.find((g) => g.venue.key === venueKey) ?? groups[0];
  const perf = group?.dates.find((d) => d.id === perfId) ?? group?.dates[0];
  const race = isRaceDayTour(tour);
  const event = useMemo(() => {
    if (!group || !perf) return null;
    const base = tourPerformanceAsEvent(tour, group.venue, perf);
    // Race-day pages must never label the journey a concert.
    return race ? { ...base, category: "sport" as const, categoryLabel: "Race day", summary: `${group.venue.venueName}, ${group.venue.city}.` } : base;
  }, [tour, group, perf, race]);
  if (!group || !perf || !event) return null;

  const chip = (on: boolean) =>
    `min-h-11 rounded-full border px-4 text-sm font-semibold transition ${on ? "border-emerald bg-emerald text-navy" : "border-white/20 bg-white/5 text-white hover:border-emerald/60"}`;

  return (
    <div data-tour-request>
      <fieldset className="rounded-2xl border border-white/10 bg-white/[0.03] p-5">
        <legend className="px-1 text-sm font-semibold uppercase tracking-widest text-emerald">1. {race ? "Your race day" : "Choose your concert"}</legend>
        <p className="text-sm text-white/70">{race ? "Racecourse" : "City"}</p>
        <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label={race ? "Racecourse" : "Concert city"}>
          {groups.map((g) => (
            <button
              key={g.venue.key}
              type="button"
              data-tour-city={g.venue.city.toLowerCase()}
              aria-pressed={g.venue.key === group.venue.key}
              className={chip(g.venue.key === group.venue.key)}
              onClick={() => {
                setVenueKey(g.venue.key);
                setPerfId(g.dates[0].id);
              }}
            >
              {race ? g.venue.venueName : g.venue.city}
            </button>
          ))}
        </div>
        <p className="mt-4 text-sm text-white/70">Date at {group.venue.venueName}</p>
        <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label={race ? "Race day date" : "Concert date"}>
          {group.dates.map((d) => (
            <button key={d.id} type="button" data-tour-date={d.date} aria-pressed={d.id === perf.id} className={chip(d.id === perf.id)} onClick={() => setPerfId(d.id)}>
              {dayLabel(d.date)}
            </button>
          ))}
        </div>
        <p className="mt-4 text-sm text-white/80" data-tour-selected>
          {race ? group.venue.venueName : `${tour.artist} · ${group.venue.venueName}`}, {group.venue.city} · {dayLabel(perf.date)} {perf.date.slice(0, 4)}
        </p>
      </fieldset>
      <div className="mt-8">
        <h2 className="mb-4 text-sm font-semibold uppercase tracking-widest text-emerald">{isInstantEventId(event.id) ? "2. Your journey and price" : "2. Request a personalised quote"}</h2>
        <EventRequestForm key={event.id} event={event} />
      </div>
    </div>
  );
}
