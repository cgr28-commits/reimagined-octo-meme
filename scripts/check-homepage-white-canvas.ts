/**
 * White home page (#1386, 29 Dec 2026): white page, navy quote card.
 *
 * The whole design is one stylesheet, src/app/home-white-canvas.css. This check keeps it where it
 * belongs: on the home page, on the first quote step, on top of the existing designs, and readable.
 *
 *   1. Only the home page loads the stylesheet and sets the hook it hangs from.
 *   2. Every rule starts from that hook and stops applying once a price or checkout shows, so the
 *      vehicle, details and payment steps keep the design they already have.
 *   3. Every rule can take effect: right layer, every declaration !important, no :has() inside
 *      :has() (a browser drops such a rule without saying so).
 *   4. The colours are the agreed ones and each pair of text and background is readable.
 *   5. The framed photograph: the smallest copy, a plain line for iPhones on iOS 16, and one 32:9 frame that
 *      shows the same slice of the picture at every size.
 *   6. On phones the address hints show in full without touching the size of typed words.
 *   7. The round button that swaps the two addresses is white with navy arrows at every size, keeps its size and
 *      place, and a chosen address stops short of it on phones and tablets.
 *   8. Desktop: the house-number prompt is held inside its address box instead of spilling over the rows beneath.
 *   9. Wording layout: the introduction's place names and short phrases are marked as groups without changing
 *      a word, and a group is held on one line only while its box is wide enough to hold it. Captions and
 *      labels that take two lines split them evenly.
 *  10. In a built site, when one is present: one page carries the hook and links the stylesheet, and only that
 *      page's introduction carries the groups.
 *
 * Styling only. What the browser draws is covered by scripts/check-homepage-white-canvas-browser.mjs.
 * Run: npm run test:safe -- scripts/check-homepage-white-canvas.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { HOMEPAGE_INTRO_KEEP, joinKeepParts, splitKeepGroups, type KeepPart } from "../src/lib/keep-together";

const root = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

const STYLESHEET = "src/app/home-white-canvas.css";
const HOME_PAGE = "src/app/page.tsx";
/** Shared with the other white quote pages (#1391, scripts/check-white-quote-pages.ts). */
const HOOK = "main[data-white-quote]";
/** The home page alone: its photograph hangs from this. */
const HOME_HOOK = "main[data-home-white]";
/** The first quote step: nothing priced yet and no checkout. Written this way in every existing design. */
const FIRST_STEP = ":not(:has([data-quote-results], [data-checkout-aside]))";
const FRAMED_PHOTO = "/images/hero/optimized/desktop-three-airports-dusk-960.avif";

const source = read(STYLESHEET);
const css = source.replace(/\/\*[\s\S]*?\*\//g, "");

type Block = { prelude: string; body: string };

/** Splits "a { … } b { … }" into its blocks. Braces inside quotes or brackets do not count. */
function blocks(text: string): Block[] {
  const found: Block[] = [];
  let depth = 0;
  let start = 0;
  let open = -1;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{") {
      if (depth === 0) open = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      assert.ok(depth >= 0, "the stylesheet's braces balance");
      if (depth === 0) {
        found.push({ prelude: text.slice(start, open).trim(), body: text.slice(open + 1, i) });
        start = i + 1;
      }
    }
  }
  assert.equal(depth, 0, "the stylesheet's braces balance");
  assert.equal(text.slice(start).trim(), "", "nothing sits outside a block");
  return found;
}

/** Splits on a separator that is not inside brackets or quotes. */
function splitOutside(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (ch === separator && depth === 0) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(text.slice(from));
  return parts.map((part) => part.replace(/\s+/g, " ").trim()).filter(Boolean);
}

/** True when a :has( … ) contains another :has(. */
function hasInsideHas(selector: string): boolean {
  let at = selector.indexOf(":has(");
  while (at >= 0) {
    let depth = 0;
    let end = at + 4;
    for (; end < selector.length; end++) {
      if (selector[end] === "(") depth++;
      else if (selector[end] === ")" && --depth === 0) break;
    }
    if (selector.slice(at + 5, end).includes(":has(")) return true;
    at = selector.indexOf(":has(", at + 5);
  }
  return false;
}

/** `container` is set for a rule inside a container block: it applies only while that box is wide enough. */
type Rule = { media: string; container?: string; selectors: string[]; declarations: string[] };

/** Phones under 350px wide: one rule, the address hint's size. */
const NARROW_PHONE = "(max-width: 349.98px)";
const PHONE = "(max-width: 767.98px)";
const TABLET = "(min-width: 768px) and (max-width: 1199.98px)";
const BELOW_DESKTOP = "(max-width: 1199.98px)";
const DESKTOP = "(min-width: 1200px)";

/**
 * The at-rule that opens a container block. Written in two halves on purpose: Tailwind reads every source file
 * for class names, this one included, and the whole word in one piece is one of its classes. It would add that
 * class to the stylesheet every page shares.
 */
const BOX_BLOCK = "@" + "container";

const rules: Rule[] = [];
const mediaBlocks = blocks(css);
for (const media of mediaBlocks) {
  assert.match(media.prelude, /^@media /, `top level holds screen-size blocks only, found "${media.prelude.slice(0, 60)}"`);
  const layers = blocks(media.body);
  assert.equal(layers.length, 1, `${media.prelude}: one layer inside`);
  assert.equal(layers[0].prelude, "@layer brand-override", `${media.prelude}: rules sit in the brand-override layer`);
  const screen = media.prelude.replace(/^@media\s+/, "").replace(/\s+/g, " ");
  const add = (rule: Block, container?: string) => {
    assert.doesNotMatch(rule.prelude, /^@/, `no nested at-rules: ${rule.prelude.slice(0, 60)}`);
    assert.doesNotMatch(rule.body, /\{/, `no nested rules: ${rule.prelude.slice(0, 60)}`);
    rules.push({ media: screen, container, selectors: splitOutside(rule.prelude, ","), declarations: splitOutside(rule.body, ";") });
  };
  for (const rule of blocks(layers[0].body)) {
    // The one kind of block allowed inside: rules that depend on the width of the introduction's own box.
    if (rule.prelude.startsWith(`${BOX_BLOCK} `)) {
      const container = rule.prelude.slice(BOX_BLOCK.length).replace(/\s+/g, " ").trim();
      const inside = blocks(rule.body);
      assert.ok(inside.length > 0, `not empty: the container block for ${container}`);
      for (const inner of inside) add(inner, container);
    } else add(rule);
  }
}
const selectors = rules.flatMap((rule) => rule.selectors.map((selector) => ({ media: rule.media, selector })));
const short = (selector: string) => (selector.length > 110 ? `${selector.slice(0, 110)}…` : selector);

console.log("=== 1. The home page carries both hooks; its photograph's hook is its own ===");
{
  const home = read(HOME_PAGE);
  assert.match(home, /^import "\.\/home-white-canvas\.css";$/m, "the home page imports the stylesheet");
  assert.match(home, /<main className="overflow-x-clip" data-white-quote="" data-home-white="">/, "the home page's <main> carries the hooks");
  assert.equal(home.match(/data-home-white=/g)?.length, 1, "the hook is set once");

  const elsewhere: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (/\.(tsx?|jsx?|mjs|css)$/.test(entry.name) && rel !== HOME_PAGE && rel !== STYLESHEET) {
        const text = read(rel);
        // Setting the home page's own hook. The shared one is for the other pages too (check-white-quote-pages.ts).
        if (/data-home-white\s*=[^=]|["']data-home-white["']|dataHomeWhite/.test(text)) elsewhere.push(rel);
      }
    }
  };
  walk("src");
  assert.deepEqual(elsewhere, [], "no other page or component sets the home page's own hook");
  assert.doesNotMatch(read("src/app/layout.tsx"), /home-white-canvas/, "the site-wide layout does not load it");
  console.log("OK  src/app/page.tsx alone sets data-home-white on <main>");
}

console.log("\n=== 2. Every rule: from the hook, first step only, right screen sizes ===");
{
  assert.deepEqual(
    [...new Set(rules.map((rule) => rule.media))].sort(),
    [BELOW_DESKTOP, DESKTOP, NARROW_PHONE, PHONE, TABLET].sort(),
    "phones, tablets, both together, and desktop from 1200px (the site's existing breakpoints), plus one step for phones under 350px",
  );
  const narrow = rules.filter((rule) => rule.media === NARROW_PHONE);
  assert.equal(narrow.length, 1, "the under-350px step holds one rule");
  assert.ok(narrow[0].selectors.every((s) => s.endsWith(":is(#pickup, #dropoff)::placeholder")), "and it is the address hint's size, nothing else");
  for (const { media, selector } of selectors) {
    const photograph = (media === PHONE || media === TABLET) && selector.endsWith(" .homepage-hero-layout::before");
    // The one other place for that photograph: the pages with starting prices (owner, 31 Dec 2026), by their own hook.
    if (photograph && selector.startsWith(`[data-mobile-d3] ${HOOK} > .homepage-hero[data-page-photo="airports"]${FIRST_STEP}`)) continue;
    assert.ok(selector.includes(photograph ? HOME_HOOK : HOOK), `starts from ${photograph ? "the home page's own hook" : "the shared hook"}: ${short(selector)}`);
    assert.equal(selector.includes(HOME_HOOK), photograph, `only the photograph is the home page's own: ${short(selector)}`);
    assert.ok(selector.includes(FIRST_STEP), `first quote step only: ${short(selector)}`);
    if (media === DESKTOP) {
      // Desktop is the shared two-column layout, which phones and tablets never get.
      assert.ok(selector.startsWith("html:not([data-mobile-d3]) "), `desktop rule keyed to the desktop design: ${short(selector)}`);
      assert.ok(selector.includes(`${HOOK} > .homepage-hero[data-desktop-split]${FIRST_STEP}`), `desktop rule hangs from the split hero: ${short(selector)}`);
    } else {
      assert.ok(selector.startsWith("[data-mobile-d3] "), `phone and tablet rule keyed to the current mobile design: ${short(selector)}`);
      // Inside the quote card: the journey stage only. The moment "Get My Fixed Price" is pressed the
      // card changes stage before results arrive, and must look as it does today.
      if (/#quote\s*>|#quote:has\(/.test(selector)) {
        assert.ok(selector.includes('[data-d2="journey"]'), `card rule limited to the journey stage: ${short(selector)}`);
      }
    }
  }
  console.log(`OK  ${selectors.length} selectors in ${rules.length} rules: all from ${HOOK}, all first step only`);
}

console.log("\n=== 3. Every rule can take effect ===");
{
  assert.match(read("src/app/globals.css"), /^@layer brand-override;/m, "globals.css declares brand-override before Tailwind's layers");
  let count = 0;
  for (const rule of rules) {
    assert.ok(rule.declarations.length > 0, `not empty: ${short(rule.selectors[0])}`);
    for (const declaration of rule.declarations) {
      count++;
      assert.match(declaration, /!important$/, `"${declaration.slice(0, 70)}" needs !important to win in this layer (${short(rule.selectors[0])})`);
    }
  }
  for (const { selector } of selectors) {
    assert.ok(!hasInsideHas(selector), `:has() inside :has() makes the browser drop the rule: ${short(selector)}`);
  }
  console.log(`OK  ${count} declarations, all !important in the brand-override layer; no :has() inside :has()`);
}

console.log("\n=== 4. Agreed colours, readable pairs ===");
{
  const luminance = (hex: string) => {
    const value = hex.replace("#", "");
    const full = value.length === 3 ? [...value].map((c) => c + c).join("") : value;
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const CARD = "#092a46";
  const WHITE = "#ffffff";
  // [what, text, background, least contrast]. 4.5:1 for text, 3:1 for the large heading and for icons.
  const pairs: [string, string, string, number][] = [
    ["heading, first line", "#0a2642", WHITE, 4.5],
    ["heading, second line (large text)", "#15923e", WHITE, 3],
    ["introduction", "#334659", WHITE, 4.5],
    ["labels and card heading", WHITE, CARD, 4.5],
    ["help text on the card", "#bcd6ee", CARD, 4.5],
    ["WhatsApp link and location message on the card", "#9be7ad", CARD, 4.5],
    ["error lines on the card", "#ffb4b4", CARD, 4.5],
    ["One way, selected", WHITE, "#0d3558", 4.5],
    ["benefit icon on its chip", "#15803c", "#e6f7ea", 3],
    ["swap button arrows on white", "#0a2642", WHITE, 3],
    ["swap button ring against the white address boxes", "#143d60", WHITE, 3],
    ["house-number prompt help line in its white box (desktop)", "#4a5d73", WHITE, 4.5],
  ];
  const lower = css.toLowerCase();
  const uses = (hex: string) => lower.includes(hex) || (hex === WHITE && /#fff\b/.test(lower));
  for (const [what, text, background, least] of pairs) {
    assert.ok(uses(text), `${what}: ${text} is in the stylesheet (update this table when a colour changes)`);
    assert.ok(uses(background), `${what}: ${background} is in the stylesheet (update this table when a colour changes)`);
    const ratio = contrast(text, background);
    assert.ok(ratio >= least, `${what}: ${text} on ${background} is ${ratio.toFixed(2)}:1, needs ${least}:1`);
  }
  assert.ok(lower.includes("#143d60"), "the card's thin border colour");
  // Brand rule (AGENTS.md): the old bright green never comes back.
  assert.ok(!lower.includes("#45d704"), "no retired bright green");
  console.log(`OK  ${pairs.length} text and background pairs, lowest ${Math.min(...pairs.map(([, t, b]) => contrast(t, b))).toFixed(2)}:1 (the large green heading)`);
}

console.log("\n=== 5. The framed photograph: one file, with a line for iOS 16 ===");
{
  const photoRules = rules.filter((rule) => rule.declarations.some((d) => d.includes("url(")));
  assert.equal(photoRules.length, 2, "the photograph is drawn twice: phones, and tablets");
  assert.deepEqual(photoRules.map((rule) => rule.media), [PHONE, TABLET]);
  for (const rule of photoRules) {
    assert.ok(rule.selectors.every((s) => s.endsWith(".homepage-hero-layout::before")), "drawn on the hero layout's ::before");
    const backgrounds = rule.declarations.filter((d) => d.startsWith("background:"));
    assert.equal(backgrounds.length, 2, `${rule.media}: a plain line, then the image-set line`);
    assert.ok(!backgrounds[0].includes("image-set(") && backgrounds[0].includes(`url("${FRAMED_PHOTO}")`), `${rule.media}: the first line is a plain url() for browsers without image-set type()`);
    assert.ok(backgrounds[1].includes("image-set("), `${rule.media}: the second line offers AVIF, WebP and JPEG`);
    for (const background of backgrounds) assert.ok(background.includes("center 22% / cover no-repeat"), `${rule.media}: the frame shows the slice with all three terminals (center 22%, cover)`);
    assert.ok(rule.declarations.includes("aspect-ratio: 32 / 9 !important"), `${rule.media}: the frame is 32:9 at every width`);
    // A least height would widen the frame through its ratio and push it off a narrow screen.
    assert.ok(rule.declarations.includes("min-height: 0 !important") && rule.declarations.includes("min-width: 0 !important"), `${rule.media}: the frame has no least height or width`);
    const files = [...backgrounds.join(" ").matchAll(/url\("([^"]+)"\)/g)].map((m) => m[1]);
    for (const file of files) {
      assert.match(file, /^\/images\/hero\/optimized\/desktop-three-airports-dusk-960\.(avif|webp|jpg)$/, `${rule.media}: only the smallest copy of the home page photograph, found ${file}`);
      assert.ok(fs.existsSync(path.join(root, "public", file)), `${file} exists`);
    }
  }
  // Desktop: the page's own <picture>, in the same frame and showing the same slice.
  const desktopFrame = rules.filter((rule) => rule.media === DESKTOP && rule.selectors.some((s) => s.endsWith("> .homepage-hero-media")) && rule.declarations.some((d) => d.startsWith("aspect-ratio")));
  assert.equal(desktopFrame.length, 1, "desktop frames the page's own picture");
  assert.ok(desktopFrame[0].declarations.includes("aspect-ratio: 32 / 9 !important"), "desktop frame is 32:9 as well");
  assert.ok(rules.some((rule) => rule.media === DESKTOP && rule.selectors.some((s) => s.endsWith(".homepage-hero-photo")) && rule.declarations.includes("object-position: center 22% !important")), "desktop shows the same slice (center 22%)");
  console.log("OK  phones and tablets draw the 960px copy only, with a plain fallback before image-set(); one 32:9 frame at every size");
}

console.log("\n=== 6. Phone address hints: shown in full, typed words still 16px ===");
{
  const phoneRules = rules.filter((rule) => rule.media === PHONE);
  const room = phoneRules.filter((rule) => rule.selectors.some((s) => s.endsWith(":is(#pickup, #dropoff):placeholder-shown")));
  assert.equal(room.length, 1, "an empty address box gives its hint the room kept for the clear button");
  assert.deepEqual(room[0].declarations, ["padding-right: 12px !important"], "and changes nothing else about the box");
  const size = phoneRules.filter((rule) => rule.selectors.some((s) => s.endsWith(":is(#pickup, #dropoff)::placeholder")));
  assert.equal(size.length, 1, "the hint steps down a little on narrower phones");
  assert.deepEqual(size[0].declarations, ["font-size: clamp(12.5px, 3.5vw, 14px) !important"], "between 12.5px and today's 14px, and nothing else");
  // Under 350px the longer hint needs one more step to show in full (a 320px screen has 214px for it).
  assert.deepEqual(rules.find((rule) => rule.media === NARROW_PHONE)?.declarations, ["font-size: clamp(11px, 3.4vw, 12px) !important"], "under 350px: between 11px and 12px, and nothing else");
  // An iPhone zooms into a box whose own text is under 16px: only the hint may be smaller.
  for (const rule of rules) {
    if (!rule.declarations.some((d) => d.startsWith("font-size"))) continue;
    for (const selector of rule.selectors) {
      assert.ok(!/(#pickup|#dropoff|\binput|\bselect|\btextarea)[^ ]*$/.test(selector) || selector.endsWith("::placeholder"), `sets the text size of a box people type in, which makes iPhones zoom: ${short(selector)}`);
    }
  }
  console.log("OK  hints get the clear button's room when the box is empty and step down to 12.5px (11px under 350px) at most; no typing box has its text size changed");
}

console.log("\n=== 7. The address swap button: white, navy arrows, same size and place ===");
{
  const swapRules = rules.filter((rule) => rule.selectors.some((s) => /\[data-(d2|desktop)-swap\]/.test(s)));
  const ending = (media: string, end: string) => rules.filter((rule) => rule.media === media && rule.selectors.length === 1 && rule.selectors[0].endsWith(end));
  for (const [media, button, ring] of [
    [BELOW_DESKTOP, "button[data-d2-swap]", "border: 1.5px solid #143d60 !important"],
    [DESKTOP, "button[data-desktop-swap]", "border: 2px solid #143d60 !important"],
  ] as const) {
    const [face] = ending(media, ` ${button}`);
    assert.ok(face, `${media}: the swap button has its own rule`);
    assert.ok(face.declarations.includes("background: #ffffff !important"), `${media}: the swap button is white`);
    assert.ok(face.declarations.includes(ring), `${media}: with a navy ring, which marks its edge on the white address boxes`);
    const [arrows] = ending(media, ` ${button} svg`);
    assert.ok(arrows?.declarations.includes("stroke: #0a2642 !important") && arrows.declarations.includes("color: #0a2642 !important"), `${media}: navy arrows`);
    const [focus] = ending(media, ` ${button}:focus-visible`);
    // A navy line inside a white one: the ring shows on the white boxes and on the navy card.
    assert.deepEqual(focus?.declarations, ["outline: 2px solid #0a2642 !important", "outline-offset: 2px !important", "box-shadow: 0 0 0 6px #ffffff !important"], `${media}: a keyboard focus ring that shows on white and on navy`);
  }
  // Same button: nothing here may move it, resize it or take it away. It only steps aside where it would be half
  // covered: under an open address list (desktop), and beside an open house-number prompt (phones and tablets).
  const stepsAside = (rule: Rule) => rule.selectors.every((s) => s.includes('[aria-expanded="true"]') || s.includes('.grid-rows-\\[1fr\\] input[id$="-house"]'));
  for (const rule of swapRules) {
    const aside = stepsAside(rule);
    for (const declaration of rule.declarations) {
      const property = declaration.split(":")[0];
      assert.ok(!/#2fbf4a|#28a842|#16a34a/i.test(declaration), `the swap button is not green: ${declaration}`);
      if (aside) continue;
      assert.ok(!/^(width|height|min-width|min-height|position|inset|top|right|bottom|left|margin.*|padding.*|transform|translate|scale|display|visibility|opacity|pointer-events|grid-.*|z-index)$/.test(property), `the swap button keeps its size and place (${declaration})`);
    }
  }
  const asideRules = swapRules.filter(stepsAside);
  assert.deepEqual(asideRules.map((rule) => rule.media).sort(), [BELOW_DESKTOP, DESKTOP].sort(), "two rules let the button step aside: an open address list on desktop, an open house-number prompt on phones and tablets");
  for (const rule of asideRules) assert.deepEqual(rule.declarations, ["visibility: hidden !important"], "stepping aside hides the button and nothing else, so it keeps its place in the layout");
  // A chosen address stops short of the button on phones and tablets. Not while the box is being typed in:
  // the button is hidden then, and the box has its full width.
  const chosen = rules.filter((rule) => rule.selectors.some((s) => s.includes(":not(:placeholder-shown)")));
  assert.equal(chosen.length, 1, "one rule for a chosen address");
  assert.equal(chosen[0].media, BELOW_DESKTOP);
  assert.ok(chosen[0].selectors.length === 1 && chosen[0].selectors[0].endsWith(' > [data-d2="journey"] :is(#pickup, #dropoff):not(:placeholder-shown):not(:focus)'), "both address boxes, when they hold an address and are not being typed in");
  assert.deepEqual(chosen[0].declarations, ["padding-right: 76px !important"], "room for the swap button and the clear button, and nothing else about the box");
  console.log("OK  white swap button with navy arrows and a two-tone focus ring at every size; size and place untouched; a chosen address keeps 76px clear on phones and tablets");
}

console.log("\n=== 8. Desktop: the house-number prompt stays inside its address box ===");
{
  const OPEN = "div:has(> div > :is(#pickup, #dropoff)):has(> .grid-rows-\\[1fr\\])";
  const grow = rules.filter((rule) => rule.selectors.some((s) => s.endsWith(OPEN)));
  assert.equal(grow.length, 1, "one rule for an address box whose house-number prompt is open");
  assert.equal(grow[0].media, DESKTOP);
  assert.deepEqual(grow[0].declarations, ["height: auto !important"], "the box grows to hold the prompt (the desktop layout otherwise holds it at one height), and nothing else changes");
  // Only while the prompt is open: no rule here may free the height of a closed box.
  for (const rule of rules) {
    if (!rule.declarations.some((d) => /^(height|min-height|max-height)\s*:/.test(d))) continue;
    for (const selector of rule.selectors) {
      if (/:is\(#pickup, #dropoff\)/.test(selector)) assert.ok(selector.endsWith(OPEN), `changes an address box's height outside the open prompt: ${short(selector)}`);
    }
  }
  const words = rules.filter((rule) => rule.media === DESKTOP && rule.selectors.some((s) => /div:has\(> div > :is\(#pickup, #dropoff\)\) > \.grid-rows-\\\[1fr\\\] (label|p)$/.test(s)));
  assert.equal(words.length, 2, "the prompt's label and help line are recoloured for the white box");
  assert.ok(words.some((rule) => rule.declarations.includes("color: #0a2642 !important")) && words.some((rule) => rule.declarations.includes("color: #4a5d73 !important")), "navy label, dark help line");
  console.log("OK  an open house-number prompt makes its box grow; its label and help line are dark on the white box");
}

console.log("\n=== 9. Wording layout: place names and short phrases stay on one line ===");
{
  const FIRST = "Pre-booked private transfers to Belfast International, George Best Belfast City and Dublin Airport, across Northern Ireland and Ireland.";
  const SECOND = "Whether you’re travelling to the airport, attending an event or planning a longer journey, you get your own vehicle and driver at a fixed price.";
  const hero = read("src/components/HeroSlideshow.tsx");
  const intro = /const HOMEPAGE_INTRO =\s*"([^"]+)";/.exec(hero)?.[1] ?? "";
  assert.equal(intro, `${FIRST} ${SECOND}`, "the introduction's two sentences are word for word what they were");
  assert.doesNotMatch(intro, /[\u00a0\u2011\u2060\n]/, "no non-breaking spaces, hyphens or line breaks written into the words");

  // Marking the groups cannot change the words, whatever text it is given.
  const groupsIn = (parts: readonly KeepPart[]): { keep: string; words: string }[] =>
    parts.flatMap((part) => (typeof part === "string" ? [] : [{ keep: part.keep, words: joinKeepParts([part]) }, ...groupsIn(part.parts)]));
  for (const text of [intro, FIRST, SECOND, ` ${SECOND}`, "", "Belfast to Dublin", "an event an event", "Northern Ireland and Ireland. across", FIRST.toUpperCase()]) {
    assert.equal(joinKeepParts(splitKeepGroups(text, HOMEPAGE_INTRO_KEEP)), text, `the pieces spell the text they came from: "${text.slice(0, 40)}"`);
  }
  assert.deepEqual(splitKeepGroups("Belfast to Dublin", HOMEPAGE_INTRO_KEEP), ["Belfast to Dublin"], "text without any of the groups is left whole");
  // A group is laid out as one box, so it is only ever marked where it stands as whole words: a box that began
  // or ended inside a word would give that word a place to break.
  for (const text of ["an eventful year", "plan an event.", "do you getaway", "(an event)", "an event,"]) {
    assert.deepEqual(splitKeepGroups(text, HOMEPAGE_INTRO_KEEP), [text], `no group is marked inside or against other letters: "${text}"`);
  }
  assert.deepEqual(
    splitKeepGroups("an eventful year, then an event", HOMEPAGE_INTRO_KEEP),
    ["an eventful year, then ", { keep: "phrase", parts: ["an event"] }],
    "the first place the group stands as whole words is the one marked",
  );
  // A space at the edge of a box is not drawn, so the words either side of it would run together.
  assert.deepEqual(splitKeepGroups(" an event now", [" an event"]), [" an event now"], "a group written with a space in front is not marked");
  assert.deepEqual(splitKeepGroups("see an event ", ["an event "]), ["see an event "], "nor one written with a space behind");
  const edges = (parts: readonly KeepPart[], before: string, after: string): void =>
    parts.forEach((part, index) => {
      const left = index === 0 ? before : joinKeepParts([parts[index - 1]]).slice(-1);
      const right = index === parts.length - 1 ? after : joinKeepParts([parts[index + 1]]).slice(0, 1);
      if (typeof part === "string") return;
      const words = joinKeepParts([part]);
      assert.ok(/^(\s?)$/.test(left) && /^(\s?)$/.test(right) && words === words.trim(), `a space or the sentence's edge on both sides of "${words}"`);
      edges(part.parts, "", "");
    });
  for (const text of [intro, FIRST, SECOND, ` ${SECOND}`]) edges(splitKeepGroups(text, HOMEPAGE_INTRO_KEEP), "", "");
  assert.deepEqual(
    groupsIn(splitKeepGroups(FIRST, HOMEPAGE_INTRO_KEEP)),
    [
      { keep: "phrase", words: "to Belfast International," },
      { keep: "phrase", words: "George Best Belfast City" },
      { keep: "phrase", words: "and Dublin Airport," },
      { keep: "clause", words: "across Northern Ireland and Ireland." },
      { keep: "phrase", words: "Northern Ireland" },
    ],
    "first sentence: each airport's name is a group, and the closing clause holds Northern Ireland as a group of its own",
  );
  assert.deepEqual(
    groupsIn(splitKeepGroups(SECOND, HOMEPAGE_INTRO_KEEP)).map((group) => `${group.keep}: ${group.words}`),
    ["to the airport,", "an event", "or planning", "a longer journey,", "you get", "your own vehicle", "and driver", "at a fixed price."].map((words) => `phrase: ${words}`),
    "second sentence: short phrases only, so no line ends on a stray a, an, or, and, at, you or your",
  );
  // Short groups, not whole sentences: the longest is the closing clause.
  for (const group of groupsIn(splitKeepGroups(intro, HOMEPAGE_INTRO_KEEP))) {
    assert.ok(group.words.length <= (group.keep === "clause" ? 36 : 25), `a group is a few words, not a sentence: "${group.words}"`);
  }

  // The page: the three places the white home page shows these sentences, and nowhere else.
  assert.equal(hero.match(/<KeepTogether /g)?.length, 3, "the first sentence on phones and tablets, the second sentence, and the first sentence on desktop");
  assert.ok(hero.includes(`<KeepTogether text="${FIRST}" groups={HOMEPAGE_INTRO_KEEP} />`), "desktop: the same first sentence, written out as before");
  assert.match(hero, /\{introSplit \? \(\s*<KeepTogether text=\{introLead\} groups=\{HOMEPAGE_INTRO_KEEP\} \/>\s*\) : \(\s*<FromAirportText text=\{introLead\} fromAirportText=\{introFromAirport\} fromValue=\{introFromValue\} keepPlaceNames \/>\s*\)\}/, "the home page alone (it passes no introduction of its own); every other page marks only the place names in its own introduction");
  const component = read("src/components/KeepTogether.tsx");
  assert.doesNotMatch(component, /<br|\\n|&nbsp;|\u00a0|dangerouslySetInnerHTML/, "the component writes no line breaks of its own");
  const users: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (/\.(tsx?|jsx?|mjs|css)$/.test(entry.name) && /KeepTogether|data-keep|HOMEPAGE_INTRO_KEEP|splitKeepGroups/.test(read(rel))) users.push(rel);
    }
  };
  walk("src");
  assert.deepEqual(users.sort(), [STYLESHEET, "src/app/white-quote-pages.css", "src/components/FromAirportText.tsx", "src/components/HeroSlideshow.tsx", "src/components/HubHeadingText.tsx", "src/components/KeepTogether.tsx", "src/lib/keep-together.ts"].sort(), "nothing else marks or styles these groups");

  // The stylesheet: each sentence measures its own box, and a group is held together only inside that measure.
  const P = `[data-mobile-d3] ${HOOK} > .homepage-hero${FIRST_STEP} #homepage-booking-intro > [data-d3-intro-sub]`;
  const LEAD = `${P} > [data-d3-intro-lead]`;
  const MORE = `${P} > [data-d3-intro-more]`;
  const DESKTOP_INTRO = `html:not([data-mobile-d3]) ${HOOK} > .homepage-hero[data-desktop-split]${FIRST_STEP} #homepage-booking-intro > p[data-homepage-intro]`;
  const measured = rules.filter((rule) => rule.declarations.some((d) => /^container(-type|-name)?\s*:/.test(d)));
  assert.deepEqual(
    measured.map((rule) => ({ media: rule.media, container: rule.container, selectors: rule.selectors, declarations: rule.declarations })),
    [
      { media: BELOW_DESKTOP, container: undefined, selectors: [LEAD, MORE], declarations: ["container: home-intro / inline-size !important"] },
      { media: DESKTOP, container: undefined, selectors: [DESKTOP_INTRO], declarations: ["container: home-intro / inline-size !important", "text-wrap: wrap !important"] },
    ],
    "the two sentences on phones and tablets, and the introduction on desktop, each measure their own width",
  );
  // Lines are filled the plain way, so every browser ends them at the same places. "pretty" and "balance" move
  // words between lines differently from one browser to the next, and the groups already do their job.
  for (const sentence of [LEAD, MORE, DESKTOP_INTRO]) {
    const wraps = rules.flatMap((rule) => (rule.selectors.includes(sentence) ? rule.declarations.filter((d) => /^text-wrap(-style)?\s*:/.test(d)) : []));
    assert.deepEqual(wraps, ["text-wrap: wrap !important"], `plain wrapping for ${short(sentence.slice(-70))}`);
  }
  const PHRASE = "home-intro (min-width: 13em)";
  const CLAUSE = "home-intro (min-width: 19em)";
  const inBox = rules.filter((rule) => rule.container);
  assert.deepEqual(
    inBox.map((rule) => ({ media: rule.media, container: rule.container, selectors: rule.selectors })),
    [
      { media: BELOW_DESKTOP, container: PHRASE, selectors: [`${LEAD} [data-keep="phrase"]`, `${MORE} [data-keep="phrase"]`] },
      { media: BELOW_DESKTOP, container: CLAUSE, selectors: [`${LEAD} [data-keep="clause"]`] },
      { media: DESKTOP, container: PHRASE, selectors: [`${DESKTOP_INTRO} [data-keep="phrase"]`] },
      { media: DESKTOP, container: CLAUSE, selectors: [`${DESKTOP_INTRO} [data-keep="clause"]`] },
    ],
    "a phrase is held together from 13 times the text size, the closing clause from 19 times: both wider than the group itself",
  );
  // Held as one box, not by "white-space: nowrap": Safari's engine lets a line that ends in a nowrap group run a
  // few pixels past its box at some widths, and a box wider than its line folds its own words instead of
  // leaving the page.
  for (const rule of inBox) assert.deepEqual(rule.declarations, ["display: inline-block !important"], "holding a group together, as one box, is all these rules do");
  // Never held together without that measure: on a box too narrow for it the words wrap as ordinary text.
  for (const rule of rules) {
    if (rule.container) continue;
    for (const selector of rule.selectors) assert.ok(!selector.includes("data-keep"), `a group is styled outside its box's measure: ${short(selector)}`);
  }

  // Phones: the first sentence's size follows the screen; the second stays at 14px.
  const sized = (media: string, selector: string) => rules.filter((rule) => rule.media === media && !rule.container && rule.selectors.includes(selector) && rule.declarations.some((d) => d.startsWith("font-size")));
  assert.deepEqual(sized(PHONE, LEAD).map((rule) => rule.declarations), [["font-size: clamp(11.5px, calc((100vw - 32px) / 25.5), 14px) !important"]], "phones: first sentence between 11.5px and 14px, following the screen's width");
  assert.ok(sized(PHONE, MORE).length === 1 && sized(PHONE, MORE)[0].declarations.includes("font-size: 0.875rem !important"), "phones: second sentence stays at 14px");

  // Benefits under the card.
  const LIST = `[data-mobile-d3] ${HOOK} > .homepage-hero${FIRST_STEP} #quote > [data-d2="journey"] [data-d2-benefits]`;
  const only = (media: string, selector: string, property: RegExp) => rules.filter((rule) => rule.media === media && rule.selectors.length === 1 && rule.selectors[0] === selector && rule.declarations.some((d) => property.test(d)));
  const [row] = only(PHONE, LIST, /^grid-template-columns/);
  assert.deepEqual(row?.declarations, ["left: -15px !important", "right: -15px !important", "grid-template-columns: minmax(0, 65fr) minmax(0, 64fr) minmax(0, 78fr) minmax(0, 72fr) !important"], "phones: the row is as wide as the card and each column's share follows its caption's longest line");
  const [caption] = only(PHONE, `${LIST} > li > span`, /^font-size/);
  // 6.69: between "Up to 60 mins" (6.52 times the text size in the site's font, which must fit on a line) and
  // "Fixed price, no" (6.86, which must not, or "meter" is left on a line of its own).
  assert.deepEqual(caption?.declarations, ["font-size: clamp(11px, calc((100vw - 48px) / 24.5), 12px) !important", "max-width: 6.69em !important"], "phones: captions of 12px (a little less under 342px), at most 6.69 times their text size wide");
  const [tabletCaption] = only(TABLET, `${LIST} > li > span`, /^font-size/);
  assert.deepEqual(tabletCaption?.declarations, ["font-size: 0.875rem !important", "text-wrap: balance !important"], "tablets: a caption on two lines splits them evenly");
  const [desktopBenefit] = rules.filter((rule) => rule.media === DESKTOP && rule.selectors.length === 1 && rule.selectors[0].endsWith("[data-desktop-benefits-list] > li strong"));
  assert.ok(desktopBenefit?.declarations.includes("text-wrap: balance !important"), "desktop: a benefit on two lines splits them evenly");
  // The suitcases label is one line on most phones because it is told not to wrap. "text-wrap: balance" would
  // also say "wrap", so the label gets the part that only says how to split lines it already has.
  const [label] = rules.filter((rule) => rule.selectors.some((s) => s.endsWith("[data-d2-stepper-label]")));
  assert.equal(label?.media, PHONE);
  assert.deepEqual(label?.declarations, ["text-wrap-style: balance !important"], "the label's lines are split evenly where it has two; where it has one, nothing changes");
  for (const rule of rules) {
    for (const declaration of rule.declarations) {
      if (!/^text-wrap\s*:/.test(declaration)) continue;
      for (const selector of rule.selectors) assert.ok(!/stepper-label|data-keep|\bh1\b|button|quick-pick/.test(selector), `"${declaration}" would let words wrap that are told to stay on one line: ${short(selector)}`);
    }
  }
  console.log(`OK  ${groupsIn(splitKeepGroups(intro, HOMEPAGE_INTRO_KEEP)).length} groups marked in the introduction without changing a word; each is held on one line only while its box is 13 (19) times the text size wide; captions and labels split two lines evenly`);
}

console.log("\n=== 10. Built site (when present) ===");
{
  const out = path.join(root, "out");
  if (!fs.existsSync(path.join(out, "index.html"))) {
    console.log("--  no built site here (out/); skipped");
  } else {
    const cssDir = path.join(out, "_next/static/css");
    // The rules' own stylesheet, wherever the build put it: the one that draws the home page's photograph.
    const built = fs.readdirSync(cssDir).filter((file) => file.endsWith(".css") && fs.readFileSync(path.join(cssDir, file), "utf8").includes(FRAMED_PHOTO));
    assert.ok(built.length >= 1, "a built stylesheet holds the white home page rules");
    const pages: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "_next") walk(full);
        } else if (entry.name.endsWith(".html")) pages.push(full);
      }
    };
    walk(out);
    const marked = pages.filter((page) => /<main[^>]*\sdata-home-white/.test(fs.readFileSync(page, "utf8"))).map((page) => path.relative(out, page));
    const linked = pages.filter((page) => built.some((file) => fs.readFileSync(page, "utf8").includes(`<link rel="stylesheet" href="/_next/static/css/${file}`))).map((page) => path.relative(out, page));
    const white = pages.filter((page) => /<main[^>]*\sdata-white-quote/.test(fs.readFileSync(page, "utf8"))).map((page) => path.relative(out, page));
    assert.deepEqual(marked, ["index.html"], "only the home page carries the hook");
    assert.deepEqual(linked.sort(), white.sort(), "exactly the white quote pages link the stylesheet, the home page among them");
    const grouped = pages.filter((page) => /data-keep="clause"/.test(fs.readFileSync(page, "utf8"))).map((page) => path.relative(out, page));
    assert.deepEqual(grouped, ["index.html"], "only the home page's introduction carries its hand-made word groups");
    // The home page's words, read without the markup, are the sentences as written.
    const home = fs.readFileSync(path.join(out, "index.html"), "utf8");
    const markupOf = (attribute: string) => {
      const open = new RegExp(`<span[^>]*\\s${attribute}(=""|=\"true\"|\\s|>)[^>]*>|<span ${attribute}>`).exec(home);
      assert.ok(open, `the built home page has ${attribute}`);
      let depth = 1;
      let at = open.index + open[0].length;
      const from = at;
      while (depth > 0) {
        const next = home.indexOf("<span", at);
        const close = home.indexOf("</span>", at);
        assert.ok(close >= 0, `${attribute} closes`);
        if (next >= 0 && next < close) {
          depth++;
          at = next + 5;
        } else {
          depth--;
          at = close + 7;
        }
      }
      return home.slice(from, at - 7);
    };
    const wordsOf = (attribute: string) => markupOf(attribute).replace(/<!--[\s\S]*?-->|<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").trim();
    const FIRST = "Pre-booked private transfers to Belfast International, George Best Belfast City and Dublin Airport, across Northern Ireland and Ireland.";
    const SECOND = "Whether you’re travelling to the airport, attending an event or planning a longer journey, you get your own vehicle and driver at a fixed price.";
    assert.equal(wordsOf("data-d3-intro-lead"), FIRST, "built page, phones and tablets: first sentence word for word");
    assert.equal(wordsOf("data-d3-intro-more"), SECOND, "built page, phones and tablets: second sentence word for word");
    assert.equal(wordsOf("data-intro-desktop"), FIRST, "built page, desktop: first sentence word for word");
    assert.equal(home.match(/data-keep="(phrase|clause)"/g)?.length, 18, "five groups in each copy of the first sentence and eight in the second");
    for (const attribute of ["data-d3-intro-lead", "data-d3-intro-more", "data-intro-desktop"]) {
      assert.doesNotMatch(markupOf(attribute), /<br\b|<wbr\b|&nbsp;|&#160;|\u00a0/, `${attribute}: no line breaks or non-breaking spaces written into the sentence`);
      assert.doesNotMatch(markupOf(attribute).replace(/<span data-keep="(?:phrase|clause)">|<\/span>|<!-- -->/g, ""), /</, `${attribute}: the groups are the only markup inside the sentence`);
      // Each group is one box on its line, so it begins and ends at a space (or at the sentence's or another group's edge), never against a letter.
      const plain = markupOf(attribute).replace(/<!-- -->/g, "").trim();
      assert.doesNotMatch(plain, /[^\s>]<span data-keep=|<\/span>[^\s<]|<span data-keep="(?:phrase|clause)">\s|\s<\/span>/, `${attribute}: every group begins and ends at a space or an edge`);
    }
    console.log(`OK  ${pages.length} built pages: the home page alone carries the hook, links ${built[0]} and marks the groups; its sentences read word for word as before`);
  }
}

console.log("\nAll white home page checks passed.");
