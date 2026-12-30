"use client";

import { useEffect, useRef, useState } from "react";
import { preload } from "react-dom";
import { fetchStartingFares, startingFaresUrl } from "@/lib/starting-fares-api";
import { JOURNEY_BENEFIT_TEXT, type JourneyBenefitId } from "@/lib/journey-benefits";
import type { StartingFarePlace, StartingFares } from "../../shared/starting-fares";
import styles from "./HeroStartingPrices.module.css";

/**
 * Starting prices and benefits over the framed photograph (owner, 30 Dec 2026).
 *
 * Home page: the photograph shows three airports side by side, and each third of it is a card. Airport and
 * Belfast ⇄ Dublin pages: one card for the page's own journey, over the page's own photograph, or in a frame of the
 * same size where the page has none. A card goes photograph, price out, price home, benefit, and round again.
 *
 * A photograph is not touched: this lies over it, takes no room of its own, and draws nothing until the Worker has
 * sent prices. Every price comes from the Worker (/pricing/starting-fares); none is written here, and a missing one
 * is left out of its card's round. The benefits are the site's approved wording (src/lib/journey-benefits.ts).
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

/** Shown one a round, each card starting from the next in the list. Airport benefits only on airport journeys. */
const AIRPORT_BENEFITS: readonly JourneyBenefitId[] = ["fixed", "early", "tracking", "flight", "waiting", "cancel"];
const CITY_BENEFITS: readonly JourneyBenefitId[] = ["fixed", "early", "tracking", "door", "cancel"];
const EARLY_FOR_CITY = "Book ahead for an early start.";

/** Each view is still for four seconds, after a 600ms change (the stylesheet's --change). */
const HOLD_MS = 4000;
const CHANGE_MS = 600;
const STEP_MS = HOLD_MS + CHANGE_MS;
/** The first price starts to show this long after the visitor lands (owner, 30 Dec 2026: "quicker"), or as soon as prices arrive. */
const FIRST_MS = 1000;
/** Then the next card, and the next. Longer than one change, so no two cards change together. */
const APART_MS = 700;
const ANSWER_WITHIN_MS = 12_000;
const OLD_AFTER_MS = 10 * 60 * 1000;

type CardProps = { place: StartingFarePlace; toGbp: number | null; fromGbp: number | null; index: number; running: boolean; alone: boolean; photo: boolean; homeFirst: boolean };

function PriceCard({ place, toGbp, fromGbp, index, running, alone, photo, homeFirst }: CardProps) {
  const card = CARDS[place];
  const prices = [
    ...(toGbp == null ? [] : [{ key: "to", gbp: toGbp, home: false }]),
    ...(fromGbp == null ? [] : [{ key: "from", gbp: fromGbp, home: true }]),
  ];
  if (homeFirst) prices.reverse();
  // A card on its own has the whole frame, so it shows two benefits a round.
  const benefitViews = prices.length || !photo ? (alone ? 2 : 1) : 0;
  const count = prices.length + benefitViews;
  // 0 is the photograph. A plain frame has none, so it starts on its first price. Steps only go up; the view is read from them.
  const [step, setStep] = useState(photo ? 0 : 1);
  const round = count + (photo ? 1 : 0);
  const view = step === 0 ? 0 : photo ? step % round : ((step - 1) % round) + 1;

  useEffect(() => {
    if (!running || count < 1) return;
    const next = () => setStep((now) => now + 1);
    let every = 0;
    const first = window.setTimeout(() => {
      next();
      every = window.setInterval(next, STEP_MS);
    }, photo ? Math.max(100, FIRST_MS - performance.now()) + index * APART_MS : HOLD_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(every);
    };
  }, [running, count, index, photo]);

  const benefits = place === "DUBLIN_CITY" ? CITY_BENEFITS : AIRPORT_BENEFITS;
  /** Which benefit a view holds. It moves on two steps after it was shown, once it has faded, so words never change in sight. */
  const benefitAt = (slot: number) => {
    const position = prices.length + slot + 1;
    const turn = Math.max(0, Math.floor((step - position - 2) / round) + 1);
    const id = benefits[(index + slot + turn * benefitViews) % benefits.length]!;
    const { title, text } = JOURNEY_BENEFIT_TEXT[id];
    return { title, text: id === "early" && place === "DUBLIN_CITY" ? EARLY_FOR_CITY : text };
  };
  const airport = (
    <span className={styles.place}>
      <span className={styles.full}>{card.name}</span>
      <span className={styles.short}>{card.short}</span>
    </span>
  );
  const town = <span className={styles.place}>{card.from}</span>;
  return (
    <div className={styles.card} data-price-card={place} data-view={view === 0 ? "photo" : prices[view - 1]?.key ?? `benefit-${view - prices.length}`}>
      {prices.map((v, i) => (
        <div key={v.key} className={styles.price} data-shown={view === i + 1 ? "" : undefined} data-waiting={view < i + 1 ? "" : undefined}>
          <span className={styles.route}>
            {v.home ? airport : town} <span className={styles.arrow}>→</span> {v.home ? town : airport}
          </span>
          <span className={styles.from}>From</span>
          <span className={styles.amount}>£{v.gbp}</span>
          <span className={styles.note}><span className={styles.saloon}>Saloon, </span>whole car, one way</span>
        </div>
      ))}
      {Array.from({ length: benefitViews }, (_, slot) => {
        const at = prices.length + slot + 1;
        const benefit = benefitAt(slot);
        return (
          <div key={`benefit-${slot}`} className={`${styles.price} ${styles.benefit}`} data-shown={view === at ? "" : undefined} data-waiting={view < at ? "" : undefined}>
            <svg className={styles.tick} viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle cx="12" cy="12" r="10.5" fill="currentColor" />
              <path d="m7.4 12.4 3.1 3.1 6.1-6.6" stroke="#071c38" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className={styles.title}>{benefit.title}</span>
            {alone ? <span className={styles.note}>{benefit.text}</span> : null}
          </div>
        );
      })}
    </div>
  );
}

type Props = {
  places?: readonly StartingFarePlace[];
  /** The page has a framed photograph to lie over. Without one this is a navy frame of its own. */
  photo?: boolean;
  /** Pages about the journey to Belfast show the price home first. */
  homeFirst?: boolean;
};

export default function HeroStartingPrices({ places = HOME_CARDS, photo = true, homeFirst = false }: Props) {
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
  // With no photograph the frame is the page's own from the start, and has benefits to show without any price.
  const shown = photo ? priced.length > 0 : true;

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

  if (!shown) return null;
  const ready = Boolean(fares);
  return (
    <div ref={strip} className={styles.strip} role="group" aria-label="Starting prices" data-starting-prices="" data-nosnippet="" data-cards={places.length} data-frame={photo ? "photo" : "plain"}>
      {fares && priced.length ? (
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
      ) : null}
      <div className={styles.cards} aria-hidden="true">
        {ready ? places.map((place, index) => (
          <PriceCard key={place} place={place} index={index} alone={places.length === 1} photo={photo} homeFirst={homeFirst} toGbp={fares![place].toAirportGbp} fromGbp={fares![place].fromAirportGbp} running={playing && inView} />
        )) : null}
      </div>
      {ready ? (
        <button type="button" className={styles.toggle} onClick={() => setPlaying((now) => !now)} aria-label={playing ? "Pause the changing prices" : "Play the changing prices"}>
          <svg viewBox="0 0 12 12" width="9" height="9" fill="currentColor" aria-hidden="true">
            {playing ? <path d="M2.5 1.5h2.4v9H2.5zM7.1 1.5h2.4v9H7.1z" /> : <path d="M3 1.2 10.4 6 3 10.8z" />}
          </svg>
        </button>
      ) : null}
    </div>
  );
}
