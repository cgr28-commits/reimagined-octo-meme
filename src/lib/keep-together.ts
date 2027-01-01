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
 * Place names a line should not end in the middle of ("Belfast International", "Northern Ireland"). Longest
 * first, so "Belfast City Airport" is one name and not "Belfast City" and a word.
 */
const PLACE_NAMES = [
  "George Best Belfast City Airport",
  "George Best Belfast City",
  "Belfast Grand Central Station",
  "Belfast International Airport",
  "Belfast Cruise Terminal",
  "City of Derry Airport",
  "Belfast City Airport",
  "Belfast International",
  "Republic of Ireland",
  "Newcastle, Co. Down",
  "Bangor, Co. Down",
  "Northern Ireland",
  "Dublin Airport",
  "City of Derry",
  "Belfast City",
  "Dublin City",
  "M1 tolls",
] as const;
const PLACE_NAME = new RegExp(`(?<=^|\\s)(?:${PLACE_NAMES.join("|").replaceAll(".", "\\.")})[.,;:!?]*(?=\\s|$)`, "g");

/** The place names in a page's own introduction, in reading order, each with its comma or full stop. */
export function placeNameGroups(text: string): string[] {
  return text.match(PLACE_NAME) ?? [];
}

/**
 * The same for a large heading, where "Belfast International Airport" is too long for one line on a phone: such
 * a name keeps all but its last word together, so the lines read "Belfast International" and "Airport Taxi".
 */
export function headingNameGroups(text: string): string[] {
  return placeNameGroups(text).map((name) => (name.length > 23 ? name.slice(0, name.lastIndexOf(" ")) : name));
}

/** Green words that are a service, not a place. They fold on phones and smaller desktops. */
const FOLDING_SERVICES: readonly string[] = ["Long-Distance Transfers", "Private Group Transfers"];

/**
 * The last word of a heading's green words, when that is where they fold: "all" for a place name too long for one
 * line beside other words, "phone" for a service that folds on phones and smaller desktops. Null when they stay on one line.
 */
export function headingNameTail(subject: string): { word: string; on: "all" | "phone" } | null {
  const word = subject.slice(subject.lastIndexOf(" ") + 1);
  if (FOLDING_SERVICES.includes(subject)) return { word, on: "phone" };
  const [name] = placeNameGroups(subject);
  return name === subject && headingNameGroups(subject)[0] !== subject ? { word, on: "all" } : null;
}

/**
 * Whether a heading opens with a long name and has enough words after it to fill the next line: then the name keeps
 * a line to itself ("Belfast International Airport" / "Taxi & Transfers"). With one word after it ("Airport Taxi"
 * on the route pages) the name folds instead, so that word is never left alone.
 */
export function headingOpensWithLongName(text: string, subject: string): boolean {
  return text.startsWith(subject) && headingNameTail(subject)?.on === "all" && text.slice(subject.length).trim().split(/\s+/).length > 1;
}

/**
 * "Bangor, Co. Down". Opening a heading, such a name has a line to itself: "Bangor, Co. Down Airport" on one line
 * would read as the name of an airport.
 */
export function namesCounty(name: string): boolean {
  return /, Co\. [A-Z]/.test(name);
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
