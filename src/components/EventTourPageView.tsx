import type { ReactNode } from "react";
import RaceSevenSeaterNote from "@/components/RaceSevenSeaterNote";
import { isInstantEventId } from "@/lib/event-instant-api";
import Logo from "@/components/Logo";
import EventTourRequestClient from "@/components/EventTourRequestClient";
import { tourHeroSrc } from "@/lib/event-tours-public";
import { isRaceDayTour } from "@/lib/event-tour-style";
import { tourConcertCount, tourVenueGroups, type EventTourPublic } from "../../shared/event-tours";

const NAVY = "#071C38";
const EMERALD = "#2FBF4A";
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "21, 22 & 23 May 2027" for dates in one month; otherwise each date in full. */
export function formatDateRange(dates: string[]): string {
  const parts = dates.map((d) => ({ y: d.slice(0, 4), m: Number(d.slice(5, 7)) - 1, day: Number(d.slice(8, 10)) }));
  const sameMonth = parts.every((p) => p.m === parts[0].m && p.y === parts[0].y);
  const full = (p: (typeof parts)[number]) => `${p.day} ${MONTHS[p.m]} ${p.y}`;
  if (!sameMonth) return parts.map(full).join(" & ");
  const days = parts.map((p) => p.day);
  const list = days.length > 1 ? `${days.slice(0, -1).join(", ")} & ${days[days.length - 1]}` : String(days[0]);
  return `${list} ${MONTHS[parts[0].m]} ${parts[0].y}`;
}

const heroText = (opacity = 1) => ({ color: `rgba(255,255,255,${opacity})`, WebkitTextFillColor: `rgba(255,255,255,${opacity})` });

function Benefit({ title, note }: { title: string; note?: ReactNode }) {
  return (
    <li className="flex items-start gap-3">
      <span aria-hidden="true" className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: EMERALD }} />
      <span>
        <span className="block text-sm font-bold uppercase tracking-wide" style={heroText()}>{title}</span>
        {note ? <span className="block text-xs" style={heroText(0.7)}>{note}</span> : null}
      </span>
    </li>
  );
}

export default function EventTourPageView({ tour, published, heroOverride }: { tour: EventTourPublic; published: boolean; heroOverride?: { src: string; alt: string } }) {
  const groups = tourVenueGroups(tour);
  const hero = heroOverride ?? tourHeroSrc(tour);
  const total = tourConcertCount(tour);
  const race = isRaceDayTour(tour);
  const eventId = `tour-${tour.id}-${groups[0]?.dates[0]?.id ?? ""}`;
  /** Priced and paid online (off by default): only wording that would no longer be true changes. */
  const instant = isInstantEventId(eventId);
  return (
    <div data-event-tour-page={tour.id} data-tour-published={published ? "1" : "0"} data-tour-updated={tour.updatedAt}>
      {!published ? (
        <p role="status" data-tour-draft-banner className="mb-4 rounded-xl border border-amber-400/50 bg-amber-100 px-4 py-3 text-sm font-semibold text-amber-950">
          Draft preview. This page is not public, is hidden from search engines and is not in the sitemap.
        </p>
      ) : null}

      {race ? (
        <section data-tour-hero data-tour-race className="overflow-hidden rounded-3xl" style={{ background: `linear-gradient(135deg, ${NAVY} 0%, #0C2A52 100%)`, ...heroText() }}>
          {/* Image on top: the whole scene on mobile, a wide crop that keeps horses, grandstand and car on desktop. */}
          <div className="relative aspect-[16/9] w-full sm:aspect-[2/1] lg:aspect-[21/7]">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={hero.src} alt={hero.alt} width={1600} height={900} fetchPriority="high" className="absolute inset-0 h-full w-full object-cover object-[50%_50%] lg:object-[50%_80%]" />
            <div aria-hidden="true" className="absolute inset-x-0 bottom-0 h-1/4" style={{ background: `linear-gradient(180deg, rgba(7,28,56,0) 0%, ${NAVY} 100%)` }} />
          </div>
          <div className="px-6 pb-8 pt-2 sm:px-10 sm:pb-10">
            <div className="grid gap-x-10 gap-y-4 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] lg:items-start">
              <div className="lg:col-start-1 lg:row-start-1">
                <p className="text-xs font-bold uppercase tracking-[0.25em]" style={{ color: EMERALD, WebkitTextFillColor: EMERALD }}>Private race day transport</p>
                <h1 className="mt-2 text-3xl font-extrabold leading-tight sm:text-4xl lg:text-5xl" style={{ ...heroText(), textWrap: "balance" }}>
                  {tour.seo.h1}
                </h1>
              </div>
              <div className="lg:col-start-2 lg:row-start-1">
                <ul className="space-y-2" aria-label={`${tour.tourName} dates`} data-tour-hero-dates>
                  {groups.map(({ venue, dates }) => (
                    <li key={venue.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-full border px-4 py-2 text-sm" style={{ borderColor: "rgba(47,191,74,.55)", background: "rgba(7,28,56,.6)" }}>
                      <span className="rounded-full px-3 py-0.5 text-xs font-extrabold uppercase" style={{ background: EMERALD, color: NAVY, WebkitTextFillColor: NAVY }}>{venue.city}</span>
                      <span className="font-semibold" style={heroText()}>
                        <time dateTime={dates[0].date}>{formatDateRange(dates.map((d) => d.date))}</time>
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="mt-4 text-xl font-extrabold leading-snug" style={heroText()} data-tour-strapline>
                  Enjoy the races. Your journey home is already arranged.
                </p>
                <p className="mt-1 text-xs" style={heroText(0.7)}>Applies to confirmed return bookings.</p>
              </div>
              <p className="max-w-3xl text-base leading-relaxed lg:col-start-1 lg:row-start-2" style={heroText(0.85)}>{tour.seo.intro}</p>
              <div className="lg:col-start-2 lg:row-start-2">
                <a href="#request" data-tour-cta className="inline-flex min-h-14 w-full items-center justify-center whitespace-nowrap rounded-full px-6 text-center text-base font-extrabold shadow-lg sm:w-auto sm:px-8 sm:text-lg" style={{ background: EMERALD, color: NAVY, WebkitTextFillColor: NAVY }}>
                  {instant ? "Get My Race Day Price" : "Request My Race Day Quote"}
                </a>
                <p className="mt-2 text-xs" style={heroText(0.7)}>{instant ? "Fixed price. Book and pay online." : "Price agreed in advance. No payment to request."}</p>
              </div>
            </div>
          </div>
        <ul className="grid gap-4 px-6 py-6 sm:grid-cols-2 lg:grid-cols-4" style={{ background: "#051428", borderTop: `4px solid ${EMERALD}` }} data-tour-benefits>
          <Benefit title="Pre-booked outward and return" note="There, back or both, your choice" />
          <Benefit title="Return collection arranged" note="Set for after the last race" />
          <Benefit title="Price agreed in advance" note={instant ? "Fixed before you book" : "Personal quote before you travel"} />
          <Benefit title="7-seater group transport" note={instant ? <RaceSevenSeaterNote eventId={eventId} /> : "Subject to availability"} />
        </ul>
        </section>
      ) : (
      <section data-tour-hero className="overflow-hidden rounded-3xl" style={{ background: `linear-gradient(135deg, ${NAVY} 0%, #0C2A52 100%)`, ...heroText() }}>
        <div className="grid lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
          <div className="relative min-h-[17rem] sm:min-h-[22rem] lg:min-h-full">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={hero.src} alt={hero.alt} width={760} height={762} fetchPriority="high" className="absolute inset-0 h-full w-full object-cover object-[50%_30%]" />
            <div aria-hidden="true" className="absolute inset-0 hidden lg:block" style={{ background: `linear-gradient(90deg, rgba(7,28,56,0) 55%, ${NAVY} 100%)` }} />
            <div aria-hidden="true" className="absolute inset-0 lg:hidden" style={{ background: `linear-gradient(180deg, rgba(7,28,56,0) 55%, ${NAVY} 100%)` }} />
          </div>
          <div className="px-6 pb-8 pt-2 sm:px-10 sm:pb-10 lg:py-10">
            <Logo wide theme="dark" size="original" className="h-11 w-auto sm:h-12" />
            <p className="mt-6 text-xs font-bold uppercase tracking-[0.25em]" style={{ color: EMERALD, WebkitTextFillColor: EMERALD }}>
              Private concert transport
            </p>
            <h1 className="mt-2 text-3xl font-extrabold leading-tight sm:text-5xl" style={{ ...heroText(), textWrap: "balance" }}>
              {tour.seo.h1}
            </h1>
            <p className="mt-4 text-base leading-relaxed" style={heroText(0.82)}>{tour.seo.intro}</p>
            <ul className="mt-6 space-y-2" aria-label={`${tour.tourName} dates`} data-tour-hero-dates>
              {groups.map(({ venue, dates }) => (
                <li key={venue.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-full border px-4 py-2 text-sm" style={{ borderColor: "rgba(47,191,74,.55)", background: "rgba(7,28,56,.6)" }}>
                  <span className="rounded-full px-3 py-0.5 text-xs font-extrabold uppercase" style={{ background: EMERALD, color: NAVY, WebkitTextFillColor: NAVY }}>{venue.city}</span>
                  <span className="font-semibold" style={heroText()}>
                    <time dateTime={dates[0].date}>{formatDateRange(dates.map((d) => d.date))}</time>
                  </span>
                </li>
              ))}
            </ul>
            <a href="#request" data-tour-cta className="mt-7 inline-flex min-h-12 items-center rounded-full px-7 text-base font-extrabold" style={{ background: EMERALD, color: NAVY, WebkitTextFillColor: NAVY }}>
              Request a Personalised Quote
            </a>
          </div>
        </div>
        <ul className="grid gap-4 px-6 py-6 sm:grid-cols-2 sm:px-10 lg:grid-cols-4" style={{ background: "#051428", borderTop: `4px solid ${EMERALD}` }} data-tour-benefits>
          <Benefit title="Direct to the concert" />
          <Benefit title="Group transport" note="Subject to availability" />
          <Benefit title="Flexible pick-up and return" note="Including after midnight" />
          <Benefit title="Address, hotel or airport" />
        </ul>
      </section>
      )}
      {!race ? (
        <p className="mt-3 text-xs text-slate-600" data-tour-disclaimer>
          Independent private transport. We are not affiliated with, endorsed by or connected to {tour.artist}, the promoter, the venues or any ticket seller, and we do not sell tickets. The artwork is an illustration, not a photograph of the artist. All journeys are subject to availability and our approval of the price.
        </p>
      ) : (
        <p className="mt-3 text-xs text-slate-600" data-tour-disclaimer>
          Independent private transport. We are not affiliated with, endorsed by or connected to the racecourse, the organisers or any ticket seller, and we do not sell tickets. The artwork is an illustration. {instant ? "All journeys are subject to availability." : "All journeys are subject to availability and our approval of the price."}
        </p>
      )}

      <section className="mt-14" aria-labelledby="tour-dates" data-tour-dates>
        <h2 id="tour-dates" className="text-2xl font-bold text-white">{race ? "Race day details" : `All ${total} ${tour.tourName} dates and venues`}</h2>
        <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {groups.map(({ venue, dates }) => (
            <article key={venue.key} className="rounded-2xl border border-white/10 bg-white/[0.03] p-5">
              <h3 className="text-lg font-bold text-white">{venue.city}</h3>
              <p className="text-sm text-emerald">{venue.venueName}</p>
              <ul className="mt-3 space-y-1 text-sm text-white/80">
                {dates.map((d) => (
                  <li key={d.id}>
                    <time dateTime={d.date}>
                      {new Date(`${d.date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })}
                    </time>
                  </li>
                ))}
              </ul>
            </article>
          ))}
        </div>
      </section>

      <section id="request" className="mt-14 max-w-3xl scroll-mt-24" aria-label={instant ? "Get your price and book" : "Request a personalised quote"}>
        <EventTourRequestClient tour={tour} />
      </section>

      <section className="mt-14" aria-labelledby="tour-cities">
        <h2 id="tour-cities" className="text-2xl font-bold text-white">{race ? "Getting to the races" : "Getting to each concert"}</h2>
        <div className="mt-5 grid gap-4 md:grid-cols-2">
          {groups.map(({ venue }) => (
            <article key={venue.key} className="rounded-2xl border border-white/10 bg-white/[0.03] p-5">
              <h3 className="text-lg font-bold text-white">{venue.city}: {venue.venueName}</h3>
              <p className="mt-2 text-sm leading-relaxed text-white/70">{venue.about}</p>
              <p className="mt-2 text-sm leading-relaxed text-white/70">{venue.getThere}</p>
            </article>
          ))}
        </div>
      </section>

      <section className="mt-14 max-w-3xl" aria-labelledby="tour-faq">
        <h2 id="tour-faq" className="text-2xl font-bold text-white">Frequently asked questions</h2>
        <div className="mt-4 space-y-3">
          {tour.faqs.map((f) => (
            <details key={f.question} className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
              <summary className="cursor-pointer font-semibold text-white">{f.question}</summary>
              <p className="mt-2 text-sm leading-relaxed text-white/70">{f.answer}</p>
            </details>
          ))}
        </div>
      </section>
    </div>
  );
}
