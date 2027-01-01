"use client";

import { ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { JOURNEY_BENEFIT_TEXT, type JourneyBenefitId } from "@/lib/journey-benefits";
import { JOURNEY_BENEFIT_ICONS } from "./JourneyBenefits";
import styles from "./HeroStartingPrices.module.css";

/**
 * Benefits over the framed photograph, and no prices (owner, 31 Dec 2026: "I need the prices removed from all the
 * animations"). In place of HeroStartingPrices, which is kept, unused, for a dashboard switch to bring them back.
 *
 * Home page, airport pages and Belfast ⇄ Dublin pages: the photograph, then three benefits one after another, then the
 * photograph, then the next three. A benefit is a panel the size of the whole frame that slides in from the right as
 * the one before leaves to the left. Nothing is asked of the server, so nothing here can fail or run out of date.
 *
 * The words are the site's approved ones (src/lib/journey-benefits.ts). Flight monitoring and free airport waiting are
 * only for journeys that can start at an airport.
 */
type BenefitId = JourneyBenefitId | "guaranteed";
export type HeroBenefitsFor = "any-airport" | "to-airport" | "from-airport" | "to-city" | "from-city";

export const HERO_BENEFITS: Record<HeroBenefitsFor, readonly BenefitId[]> = {
  "any-airport": ["fixed", "guaranteed", "cancel", "flight", "waiting", "driver", "door", "early", "tracking"],
  "to-airport": ["fixed", "guaranteed", "cancel", "early", "door", "driver", "tracking"],
  "from-airport": ["flight", "guaranteed", "cancel", "waiting", "fixed", "driver", "tracking"],
  "to-city": ["fixed", "guaranteed", "cancel", "door", "driver", "early", "tracking"],
  "from-city": ["door", "guaranteed", "cancel", "fixed", "driver", "early", "tracking"],
};
/** Owner, 31 Dec 2026: these two come early on every page, always with their conditions. */
const GUARANTEED = { title: "Guaranteed collection", text: "Once your booking is confirmed." };
const CANCEL = { title: "Free cancellation", text: "With at least 24 hours’ notice before your original pickup. T&Cs apply." };
const EARLY_FOR_CITY = "Book ahead for an early start.";

/** Each view is still for four seconds, after a 600ms change (the stylesheet's --change). */
const HOLD_MS = 4000;
const CHANGE_MS = 600;
/** The first benefit comes in this long after the visitor lands. */
const FIRST_MS = 1000;
/** Benefits between one look at the photograph and the next. */
const IN_A_ROW = 3;

/** What shows at a step, counted from landing: a benefit's place in its list, or null for the photograph. */
export function benefitAt(step: number, benefits: number): number | null {
  const place = step % (IN_A_ROW + 1);
  return place === 0 ? null : (Math.floor(step / (IN_A_ROW + 1)) * IN_A_ROW + place - 1) % benefits;
}

export default function HeroBenefits({ journey }: { journey: HeroBenefitsFor }) {
  // Drawn only in the browser: none of these words are in the page's own HTML, so search engines read it as before.
  const [ready, setReady] = useState(false);
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [inView, setInView] = useState(true);
  const strip = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Asked to keep movement down: stays on the photograph until Play is pressed.
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) setPlaying(false);
    setReady(true);
  }, []);

  // Nothing moves while the photograph is off the screen or the tab is in the background.
  useEffect(() => {
    if (!ready || !strip.current) return;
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
  }, [ready]);

  useEffect(() => {
    if (!ready || !playing || !inView) return;
    const timer = window.setTimeout(() => setStep((now) => now + 1), step === 0 ? Math.max(100, FIRST_MS - performance.now()) : CHANGE_MS + HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [ready, playing, inView, step]);

  if (!ready) return null;
  const list = HERO_BENEFITS[journey];
  const over = benefitAt(step, list.length);
  const before = step === 0 ? null : benefitAt(step - 1, list.length);
  const wordsOf = (id: BenefitId) =>
    id === "guaranteed" ? GUARANTEED : id === "cancel" ? CANCEL : { ...JOURNEY_BENEFIT_TEXT[id], ...(id === "early" && journey.endsWith("-city") ? { text: EARLY_FOR_CITY } : {}) };
  return (
    <div ref={strip} className={styles.strip} role="group" aria-label="Why book with us" data-hero-benefits={journey} data-nosnippet="">
      <ul className="sr-only">
        {list.map((id) => <li key={id}>{`${wordsOf(id).title}. ${wordsOf(id).text}`}</li>)}
      </ul>
      <div className={styles.stage} aria-hidden="true">
        {list.map((id, n) => {
          const Icon = id === "guaranteed" ? ShieldCheck : JOURNEY_BENEFIT_ICONS[id];
          return (
            <div key={id} className={styles.benefit} data-benefit={id} data-slide={over === n ? "in" : before === n ? "out" : "wait"}>
              <span className={styles.icon}><Icon aria-hidden="true" strokeWidth={2.2} /></span>
              <span className={styles.words}>
                <span className={styles.title}>{wordsOf(id).title}</span>
                <span className={styles.text}>{wordsOf(id).text}</span>
              </span>
            </div>
          );
        })}
      </div>
      <button type="button" className={styles.toggle} onClick={() => setPlaying((now) => !now)} aria-label={playing ? "Pause the changing benefits" : "Play the changing benefits"}>
        <svg viewBox="0 0 12 12" width="9" height="9" fill="currentColor" aria-hidden="true">
          {playing ? <path d="M2.5 1.5h2.4v9H2.5zM7.1 1.5h2.4v9H7.1z" /> : <path d="M3 1.2 10.4 6 3 10.8z" />}
        </svg>
      </button>
    </div>
  );
}
