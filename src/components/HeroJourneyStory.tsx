import { Building2, House, Plane, TrainFront } from "lucide-react";
import { STORY, STORY_TEXT, storyEnd, type HeroBenefitsFor, type StoryId } from "@/lib/hero-benefits";
import styles from "./HeroJourneyStory.module.css";

/**
 * The journey in four steps, from booking to arrival (owner, 1 Jan 2027, #1436), shown by HeroBenefits before the
 * benefits. One simple picture, one large heading and one short line to a step; no words inside the picture (owner,
 * 1 Jan 2027: the sentences were cut off, and a small screen drawn beside them made them too small to read).
 *
 * Drawn here in SVG: no video, no photograph, no map service and nothing asked of any server. It is an illustration: no
 * driver, customer, address, registration, time or price is shown.
 *
 * Every picture is drawn finished. The movement only plays from an earlier state up to that, while its slide shows, so
 * a visitor who has asked for less movement sees the finished picture.
 */
const ENDS = { home: House, airport: Plane, city: Building2, station: TrainFront };
const NAVY = "#0a2642", GREEN = "#2db84d";

/** A plain car, side on, facing right, 42 wide. */
function Car() {
  return (
    <g transform="scale(0.68)">
      <path d="M4 20v-5.2c0-1.7 1.2-3 2.8-3.3l9-1.6 6.4-5.2C23.6 3.6 25.3 3 27.1 3h11.4c1.9 0 3.7.7 5 2l5.6 5.3 7.7 1.5c2 .4 3.4 2.1 3.4 4.1V20z" fill={GREEN} />
      <path d="M20.4 10.3 25 6.6c.7-.6 1.6-.9 2.5-.9h4.1v4.6zM34.2 5.7h4.1c1.1 0 2.2.4 3 1.2l3.6 3.4H34.2z" fill="#dff1ff" />
      <circle cx="17" cy="21" r="5" fill={NAVY} /><circle cx="17" cy="21" r="2" fill="#f3f8fc" />
      <circle cx="48" cy="21" r="5" fill={NAVY} /><circle cx="48" cy="21" r="2" fill="#f3f8fc" />
    </g>
  );
}

/** The green tick that lands on the calendar, and then on the driver. */
function Tick() {
  return (
    <g transform="translate(51 43)">
      <g className={styles.tick}>
        <circle r="11.5" fill={GREEN} stroke="#f3f8fc" strokeWidth="2.5" />
        <path d="M-4.8.4-1.4 3.8 5-3.4" fill="none" stroke="#ffffff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
      </g>
    </g>
  );
}

const ROUTE = "M14 45H36V21H56";

function Scene({ id, journey }: { id: StoryId; journey: HeroBenefitsFor }) {
  if (id === "story-book") {
    return (
      <>
        <rect x="16" y="13" width="38" height="36" rx="5" fill="#ffffff" stroke={NAVY} strokeWidth="3" />
        <path d="M16 24V18a5 5 0 0 1 5-5h28a5 5 0 0 1 5 5v6z" fill={NAVY} />
        <path d="M26 9v7M44 9v7" stroke={NAVY} strokeWidth="3.4" strokeLinecap="round" />
        <path d="M24 32h6M35 32h6M24 40h6" stroke="#a9c4d8" strokeWidth="3.6" strokeLinecap="round" />
        <Tick />
      </>
    );
  }
  if (id === "story-driver") {
    return (
      <>
        <circle cx="35" cy="20" r="10" fill={NAVY} />
        <path d="M16 51c0-10.5 8.5-17 19-17s19 6.5 19 17z" fill={NAVY} />
        <Tick />
      </>
    );
  }
  if (id === "story-follow") {
    return (
      <>
        <path d="M0 45H72M0 21H72M36 0V60" stroke="#ffffff" strokeWidth="8" />
        <path d={ROUTE} fill="none" stroke="#a9c4d8" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" />
        <path d={ROUTE} pathLength={100} fill="none" stroke={GREEN} strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" className={styles.route} />
        <path d="M56 24c-5.5-5.6-8-9-8-12.4a8 8 0 0 1 16 0c0 3.4-2.5 6.8-8 12.400z" fill={NAVY} /><circle cx="56" cy="11.6" r="3" fill="#ffffff" />
        <g className={styles.marker}><circle r="7" fill={GREEN} stroke="#ffffff" strokeWidth="2.5" /></g>
      </>
    );
  }
  const End = ENDS[storyEnd(journey)];
  return (
    <>
      <path d="M49 47V16a4 4 0 0 1 4-4h11a4 4 0 0 1 4 4v31z" fill={NAVY} />
      <End x={51.5} y={17} width={14} height={14} color="#ffffff" strokeWidth={2.4} />
      <path d="M4 47.500H68" stroke="#a9c4d8" strokeWidth="3" strokeLinecap="round" />
      <g transform="translate(3 28.5)"><g className={styles.car}><Car /></g></g>
    </>
  );
}

export default function HeroJourneyStory({ id, journey }: { id: StoryId; journey: HeroBenefitsFor }) {
  const { title, text } = STORY_TEXT[id];
  const at = STORY.indexOf(id);
  return (
    <>
      <span className={styles.progress}>{STORY.map((step, n) => <i key={step} data-at={n < at ? "past" : n === at ? "now" : undefined} />)}</span>
      <svg viewBox="0 0 72 60" className={styles.picture} data-picture="" data-scene={id}><Scene id={id} journey={journey} /></svg>
      <span className={styles.words} data-words="">
        <span className={styles.title}>{title}</span>
        <span className={styles.text}>{text}</span>
      </span>
    </>
  );
}
