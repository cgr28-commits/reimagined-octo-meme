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
 * Where `words` next stands as whole words from `at` on: a space, or the edge of the text, on both
 * sides. -1 if nowhere. A group is laid out as one box, and a box that began or ended inside a word
 * would give that word a place to break.
 */
function findWholeWords(text: string, words: string, at: number): number {
  for (let found = text.indexOf(words, at); found >= 0; found = text.indexOf(words, found + 1)) {
    const end = found + words.length;
    if ((found === 0 || /\s/.test(text[found - 1])) && (end === text.length || /\s/.test(text[end]))) return found;
  }
  return -1;
}

/**
 * Splits `text` at the listed groups, which must be in reading order. A group that is not found as
 * whole words is skipped, and the text around it stays as it is.
 */
export function splitKeepGroups(text: string, groups: readonly KeepGroup[]): KeepPart[] {
  const parts: KeepPart[] = [];
  let at = 0;
  for (const group of groups) {
    const words = typeof group === "string" ? group : group.clause;
    if (!words || words !== words.trim()) continue;
    const found = findWholeWords(text, words, at);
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
