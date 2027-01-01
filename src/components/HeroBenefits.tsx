"use client";

import { ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { googleReviewsAriaLabel, useGoogleReviewSummary } from "@/lib/google-review-summary";
import { STORY_TEXT, firstStep, heroBenefitText, heroSlides, nextStep, type HeroBenefitsFor, type HeroSlideId, type StoryId } from "@/lib/hero-benefits";
import { withBasePath } from "@/lib/paths";
import HeroJourneyStory from "./HeroJourneyStory";
import { JOURNEY_BENEFIT_ICONS } from "./JourneyBenefits";
import styles from "./HeroStartingPrices.module.css";

/**
 * Moving benefits above the quote tool, and no prices (owner, 31 Dec 2026: "I need the prices removed from all the
 * animations", and "all my pages that have a quote tool, except concert and events to have the animations bar above
 * the quote tool"). HeroSlideshow puts one on every page it draws, except events and a saved quote. In place of
 * HeroStartingPrices, which is kept, unused, for a dashboard switch to bring prices back.
 *
 * First the illustrated journey from booking to arrival (HeroJourneyStory; owner, 1 Jan 2027), then the benefits. On a
 * page with a photograph above its quote tool, the photograph shows in between, and after every three benefits, and
 * everything lies exactly over its frame. On a page without one: a navy bar of the same shape, one slide after another.
 * Each is a panel the size of the whole frame that settles gently down from the top as it fades in over the one before.
 *
 * The words are in src/lib/hero-benefits.ts. The Google slide shows the live rating and count that the reviews badge
 * on the same page already asks for (one request between them); with no valid rating the slide is left out.
 */
/** The photograph underneath: the home page's 32:9 three airports, the page's own (taller), or none. */
export type HeroBenefitsPhoto = "airports" | "own" | "none";

/** Each view is still for four seconds, after a 600ms change (the stylesheet's --change). */
const HOLD_MS = 4000;
const CHANGE_MS = 600;
/** Over a photograph, the first benefit comes in this long after the visitor lands. */
const FIRST_MS = 1000;

const isStory = (id: HeroSlideId): id is StoryId => id in STORY_TEXT;

/** Five stars, filled to the actual rating: 4.6 fills four and six tenths. */
function Stars({ rating }: { rating: number }) {
  const row = [0, 1, 2, 3, 4].map((n) => (
    <path key={n} transform={`translate(${n * 24} 0)`} d="M12 2.2l2.95 6.2 6.8.9-4.97 4.7 1.24 6.75L12 17.45l-6.02 3.3L7.22 14 2.25 9.3l6.8-.9z" />
  ));
  return (
    <svg className={styles.stars} viewBox="0 0 120 24" aria-hidden="true" data-stars={rating}>
      <g fill="#ffffff" opacity="0.28">{row}</g>
      <g fill="#fbbf24" style={{ clipPath: `inset(0 ${(5 - rating) * 20}% 0 0)`, transformBox: "view-box" }}>{row}</g>
    </svg>
  );
}

export default function HeroBenefits({ journey, photo }: { journey: HeroBenefitsFor; photo: HeroBenefitsPhoto }) {
  const overPhoto = photo !== "none";
  // Drawn only in the browser: none of these words are in the page's own HTML, so search engines read it as before.
  const [ready, setReady] = useState(false);
  const [step, setStep] = useState(() => firstStep(overPhoto));
  const summary = useGoogleReviewSummary();
  const hasRating = Boolean(summary.rating);
  const [playing, setPlaying] = useState(true);
  const [inView, setInView] = useState(true);
  const strip = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Asked to keep movement down: nothing moves until Play is pressed.
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) setPlaying(false);
    setReady(true);
  }, []);

  // Nothing moves while the frame is off the screen or the tab is in the background.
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
    const timer = window.setTimeout(() => setStep((at) => nextStep(at, heroSlides(journey), overPhoto, hasRating)), step.last < 0 ? Math.max(100, FIRST_MS - performance.now()) : CHANGE_MS + HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [ready, playing, inView, step, journey, overPhoto, hasRating]);

  // A bar with no photograph keeps its place from the start, empty, so the quote tool never moves down.
  if (!ready) return overPhoto ? null : <div className={styles.strip} data-hero-benefits={journey} data-photo={photo} />;
  const list = heroSlides(journey);
  return (
    <div ref={strip} className={styles.strip} role="group" aria-label="Why book with us" data-hero-benefits={journey} data-photo={photo} data-paused={playing && inView ? undefined : ""} data-nosnippet="">
      <ul className="sr-only">
        {list.map((id) => {
          if (id === "reviews") return hasRating ? <li key={id}>{`${googleReviewsAriaLabel(summary)}.`}</li> : null;
          const { title, text } = isStory(id) ? STORY_TEXT[id] : heroBenefitText(id, journey);
          return <li key={id}>{`${title}. ${text}`}</li>;
        })}
      </ul>
      <div className={styles.stage} aria-hidden="true" data-to-photo={step.now === null ? "" : undefined}>
        {list.map((id, n) => {
          const slide = step.now === n ? "in" : step.before === n ? "out" : "wait";
          if (isStory(id)) {
            return (
              <div key={id} className={`${styles.benefit} ${styles.journey}`} data-benefit={id} data-slide={slide}>
                <HeroJourneyStory id={id} journey={journey} />
              </div>
            );
          }
          if (id === "reviews") {
            return hasRating ? (
              <div key={id} className={styles.benefit} data-benefit={id} data-slide={slide}>
                <span className={`${styles.icon} ${styles.google}`}><img src={withBasePath("/images/google-g.svg")} alt="" width={36} height={36} /></span>
                <span className={styles.words}>
                  <Stars rating={Number(summary.rating)} />
                  <span className={styles.title}>{summary.rating} Google rating</span>
                  <span className={styles.text}>{summary.count ? `${summary.count} Google reviews` : "From our Google reviews"}</span>
                </span>
              </div>
            ) : null;
          }
          const Icon = id === "prebooked" ? ShieldCheck : JOURNEY_BENEFIT_ICONS[id];
          const { title, text } = heroBenefitText(id, journey);
          return (
            <div key={id} className={styles.benefit} data-benefit={id} data-slide={slide}>
              <span className={styles.icon}><Icon aria-hidden="true" strokeWidth={2.2} /></span>
              <span className={styles.words}>
                <span className={styles.title}>{title}</span>
                <span className={styles.text}>{text}</span>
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
