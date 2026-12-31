"use client";

import { useEffect, useRef, useState } from "react";
import { preload } from "react-dom";
import { fetchStartingFares, startingFaresUrl } from "@/lib/starting-fares-api";
import { JOURNEY_BENEFIT_ICONS } from "./JourneyBenefits";
import { JOURNEY_BENEFIT_TEXT, type JourneyBenefitId } from "@/lib/journey-benefits";
import type { StartingFarePlace, StartingFares } from "../../shared/starting-fares";
import styles from "./HeroStartingPrices.module.css";

/**
 * Starting prices and benefits over the framed photograph (owner, 30 and 31 Dec 2026).
 *
 * Home page: the photograph shows three airports side by side, and each third of it is a card with that airport's
 * price. Airport and Belfast ⇄ Dublin pages: one card for the page's own journey, over the same photograph. One round:
 * photograph, price one way, a benefit, price the other way, another benefit. A benefit is a panel the size of the
 * whole frame that slides in from the right and out to the left; what lies under it changes while it covers it.
 *
 * The photograph is not touched: this lies over it, takes no room of its own, and draws nothing until the Worker has
 * sent prices. Every price comes from the Worker (/pricing/starting-fares); none is written here, and a missing one
 * is left out. The benefits are the site's approved wording (src/lib/journey-benefits.ts).
 */
type Card = { from: string; name: string; short: string; spoken: string; spokenFrom: string };
const CARDS: Record<StartingFarePlace, Card> = {
  BFS: { from: "City centre", name: "Belfast International", short: "Belfast Int’l", spoken: "Belfast International Airport", spokenFrom: "Belfast city centre" },
  DUB: { from: "Belfast", name: "Dublin Airport", short: "Dublin Airport", spoken: "Dublin Airport", spokenFrom: "Belfast" },
  BHD: { from: "City centre", name: "Belfast City Airport", short: "City Airport", spoken: "Belfast City Airport", spokenFrom: "Belfast city centre" },
  LDY: { from: "Belfast", name: "City of Derry Airport", short: "Derry Airport", spoken: "City of Derry Airport", spokenFrom: "Belfast" },
  DUBLIN_CITY: { from: "Belfast", name: "Dublin city", short: "Dublin city", spoken: "Dublin city centre", spokenFrom: "Belfast" },
};
/**
 * The home page's cards, left to right as in its picture (THREE_AIRPORTS_HERO in src/lib/homepage-desktop-hero.ts).
 * If the home page changes picture, change this order with it.
 */
export const HOME_CARDS = ["BFS", "DUB", "BHD"] as const satisfies readonly StartingFarePlace[];

/**
 * One benefit after each price, the next in its list every round. Those for collections from an airport (flight
 * monitoring, free waiting) only follow the price from it. No two in the same place, so a round never repeats one.
 */
const BENEFITS: Record<"to" | "from" | "cityTo" | "cityFrom", readonly JourneyBenefitId[]> = {
  to: ["fixed", "early", "driver", "tracking", "cancel", "door"],
  from: ["flight", "waiting", "fixed", "driver", "tracking", "cancel"],
  cityTo: ["fixed", "early", "driver", "door", "tracking", "cancel"],
  cityFrom: ["door", "driver", "fixed", "cancel", "early", "tracking"],
};
const EARLY_FOR_CITY = "Book ahead for an early start.";

/** Each view is still for four seconds, after a 600ms change (the stylesheet's --change). */
const HOLD_MS = 4000;
const CHANGE_MS = 600;
/** The first price starts to show this long after the visitor lands (owner, 30 Dec 2026: "quicker"), or as soon as prices arrive. */
const FIRST_MS = 1000;
/** Then the next card, and the next (the stylesheet delays each by this). Longer than one change, so no two change together. */
const APART_MS = 700;
const ANSWER_WITHIN_MS = 12_000;
const OLD_AFTER_MS = 10 * 60 * 1000;

type Way = "to" | "from";
/** One still or one movement: what the cards show, the benefit over them, and how long until the next. */
type Beat = { under: "photo" | Way; benefit: number | null; ms: number };

function beatsOf(ways: readonly Way[], cards: number): Beat[] {
  const lastCard = (cards - 1) * APART_MS;
  return [
    { under: "photo", benefit: null, ms: HOLD_MS },
    ...ways.flatMap((way, n): Beat[] => [
      { under: way, benefit: null, ms: CHANGE_MS + HOLD_MS + (n ? 0 : lastCard) },
      { under: way, benefit: n, ms: CHANGE_MS },
      // Covered from edge to edge: the cards go on to what shows next.
      { under: ways[n + 1] ?? "photo", benefit: n, ms: HOLD_MS },
    ]),
  ];
}

function PriceCard({ place, toGbp, fromGbp, index, view }: { place: StartingFarePlace; toGbp: number | null; fromGbp: number | null; index: number; view: "photo" | Way }) {
  const card = CARDS[place];
  const prices = [
    ...(toGbp == null ? [] : [{ way: "to" as const, gbp: toGbp }]),
    ...(fromGbp == null ? [] : [{ way: "from" as const, gbp: fromGbp }]),
  ];
  const airport = (
    <span className={styles.place}>
      <span className={styles.full}>{card.name}</span>
      <span className={styles.short}>{card.short}</span>
    </span>
  );
  const town = <span className={styles.place}>{card.from}</span>;
  // No price this way: the card keeps its photograph.
  const shown = prices.some((p) => p.way === view) ? view : "photo";
  return (
    <div className={styles.card} data-price-card={place} data-view={shown} style={{ ["--wait" as string]: `${index * APART_MS}ms` }}>
      {prices.map(({ way, gbp }) => (
        <div key={way} className={styles.price} data-shown={shown === way ? "" : undefined}>
          <span className={styles.route}>
            {way === "from" ? airport : town} <span className={styles.arrow}>→</span> {way === "from" ? town : airport}
          </span>
          <span className={styles.from}>From</span>
          <span className={styles.amount}>£{gbp}</span>
          <span className={styles.note}><span className={styles.saloon}>Saloon, </span>whole car, one way</span>
        </div>
      ))}
    </div>
  );
}

/** The cards and the benefits, on one clock. Starts on the photograph. */
function Slides({ places, fares, homeFirst, running }: { places: readonly StartingFarePlace[]; fares: StartingFares; homeFirst: boolean; running: boolean }) {
  const inOrder: Way[] = homeFirst ? ["from", "to"] : ["to", "from"];
  const ways = inOrder.filter((way) => places.some((p) => (way === "to" ? fares[p].toAirportGbp : fares[p].fromAirportGbp) != null));
  const beats = beatsOf(ways, places.length);
  // Beats only go up; the round and the place in it are read from the count.
  const [beat, setBeat] = useState(0);
  const at = beat % beats.length;
  const round = Math.floor(beat / beats.length);
  const { under, benefit: over, ms } = beats[at];

  useEffect(() => {
    if (!running) return;
    const timer = window.setTimeout(() => setBeat((now) => now + 1), beat === 0 ? Math.max(100, FIRST_MS - performance.now()) : ms);
    return () => window.clearTimeout(timer);
  }, [running, beat, ms]);

  const city = places.length === 1 && places[0] === "DUBLIN_CITY";
  return (
    <>
      <div className={styles.cards}>
        {places.map((place, index) => (
          <PriceCard key={place} place={place} index={index} toGbp={fares[place].toAirportGbp} fromGbp={fares[place].fromAirportGbp} view={under} />
        ))}
      </div>
      {ways.map((way, n) => {
        const wayOut = (n * 3 + 4) % beats.length;
        // The last one leaves as the next round starts, so there it is still the round before's.
        const leaving = at === wayOut && beat >= wayOut + (wayOut === 0 ? beats.length : 0);
        const turn = leaving && wayOut === 0 ? round - 1 : round;
        const list = BENEFITS[city ? (way === "to" ? "cityTo" : "cityFrom") : way];
        const id = list[turn % list.length]!;
        const Icon = JOURNEY_BENEFIT_ICONS[id];
        const { title, text } = JOURNEY_BENEFIT_TEXT[id];
        return (
          <div key={way} className={styles.benefit} data-benefit={id} data-slide={over === n ? "in" : leaving ? "out" : "wait"}>
            <span className={styles.icon}><Icon aria-hidden="true" strokeWidth={2.2} /></span>
            <span className={styles.words}>
              <span className={styles.title}>{title}</span>
              <span className={styles.text}>{id === "early" && city ? EARLY_FOR_CITY : text}</span>
            </span>
          </div>
        );
      })}
    </>
  );
}

type Props = {
  places?: readonly StartingFarePlace[];
  /** Pages about the journey to Belfast show the price home first. */
  homeFirst?: boolean;
};

export default function HeroStartingPrices({ places = HOME_CARDS, homeFirst = false }: Props) {
  // Asked for in the page's own HTML, so the prices are on their way before the page's scripts have loaded.
  preload(startingFaresUrl(), { as: "fetch", crossOrigin: "anonymous" });
  const [fares, setFares] = useState<StartingFares | null>(null);
  const [playing, setPlaying] = useState(true);
  const [inView, setInView] = useState(true);
  const strip = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Asked to keep movement down: stays on the photograph until Play is pressed.
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) setPlaying(false);
    let stop = new AbortController();
    let askedAt = 0;
    let due = 0;
    const ask = () => {
      const again = askedAt > 0;
      askedAt = Date.now();
      stop.abort();
      const mine = (stop = new AbortController());
      const limit = window.setTimeout(() => mine.abort(), ANSWER_WITHIN_MS);
      window.clearTimeout(due);
      // A page left open on screen asks again when its prices are old.
      due = window.setTimeout(freshen, OLD_AFTER_MS);
      void fetchStartingFares(mine.signal, again).then((found) => {
        window.clearTimeout(limit);
        // No answer means no prices, also when there were some before. A newer request answers for itself.
        if (stop === mine) setFares(found);
      });
    };
    const freshen = () => {
      if (!document.hidden && Date.now() - askedAt >= OLD_AFTER_MS) ask();
    };
    // A page come back to: old prices go at once, and the photograph stands alone until there are new ones.
    const back = () => {
      if (document.hidden || Date.now() - askedAt < OLD_AFTER_MS) return;
      setFares(null);
      ask();
    };
    ask();
    document.addEventListener("visibilitychange", back);
    window.addEventListener("pageshow", back);
    return () => {
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("pageshow", back);
      window.clearTimeout(due);
      const mine = stop;
      stop = new AbortController();
      mine.abort();
    };
  }, []);

  const priced = fares ? places.filter((p) => fares[p].toAirportGbp != null || fares[p].fromAirportGbp != null) : [];
  const shown = priced.length > 0;

  // Nothing moves while the photograph is off the screen or the tab is in the background.
  useEffect(() => {
    if (!shown || !strip.current) return;
    let near = true;
    const settle = () => setInView(near && !document.hidden);
    const watcher = new IntersectionObserver(([entry]) => {
      near = entry.isIntersecting;
      settle();
    });
    watcher.observe(strip.current);
    document.addEventListener("visibilitychange", settle);
    return () => {
      watcher.disconnect();
      document.removeEventListener("visibilitychange", settle);
    };
  }, [shown]);

  if (!fares || !shown) return null;
  return (
    <div ref={strip} className={styles.strip} role="group" aria-label="Starting prices" data-starting-prices="" data-nosnippet="" data-cards={places.length}>
      <ul className="sr-only">
        {priced.flatMap((p) => {
          const c = CARDS[p];
          const { toAirportGbp, fromAirportGbp } = fares[p];
          return [
            toAirportGbp == null ? null : <li key={`${p}-to`}>{`${c.spokenFrom} to ${c.spoken}, from £${toAirportGbp} one way for the whole Saloon car`}</li>,
            fromAirportGbp == null ? null : <li key={`${p}-from`}>{`${c.spoken} to ${c.spokenFrom}, from £${fromAirportGbp} one way for the whole Saloon car`}</li>,
          ];
        })}
      </ul>
      <div className={styles.stage} aria-hidden="true">
        <Slides places={places} fares={fares} homeFirst={homeFirst} running={playing && inView} />
      </div>
      <button type="button" className={styles.toggle} onClick={() => setPlaying((now) => !now)} aria-label={playing ? "Pause the changing prices" : "Play the changing prices"}>
        <svg viewBox="0 0 12 12" width="9" height="9" fill="currentColor" aria-hidden="true">
          {playing ? <path d="M2.5 1.5h2.4v9H2.5zM7.1 1.5h2.4v9H7.1z" /> : <path d="M3 1.2 10.4 6 3 10.8z" />}
        </svg>
      </button>
    </div>
  );
}
