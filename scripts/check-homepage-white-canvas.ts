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
 *   7. In a built site, when one is present: one page carries the hook and links the stylesheet.
 *
 * Styling only. What the browser draws is covered by scripts/check-homepage-white-canvas-browser.mjs.
 * Run: npm run test:safe -- scripts/check-homepage-white-canvas.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

const STYLESHEET = "src/app/home-white-canvas.css";
const HOME_PAGE = "src/app/page.tsx";
const HOOK = "main[data-home-white]";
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

type Rule = { media: string; selectors: string[]; declarations: string[] };

const PHONE = "(max-width: 767.98px)";
const TABLET = "(min-width: 768px) and (max-width: 1199.98px)";
const BELOW_DESKTOP = "(max-width: 1199.98px)";
const DESKTOP = "(min-width: 1200px)";

const rules: Rule[] = [];
const mediaBlocks = blocks(css);
for (const media of mediaBlocks) {
  assert.match(media.prelude, /^@media /, `top level holds screen-size blocks only, found "${media.prelude.slice(0, 60)}"`);
  const layers = blocks(media.body);
  assert.equal(layers.length, 1, `${media.prelude}: one layer inside`);
  assert.equal(layers[0].prelude, "@layer brand-override", `${media.prelude}: rules sit in the brand-override layer`);
  for (const rule of blocks(layers[0].body)) {
    assert.doesNotMatch(rule.prelude, /^@/, `no nested at-rules: ${rule.prelude.slice(0, 60)}`);
    assert.doesNotMatch(rule.body, /\{/, `no nested rules: ${rule.prelude.slice(0, 60)}`);
    rules.push({
      media: media.prelude.replace(/^@media\s+/, "").replace(/\s+/g, " "),
      selectors: splitOutside(rule.prelude, ","),
      declarations: splitOutside(rule.body, ";"),
    });
  }
}
const selectors = rules.flatMap((rule) => rule.selectors.map((selector) => ({ media: rule.media, selector })));
const short = (selector: string) => (selector.length > 110 ? `${selector.slice(0, 110)}…` : selector);

console.log("=== 1. Home page only ===");
{
  const home = read(HOME_PAGE);
  assert.match(home, /^import "\.\/home-white-canvas\.css";$/m, "the home page imports the stylesheet");
  assert.match(home, /<main className="overflow-x-clip" data-home-white="">/, "the home page's <main> carries the hook");
  assert.equal(home.match(/data-home-white=/g)?.length, 1, "the hook is set once");

  const elsewhere: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (/\.(tsx?|jsx?|mjs|css)$/.test(entry.name) && rel !== HOME_PAGE && rel !== STYLESHEET) {
        const text = read(rel);
        // Setting the hook or loading the stylesheet. A comment that only names the file is fine.
        if (/data-home-white\s*[=:]|["']data-home-white["']|dataHomeWhite|import\s+["'][^"']*home-white-canvas\.css["']|@import[^;]*home-white-canvas/.test(text)) elsewhere.push(rel);
      }
    }
  };
  walk("src");
  assert.deepEqual(elsewhere, [], "no other page or component sets the hook or loads the stylesheet");
  assert.doesNotMatch(read("src/app/layout.tsx"), /home-white-canvas/, "the site-wide layout does not load it");
  console.log("OK  src/app/page.tsx alone loads the stylesheet and sets data-home-white on <main>");
}

console.log("\n=== 2. Every rule: from the hook, first step only, right screen sizes ===");
{
  assert.deepEqual(
    [...new Set(rules.map((rule) => rule.media))].sort(),
    [BELOW_DESKTOP, DESKTOP, PHONE, TABLET].sort(),
    "phones, tablets, both together, and desktop from 1200px: the site's existing breakpoints",
  );
  for (const { media, selector } of selectors) {
    assert.ok(selector.includes(HOOK), `starts from the home page hook: ${short(selector)}`);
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
  assert.deepEqual(size[0].declarations, ["font-size: clamp(12.5px, 3.6vw, 14px) !important"], "between 12.5px and today's 14px, and nothing else");
  // An iPhone zooms into a box whose own text is under 16px: only the hint may be smaller.
  for (const rule of rules) {
    if (!rule.declarations.some((d) => d.startsWith("font-size"))) continue;
    for (const selector of rule.selectors) {
      assert.ok(!/(#pickup|#dropoff|\binput|\bselect|\btextarea)[^ ]*$/.test(selector) || selector.endsWith("::placeholder"), `sets the text size of a box people type in, which makes iPhones zoom: ${short(selector)}`);
    }
  }
  console.log("OK  hints get the clear button's room when the box is empty and step down to 12.5px at most; no typing box has its text size changed");
}

console.log("\n=== 7. Built site (when present) ===");
{
  const out = path.join(root, "out");
  if (!fs.existsSync(path.join(out, "index.html"))) {
    console.log("--  no built site here (out/); skipped");
  } else {
    const cssDir = path.join(out, "_next/static/css");
    const built = fs.readdirSync(cssDir).filter((file) => file.endsWith(".css") && fs.readFileSync(path.join(cssDir, file), "utf8").includes("data-home-white"));
    assert.equal(built.length, 1, `one built stylesheet holds the white home page rules, found ${built.length}`);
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
    const linked = pages.filter((page) => fs.readFileSync(page, "utf8").includes(`<link rel="stylesheet" href="/_next/static/css/${built[0]}`)).map((page) => path.relative(out, page));
    assert.deepEqual(marked, ["index.html"], "only the home page carries the hook");
    assert.deepEqual(linked, ["index.html"], "only the home page links the stylesheet");
    console.log(`OK  ${pages.length} built pages: the home page alone carries the hook and links ${built[0]}`);
  }
}

console.log("\nAll white home page checks passed.");
