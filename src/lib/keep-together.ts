/**
 * Groups of words that should share a line: a place name ("Northern Ireland") or a short phrase
 * ("at a fixed price."). Splitting a sentence into these groups never changes its words: the
 * pieces, read in order, are the sentence itself, character for character.
 *
 * A phrase is a few words. A clause is a longer group that may hold phrases of its own, so a
 * narrow screen can let the clause wrap while the place name inside it still stays whole.
 */
export type KeepGroup = string | { clause: string; holds?: readonly string[] };

export type KeepPart = string | { keep: "phrase" | "clause"; parts: KeepPart[] };

/**
 * Splits `text` at the listed groups, which must be in reading order. A group that is not found is
 * skipped, and the text around it stays as it is.
 */
export function splitKeepGroups(text: string, groups: readonly KeepGroup[]): KeepPart[] {
  const parts: KeepPart[] = [];
  let at = 0;
  for (const group of groups) {
    const words = typeof group === "string" ? group : group.clause;
    if (!words) continue;
    const found = text.indexOf(words, at);
    if (found < 0) continue;
    if (found > at) parts.push(text.slice(at, found));
    parts.push(
      typeof group === "string"
        ? { keep: "phrase", parts: [words] }
        : { keep: "clause", parts: splitKeepGroups(words, group.holds ?? []) },
    );
    at = found + words.length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

/** The text the parts spell out: always the text they were split from. */
export function joinKeepParts(parts: readonly KeepPart[]): string {
  return parts.map((part) => (typeof part === "string" ? part : joinKeepParts(part.parts))).join("");
}

/**
 * Homepage introduction (owner, 29 Dec 2026): a place name is never split between two lines
 * ("Northern" at the end of one, "Ireland and Ireland." on the next), and no line ends on a stray
 * "to", "and" or "across". The sentences themselves are HOMEPAGE_INTRO in HeroSlideshow.tsx and are
 * not changed here. Reading order.
 */
export const HOMEPAGE_INTRO_KEEP: readonly KeepGroup[] = [
  "to Belfast International,",
  "George Best Belfast City",
  "and Dublin Airport,",
  { clause: "across Northern Ireland and Ireland.", holds: ["Northern Ireland"] },
  "to the airport,",
  "an event",
  "or planning",
  "a longer journey,",
  "you get",
  "your own vehicle",
  "and driver",
  "at a fixed price.",
];
