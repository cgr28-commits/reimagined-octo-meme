import styles from "./RouteBothWaysLabel.module.css";

/**
 * A page's existing route label ("Belfast ⇄ Dublin") with white opposite-direction arrows (issue #1368).
 * The two places sit on a small navy pill, because these labels are on a pale background where white would not show.
 * Only a label already written with a two-way arrow changes: a one-way label ("Belfast → Dublin city") is returned
 * as it is. The words and the arrow character stay in the page for search engines and screen readers.
 */
export default function RouteBothWaysLabel({ text }: { text: string }) {
  const match = /^(.*· )?([^·]+?) ([↔⇄]) ([^·]+?)( ·.*)?$/.exec(text);
  if (!match) return <>{text}</>;
  const [, before = "", from, arrow, to, after = ""] = match;
  return (
    <>
      {before}
      <span className={styles.pill}>
        {from}{" "}
        <span className={styles.arrow} data-route-arrow>
          <span className="sr-only">{arrow}</span>
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M4 8h16m-4-4 4 4-4 4M20 16H4m4-4-4 4 4 4" />
          </svg>
        </span>{" "}
        {to}
      </span>
      {after}
    </>
  );
}
