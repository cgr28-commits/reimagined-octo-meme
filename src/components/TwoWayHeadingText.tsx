import HubHeadingText from "./HubHeadingText";
import { headingNameGroups } from "@/lib/keep-together";

/**
 * A two-way route's heading with a white ⇄ shown in place of the word "to" (owner, 28 Dec 2026, issue #1378).
 * The heading's own wording stays in the page exactly as written: "to" is only hidden from sight, so search engines
 * and screen readers still get "Antrim to Belfast City Airport Taxi". The arrow is a drawing with no text of its own.
 * Only for routes one page serves in both directions (isTwoWayTransferRoute). A heading with no separator is unchanged.
 */
export default function TwoWayHeadingText({ text, subject }: { text: string; subject: string }) {
  const match = /^(.+?) (to|⇄) (.+)$/.exec(text);
  if (!match) return <HubHeadingText text={text} subject={subject} />;
  const [, from, separator, rest] = match;
  // The arrow stays on the line of the word before it, so it never starts a line. That wrapper is a <bdi>, not a
  // <span>: older phone and tablet rules turn a <span> inside a heading navy, which cannot be read on the navy hero.
  // A place name that fits a line ("Dublin Airport") goes with the arrow as a whole.
  const name = headingNameGroups(from).at(-1);
  const lastSpace = name && from.endsWith(name) ? from.length - name.length : from.lastIndexOf(" ") + 1;
  return (
    <>
      {from.slice(0, lastSpace)}
      <bdi className="inline-block">
        {from.slice(lastSpace)}{" "}
        <span className="sr-only">{separator}</span>
        <svg data-two-way-arrow aria-hidden="true" className="inline-block h-[0.88em] w-[0.95em] align-[-0.1em]" viewBox="0 0 26 24" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 7.5h20m-5-5 5 5-5 5M23 16.5H3m5-5-5 5 5 5" />
        </svg>
      </bdi>{" "}
      <HubHeadingText text={rest} subject={subject} />
    </>
  );
}
