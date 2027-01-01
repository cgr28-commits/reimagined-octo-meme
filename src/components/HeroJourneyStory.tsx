import { Building2, CarFront, Check, House, Plane, TrainFront, UserRound } from "lucide-react";
import { STORY, STORY_TEXT, storyEnds, type HeroBenefitsFor, type StoryId } from "@/lib/hero-benefits";
import styles from "./HeroJourneyStory.module.css";

/**
 * The journey in four pictures, from booking to arrival (owner, 1 Jan 2027, #1436), shown by HeroBenefits before the
 * benefits. Words on the left, one drawn card on the right.
 *
 * Drawn here in HTML and SVG: no video, no photograph, no map service and nothing asked of any server. It is an
 * illustration: the street map is invented, and no driver, customer, address, registration, time or price is shown.
 *
 * Every card is drawn finished. The movement only plays from an earlier state up to that, while its slide shows, so a
 * visitor who has asked for less movement sees the finished card.
 */
const ENDS = { home: House, airport: Plane, city: Building2, station: TrainFront };

/** A plain car, side on, facing right. */
function Car({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 28" className={className} aria-hidden="true">
      <path d="M4 20v-5.2c0-1.7 1.2-3 2.8-3.3l9-1.6 6.4-5.2C23.6 3.6 25.3 3 27.1 3h11.4c1.9 0 3.7.7 5 2l5.6 5.3 7.7 1.5c2 .4 3.4 2.1 3.4 4.1V20z" fill="#2db84d" />
      <path d="M20.4 10.3 25 6.6c.7-.6 1.6-.9 2.5-.9h4.1v4.6zM34.2 5.7h4.1c1.1 0 2.2.4 3 1.2l3.6 3.4H34.2z" fill="#dff1ff" />
      <circle cx="17" cy="21" r="5" fill="#0a2642" /><circle cx="17" cy="21" r="2" fill="#f3f8fc" />
      <circle cx="48" cy="21" r="5" fill="#0a2642" /><circle cx="48" cy="21" r="2" fill="#f3f8fc" />
    </svg>
  );
}

function Done({ children, className = "" }: { children: string; className?: string }) {
  return <span className={`${styles.done} ${className}`}><Check strokeWidth={3.4} aria-hidden="true" />{children}</span>;
}

/** Where the car goes on the invented street map: along, down, along, up to the destination. */
const ROUTE = "M24 14H50V42H84V14";

function Scene({ id, journey }: { id: StoryId; journey: HeroBenefitsFor }) {
  const { from, to, start, end } = storyEnds(journey);
  const Start = ENDS[start], End = ENDS[end];
  if (id === "story-book") {
    return (
      <>
        <span className={styles.place}><Start aria-hidden="true" />{from}</span>
        <span className={styles.place}><End aria-hidden="true" />{to}</span>
        <span className={styles.press}>
          <span className={styles.confirm}>Confirm booking<i /></span>
          <Done className={styles.confirmed}>Booking confirmed</Done>
        </span>
      </>
    );
  }
  if (id === "story-driver") {
    return (
      <>
        <span className={styles.driver}>
          <span className={styles.face}><UserRound aria-hidden="true" /></span>
          <Car className={styles.parked} />
        </span>
        <span className={styles.press}>
          <Done className={styles.assigned}>Driver assigned</Done>
          <Done className={styles.sent}>Driver details sent</Done>
        </span>
      </>
    );
  }
  if (id === "story-follow") {
    return (
      <>
        <svg viewBox="0 0 110 72" preserveAspectRatio="xMidYMid slice" className={styles.map} aria-hidden="true">
          <rect x="-20" width="150" height="72" fill="#e6eef5" />
          <g fill="#d3e9d6"><rect x="56" y="20" width="22" height="15" rx="3" /><rect x="0" y="50" width="42" height="20" rx="3" /></g>
          <g stroke="#ffffff" strokeWidth="6" fill="none"><path d="M-20 14H130M-20 42H130M50-4V76M84-4V76M18-4V76" /></g>
          <path d={ROUTE} fill="none" stroke="#a9c4d8" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" />
          <path d={ROUTE} pathLength={100} fill="none" stroke="#2db84d" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" className={styles.route} />
          <circle cx="84" cy="14" r="5.5" fill="#0a2642" /><circle cx="84" cy="14" r="2.1" fill="#ffffff" />
          <g className={styles.marker}><circle r="6.6" fill="#2db84d" stroke="#ffffff" strokeWidth="1.6" /><CarFront x={-4} y={-4.2} width={8} height={8} color="#071c38" strokeWidth={2.6} /></g>
        </svg>
        <span className={`${styles.done} ${styles.onMap}`}>Driver on the way</span>
      </>
    );
  }
  return (
    <>
      <span className={styles.road}>
        <Car className={styles.arriving} />
        <span className={styles.end}><End aria-hidden="true" /></span>
      </span>
      <span className={styles.press}><Done className={styles.arrived}>Arrived safely</Done></span>
    </>
  );
}

export default function HeroJourneyStory({ id, journey }: { id: StoryId; journey: HeroBenefitsFor }) {
  const { title, text } = STORY_TEXT[id];
  const at = STORY.indexOf(id);
  return (
    <>
      <span className={styles.progress} aria-hidden="true">{STORY.map((step, n) => <i key={step} data-at={n < at ? "past" : n === at ? "now" : undefined} />)}</span>
      <span className={styles.words}>
        <span className={styles.title}>{title}</span>
        <span className={styles.text}>{text}</span>
        {id === "story-arrive" ? <span className={styles.next}>Get your fixed-price quote</span> : null}
      </span>
      <span className={styles.card} data-scene={id}><Scene id={id} journey={journey} /></span>
    </>
  );
}
