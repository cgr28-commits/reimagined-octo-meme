"use client";

import { useEffect, useRef, useState } from "react";
import { preload } from "react-dom";
import { fetchStartingFares, startingFaresUrl } from "@/lib/starting-fares-api";
import type { StartingFareAirport, StartingFares } from "../../shared/starting-fares";
import styles from "./HeroStartingPrices.module.css";

/**
 * Starting prices over the home page photograph (owner, 30 Dec 2026).
 *
 * The photograph shows three airports side by side. Each third is a card: the photograph, the price to that
 * airport, the price home, and round again. The photograph itself is not touched: this lies over it, takes no
 * room of its own, and draws nothing until the Worker has sent prices. Every price comes from the Worker
 * (/pricing/starting-fares); none is written here, and a missing one is left out of its card's round.
 *
 * Left to right as in the picture (THREE_AIRPORTS_HERO in src/lib/homepage-desktop-hero.ts). If the home page
 * changes picture, change this order with it.
 */
const CARDS: ReadonlyArray<{ code: StartingFareAirport; from: string; name: string; short: string; spoken: string }> = [
  { code: "BFS", from: "City centre", name: "Belfast International", short: "Belfast Int’l", spoken: "Belfast International Airport" },
  { code: "DUB", from: "Belfast", name: "Dublin Airport", short: "Dublin Airport", spoken: "Dublin Airport" },
  { code: "BHD", from: "City centre", name: "Belfast City Airport", short: "City Airport", spoken: "Belfast City Airport" },
];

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

function PriceCard({ card, toGbp, fromGbp, index, running }: { card: (typeof CARDS)[number]; toGbp: number | null; fromGbp: number | null; index: number; running: boolean }) {
  // 0 is the photograph. A price that could not be worked out has no view.
  const views = [
    ...(toGbp == null ? [] : [{ key: "to", gbp: toGbp, home: false }]),
    ...(fromGbp == null ? [] : [{ key: "from", gbp: fromGbp, home: true }]),
  ];
  const count = views.length + 1;
  const [view, setView] = useState(0);

  useEffect(() => {
    if (!running || count < 2) return;
    const next = () => setView((now) => (now + 1) % count);
    let every = 0;
    const first = window.setTimeout(() => {
      next();
      every = window.setInterval(next, STEP_MS);
    }, Math.max(100, FIRST_MS - performance.now()) + index * APART_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(every);
    };
  }, [running, count, index]);

  const airport = (
    <span className={styles.place}>
      <span className={styles.full}>{card.name}</span>
      <span className={styles.short}>{card.short}</span>
    </span>
  );
  const town = <span className={styles.place}>{card.from}</span>;
  return (
    <div className={styles.card} data-price-card={card.code} data-view={view === 0 ? "photo" : views[view - 1]?.key}>
      {views.map((v, i) => (
        <div key={v.key} className={styles.price} data-shown={view === i + 1 ? "" : undefined}>
          <span className={styles.route}>
            {v.home ? airport : town} <span className={styles.arrow}>→</span> {v.home ? town : airport}
          </span>
          <span className={styles.from}>From</span>
          <span className={styles.amount}>£{v.gbp}</span>
          <span className={styles.note}><span className={styles.saloon}>Saloon, </span>whole car, one way</span>
        </div>
      ))}
    </div>
  );
}

export default function HeroStartingPrices() {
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

  const priced = fares ? CARDS.filter((c) => fares[c.code].toAirportGbp != null || fares[c.code].fromAirportGbp != null) : [];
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
    <div ref={strip} className={styles.strip} role="group" aria-label="Starting prices" data-starting-prices="" data-nosnippet="">
      <ul className="sr-only">
        {priced.flatMap((c) => {
          const place = c.code === "DUB" ? "Belfast" : "Belfast city centre";
          const { toAirportGbp, fromAirportGbp } = fares[c.code];
          return [
            toAirportGbp == null ? null : <li key={`${c.code}-to`}>{`${place} to ${c.spoken}, from £${toAirportGbp} one way for the whole Saloon car`}</li>,
            fromAirportGbp == null ? null : <li key={`${c.code}-from`}>{`${c.spoken} to ${place}, from £${fromAirportGbp} one way for the whole Saloon car`}</li>,
          ];
        })}
      </ul>
      <div className={styles.cards} aria-hidden="true">
        {CARDS.map((card, index) => (
          <PriceCard key={card.code} card={card} index={index} toGbp={fares[card.code].toAirportGbp} fromGbp={fares[card.code].fromAirportGbp} running={playing && inView} />
        ))}
      </div>
      <button type="button" className={styles.toggle} onClick={() => setPlaying((now) => !now)} aria-label={playing ? "Pause the changing prices" : "Play the changing prices"}>
        <svg viewBox="0 0 12 12" width="9" height="9" fill="currentColor" aria-hidden="true">
          {playing ? <path d="M2.5 1.5h2.4v9H2.5zM7.1 1.5h2.4v9H7.1z" /> : <path d="M3 1.2 10.4 6 3 10.8z" />}
        </svg>
      </button>
    </div>
  );
}
