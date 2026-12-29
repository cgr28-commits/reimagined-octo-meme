/**
 * Regression guard: the desktop home page photograph (owner, 25 Dec 2026: "It should be desktop also").
 *
 * The home page shows Belfast International with Dublin Airport Terminal 2 on desktop. This check keeps that
 * picture wired to the home page and the two Belfast and Dublin Airport pages only, with a real file for every size the page asks for. It reads source files
 * and picture headers; when a built site is present (out/index.html) it also reads the built pages.
 *
 * 1. src/lib/homepage-desktop-hero.ts names the picture and its widths, 1920 included.
 * 2. Every width exists as AVIF, WebP and JPG, exactly that many pixels wide and 16:9. The master is 1920 x 1080.
 * 3. The home page hands that picture to HeroSlideshow, and so do the Belfast to Dublin Airport and Dublin Airport
 *    to Belfast pages (owner, 25 Dec 2026). No other page does.
 * 4. The shared default photograph, used by every page that passes none of its own, is unchanged.
 * 5. On desktop the picture comes only from the page's <picture>: no stylesheet draws it there. The one
 *    stylesheet that names it is the white home page's (src/app/home-white-canvas.css, #1386, 29 Dec 2026), which
 *    frames its smallest copy on phones and tablets, below the desktop layout. The older phone and tablet
 *    picture's files are still there: other pages show it.
 * 6. The picture is recorded in IMAGE-LICENSE.md, and the two scripts that make it are present and agree on the widths.
 * 7. The width hint (`sizes`): the photograph is taken as window-wide only from the width where the desktop layout
 *    shows it, so a tablet, which fetches it without showing it, is sent the smallest copy and no other, and a
 *    full-size monitor still gets the 1920 one. Pages that pass no hint keep "100vw".
 *
 * Run: npm run test:safe -- scripts/check-homepage-desktop-hero.ts
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { HOMEPAGE_DESKTOP_HERO } from "../src/lib/homepage-desktop-hero";
import { getLandingIdentity } from "../src/lib/landing-identity";

const root = join(__dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const failures: string[] = [];
const check = (ok: unknown, message: string) => {
  if (!ok) failures.push(message);
};
/** Source text with comments removed, so a rule is judged on code and not on a note about it. */
const code = (path: string) => read(path).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === "node_modules" || name === "archive") continue;
      walk(path, out);
    } else if (/\.(tsx|ts|css)$/.test(name)) {
      out.push(relative(root, path).split("\\").join("/"));
    }
  }
  return out;
}

/** Pixel size read from the file's own header: no image library, so the check runs anywhere the others do. */
function pixelSize(path: string): { width: number; height: number } | null {
  const data = readFileSync(path);
  if (data.length > 4 && data[0] === 0xff && data[1] === 0xd8) {
    // JPEG: the first start-of-frame segment carries height then width.
    let i = 2;
    while (i + 9 < data.length) {
      if (data[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = data[i + 1];
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) return { height: data.readUInt16BE(i + 5), width: data.readUInt16BE(i + 7) };
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      i += 2 + data.readUInt16BE(i + 2);
    }
    return null;
  }
  if (data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") {
    const kind = data.toString("latin1", 12, 16);
    if (kind === "VP8 ") return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
    if (kind === "VP8L") {
      const bits = data.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (kind === "VP8X") return { width: data.readUIntLE(24, 3) + 1, height: data.readUIntLE(27, 3) + 1 };
    return null;
  }
  if (data.toString("latin1", 4, 8) === "ftyp") {
    // AVIF: the image spatial extents box ("ispe") is 4 bytes of version and flags, then width and height.
    const at = data.indexOf("ispe", 0, "latin1");
    if (at < 0) return null;
    return { width: data.readUInt32BE(at + 8), height: data.readUInt32BE(at + 12) };
  }
  return null;
}

const { baseName, widths, sizes } = HOMEPAGE_DESKTOP_HERO;
/** The white home page (#1386): the only files, besides the pages themselves, that may name the picture (section 5). */
const WHITE_HOME_PAGE_FILES = ["src/app/home-white-canvas.css", "src/lib/homepage-hero-preload.ts"];

// 1. The picture and its widths.
check(baseName === "desktop-belfast-dublin-airports-dusk", `the desktop home page picture is now "${baseName}": this check and IMAGE-LICENSE.md describe desktop-belfast-dublin-airports-dusk`);
check(widths.length >= 2 && widths.every((w, i) => i === 0 || w > widths[i - 1]), `the widths must rise from smallest to largest: ${widths.join(", ")}`);
check((widths as readonly number[]).includes(1920), "the 1920 copy has gone: a full-size monitor would be shown the 1280 copy stretched");

// 2. A real file for every size and format, and the master.
for (const width of widths) {
  for (const ext of ["avif", "webp", "jpg"] as const) {
    const file = `public/images/hero/optimized/${baseName}-${width}.${ext}`;
    if (!existsSync(join(root, file))) {
      check(false, `${file} does not exist, but the home page asks for it`);
      continue;
    }
    const size = pixelSize(join(root, file));
    check(size, `${file}: its pixel size could not be read`);
    if (size) {
      check(size.width === width, `${file} is ${size.width} pixels wide, not ${width}: the browser would be told the wrong size`);
      check(Math.abs(size.width / size.height - 16 / 9) < 0.01, `${file} is ${size.width} x ${size.height}, not 16:9 like the picture box (1280 x 720)`);
    }
  }
}
{
  const master = `public/images/hero/${baseName}.jpg`;
  check(existsSync(join(root, master)), `${master} (the master the copies are made from) does not exist`);
  if (existsSync(join(root, master))) {
    const size = pixelSize(join(root, master));
    check(size && size.width === 1920 && size.height === 1080, `${master} is ${size?.width} x ${size?.height}, not 1920 x 1080`);
  }
}

// 3. The home page, airport index and two directional Dublin Airport pages use this photo; nothing else does.
{
  const home = code("src/app/page.tsx");
  check(/import \{ HOMEPAGE_DESKTOP_HERO \} from "@\/lib\/homepage-desktop-hero";/.test(home), "src/app/page.tsx no longer imports HOMEPAGE_DESKTOP_HERO");
  check(/<HeroSlideshow\b[^>]*\bheroBackground=\{HOMEPAGE_DESKTOP_HERO\}[^>]*\/>/.test(home), "the home page no longer hands HeroSlideshow its own desktop picture (heroBackground={HOMEPAGE_DESKTOP_HERO})");
  // Owner, 27 Dec 2026: main Airport Transfers page only uses the same phone/tablet and desktop photo.
  const hub = code("src/app/airports/page.tsx");
  check(/import \{ HOMEPAGE_DESKTOP_HERO \} from "@\/lib\/homepage-desktop-hero";/.test(hub), "airport hub must reuse the homepage desktop image constant");
  const hubHero = /<HeroSlideshow\b[^>]*\/>/.exec(hub)?.[0] ?? "";
  check(hubHero.includes("desktopRoomy") && hubHero.includes("heroBackground={HOMEPAGE_DESKTOP_HERO}") && hubHero.includes("heroBackgroundFrom={1200}"), "airport hub must show the shared phone/tablet photo and desktop-only responsive picture");
  check(hubHero.includes('heading="Airport transfers"') && hubHero.includes("airportQuickPicks"), "airport hub must keep its own heading and airport quick-picks");
  check(hub.includes("HOMEPAGE_PHONE_HERO_PRELOAD.href") && hub.includes("HOMEPAGE_PHONE_HERO_PRELOAD.media"), "airport hub must preload the same phone image only on phones");
  // The white home page (#1386) frames the smallest copy on phones and tablets: its stylesheet and its phone
  // preload name that one file, and section 5 holds them to it.
  const others = walk(join(root, "src")).filter((file) => file !== "src/app/page.tsx" && file !== "src/app/airports/page.tsx" && file !== "src/lib/homepage-desktop-hero.ts" && file !== "src/lib/landing-identity.ts" && !WHITE_HOME_PAGE_FILES.includes(file));
  // Two uses in landing-identity.ts, one in each of those two pages' entries.
  const identity = code("src/lib/landing-identity.ts");
  check(identity.split("heroBackground: HOMEPAGE_DESKTOP_HERO").length === 3 && !identity.includes(baseName), "landing-identity.ts must give the home page's desktop picture to exactly two pages, by its shared name");
  for (const slug of ["belfast-to-dublin-airport", "dublin-airport-to-belfast"]) {
    check(getLandingIdentity(slug)?.heroBackground === HOMEPAGE_DESKTOP_HERO, `${slug} no longer shows the home page's desktop picture`);
  }
  for (const file of others) {
    const text = code(file);
    check(!text.includes("HOMEPAGE_DESKTOP_HERO") && !text.includes(baseName), `${file} uses the home page's desktop picture: it is for the home page, airport hub and the two Belfast and Dublin Airport pages only`);
  }
}

// 4. The shared default is unchanged, and still has its files.
{
  const hero = read("src/components/HeroSlideshow.tsx");
  check(/baseName=\{heroBackground\?\.baseName \?\? "belfast-international-homepage"\}/.test(hero), "HeroSlideshow's default photograph has changed: every page that passes none of its own would change with it");
  check(/widths=\{heroBackground\?\.widths \?\? \[960, 1280\]\}/.test(hero), "HeroSlideshow's default widths have changed");
  check(/heroBackgroundFrom = 768,/.test(hero) && /loadFromMinWidth=\{photoAllViewports \? undefined : heroBackgroundFrom\}/.test(hero) && !/heroBackgroundFrom/.test(read("src/app/page.tsx")), "HeroSlideshow no longer loads the photograph from 768px up: section 7 of this check assumes it does");
  for (const width of [960, 1280]) {
    for (const ext of ["avif", "webp", "jpg"]) {
      const file = `public/images/hero/optimized/belfast-international-homepage-${width}.${ext}`;
      check(existsSync(join(root, file)), `${file} has gone: other pages still use the shared default photograph`);
    }
  }
}

// 5. On desktop, only from the page's <picture>. Separate from the older phone and tablet picture.
{
  for (const file of walk(join(root, "src")).filter((f) => f.endsWith(".css") && !WHITE_HOME_PAGE_FILES.includes(f))) {
    check(!read(file).includes(baseName), `${file} draws the desktop picture: on desktop it comes only from the page's <picture>`);
  }
  // The white home page's two files: the smallest copy only, and never at desktop widths.
  const smallest = `${baseName}-${widths[0]}.`;
  for (const file of WHITE_HOME_PAGE_FILES) {
    const text = code(file);
    const named = text.split(baseName).length - 1;
    check(named > 0 && named === text.split(smallest).length - 1, `${file} names a copy of the desktop picture other than the smallest (${smallest}*): phones and tablets must not download a bigger one`);
    check(!text.includes("HOMEPAGE_DESKTOP_HERO"), `${file} uses HOMEPAGE_DESKTOP_HERO: the desktop picture is handed to the hero by the page, not from here`);
  }
  {
    const sheet = code("src/app/home-white-canvas.css");
    // Split into its top-level @media blocks; every block that draws the picture must end below the desktop layout.
    const blocks = sheet.split(/^(?=@media\b)/m).filter((block) => block.includes(baseName));
    check(blocks.length > 0, "home-white-canvas.css no longer draws the framed photograph");
    for (const block of blocks) {
      const query = /^@media\s*([^{]+)\{/.exec(block)?.[1].trim() ?? "";
      const upTo = Number(/\(max-width:\s*([\d.]+)px\)/.exec(query)?.[1]);
      check(upTo > 0 && upTo < 1200, `home-white-canvas.css draws the desktop picture inside "@media ${query}": it may only do so below 1200px, where the page's <picture> is not shown`);
    }
  }
  for (const ext of ["avif", "webp", "jpg"]) {
    const file = `public/images/hero/mobile-belfast-dublin-airports-dusk.${ext}`;
    check(existsSync(join(root, file)), `${file} (the phone and tablet picture) has gone`);
  }
}

// 6. Recorded, and reproducible.
{
  check(read("public/images/hero/IMAGE-LICENSE.md").includes(`${baseName}.jpg`), "IMAGE-LICENSE.md no longer records the desktop home page picture");
  check(existsSync(join(root, "scripts/create-desktop-home-hero.py")), "scripts/create-desktop-home-hero.py (how the picture is made) has gone");
  const optimise = existsSync(join(root, "scripts/optimize-homepage-desktop-hero.mjs")) ? read("scripts/optimize-homepage-desktop-hero.mjs") : "";
  check(optimise, "scripts/optimize-homepage-desktop-hero.mjs (how the copies are made) has gone");
  const made = /const widths = \[([^\]]+)\];/.exec(optimise)?.[1].split(",").map((w) => Number(w.trim()));
  check(made && made.join() === widths.join(), `optimize-homepage-desktop-hero.mjs makes ${made?.join(", ") ?? "no widths"}, but the page asks for ${widths.join(", ")}`);
}

// 7. The width hint.
/** The file a browser takes: the smallest copy at least as wide as the drawn width times the screen's pixel ratio. */
function chosen(windowWidth: number, pixelRatio: number, desktopFrom: number, belowWidth: number): number {
  const needed = (windowWidth >= desktopFrom ? windowWidth : belowWidth) * pixelRatio;
  return (widths as readonly number[]).find((w) => w >= needed) ?? widths[widths.length - 1];
}
{
  const hint = /^\(min-width: (\d+)px\) 100vw, (\d+)px$/.exec(sizes);
  check(hint, `the width hint is "${sizes}": this check reads "(min-width: <desktop>px) 100vw, <tablet>px"`);
  const hero = read("src/components/HeroSlideshow.tsx");
  const picture = read("src/components/OptimizedHeroPicture.tsx");
  check(/sizes=\{heroBackground\?\.sizes\}/.test(hero), "HeroSlideshow no longer passes the page's width hint to the photograph");
  check(/\bsizes = "100vw",/.test(picture), "OptimizedHeroPicture's default width hint is no longer \"100vw\": every other hero would choose its file differently");
  check((picture.match(/sizes=\{sizes\}/g) ?? []).length === 3 && /\{ srcSet: set\("jpg"\), sizes \}/.test(picture), "OptimizedHeroPicture no longer gives the same width hint to every source");
  if (hint) {
    const desktopFrom = Number(hint[1]);
    const belowWidth = Number(hint[2]);
    // Where the desktop layout switches the photograph on, and where the phone and tablet design ends.
    const desktopSheet = code("src/app/desktop-home-twocolumn.css");
    const shownFrom = Number(/@media \(min-width: (\d+)px\)[\s\S]*?\.homepage-hero-media \{\s*display: block !important;/.exec(desktopSheet)?.[1]);
    check(shownFrom === desktopFrom, `the desktop layout shows the photograph from ${shownFrom}px, but the width hint treats it as window-wide from ${desktopFrom}px`);
    check(read("src/app/layout.tsx").includes(`matchMedia("(max-width: ${desktopFrom - 0.02}px)")`), `the phone and tablet design no longer ends just below ${desktopFrom}px (src/app/layout.tsx)`);
    check(
      new RegExp(`@media \\(max-width: ${String(desktopFrom - 0.02).replace(".", "\\.")}px\\) \\{\\s*html\\[data-mobile-d3\\] \\.homepage-hero-media \\{ display: none !important; \\}`).test(code("src/app/globals.css")),
      `tablets below ${desktopFrom}px no longer hide the desktop photograph (globals.css): the small width hint assumes they do`,
    );
    // Tablets fetch it without showing it: the smallest copy and no other, at any width and any pixel ratio up to 3.
    for (const pixelRatio of [1, 1.5, 2, 3]) {
      for (let windowWidth = 768; windowWidth < desktopFrom; windowWidth += 1) {
        const file = chosen(windowWidth, pixelRatio, desktopFrom, belowWidth);
        if (file !== widths[0]) {
          check(false, `a ${windowWidth}px tablet at pixel ratio ${pixelRatio} would download the ${file} copy of a picture it does not show, not the smallest (${widths[0]})`);
          break;
        }
      }
    }
    // Desktop: sharp where it is shown, and no bigger a file than the screen needs.
    check(chosen(1920, 1, desktopFrom, belowWidth) === 1920, `a 1920px monitor would get the ${chosen(1920, 1, desktopFrom, belowWidth)} copy, not the 1920 one`);
    check(chosen(2560, 1, desktopFrom, belowWidth) === 1920 && chosen(1440, 2, desktopFrom, belowWidth) === 1920, "the largest screens no longer get the 1920 copy");
    check(chosen(1280, 1, desktopFrom, belowWidth) === 1280, `a 1280px laptop would get the ${chosen(1280, 1, desktopFrom, belowWidth)} copy, not the 1280 one`);
    for (const windowWidth of [1366, 1440, 1536]) {
      check(chosen(windowWidth, 1, desktopFrom, belowWidth) < 1920, `a ${windowWidth}px laptop would be sent the 1920 copy: an in-between copy (1600) is meant to serve it`);
    }
    for (let windowWidth = desktopFrom; windowWidth <= 1920; windowWidth += 1) {
      if (chosen(windowWidth, 1, desktopFrom, belowWidth) < windowWidth) {
        check(false, `a ${windowWidth}px screen would be shown a stretched ${chosen(windowWidth, 1, desktopFrom, belowWidth)} copy`);
        break;
      }
    }
  }
}

// Built site, when there is one: the home page's hero asks for the desktop files; another page keeps the default.
const builtHome = join(root, "out/index.html");
if (existsSync(builtHome)) {
  const html = readFileSync(builtHome, "utf8");
  const picture = /<picture>(?:(?!<\/picture>)[\s\S])*homepage-hero-photo(?:(?!<\/picture>)[\s\S])*<\/picture>/.exec(html)?.[0] ?? "";
  check(picture, "built home page: the hero <picture> was not found");
  for (const width of widths) {
    for (const ext of ["avif", "webp", "jpg"]) {
      check(picture.includes(`/images/hero/optimized/${baseName}-${width}.${ext} ${width}w`), `built home page: the hero does not offer ${baseName}-${width}.${ext}`);
    }
  }
  check(!picture.includes("belfast-international-homepage"), "built home page: the hero still offers the shared default photograph");
  check((picture.match(/media="\(min-width: 768px\)"/g) ?? []).length === 3, "built home page: the hero photograph must still load only from 768px up (three sources)");
  check(picture.split(`sizes="${sizes}"`).length - 1 === 3 && !picture.includes('sizes="100vw"'), `built home page: the three sources must carry the width hint "${sizes}"`);
  const builtHub = join(root, "out/airports/index.html");
  if (existsSync(builtHub)) {
    const html = readFileSync(builtHub, "utf8");
    const hubPicture = /<picture>(?:(?!<\/picture>)[\s\S])*homepage-hero-photo(?:(?!<\/picture>)[\s\S])*<\/picture>/.exec(html)?.[0] ?? "";
    for (const width of widths) {
      for (const ext of ["avif", "webp", "jpg"]) {
        check(hubPicture.includes(`/images/hero/optimized/${baseName}-${width}.${ext} ${width}w`), `built airport hub: missing responsive ${width}.${ext}`);
      }
    }
    check((hubPicture.match(/media="\(min-width: 1200px\)"/g) ?? []).length === 3, "built airport hub: desktop photo must not download on phone or tablet");
    check(hubPicture.split(`sizes="${sizes}"`).length - 1 === 3, "built airport hub: desktop responsive width hint missing");
  }
  const other = join(root, "out/long-distance-transfers/index.html");
  if (existsSync(other)) {
    const otherHtml = readFileSync(other, "utf8");
    check(otherHtml.includes("belfast-international-homepage-1280.avif") && !otherHtml.includes(baseName), "built long-distance page: it no longer shows the shared default photograph");
    const otherPicture = /<picture>(?:(?!<\/picture>)[\s\S])*homepage-hero-photo(?:(?!<\/picture>)[\s\S])*<\/picture>/.exec(otherHtml)?.[0] ?? "";
    check(otherPicture.split('sizes="100vw"').length - 1 === 3, 'built long-distance page: its hero photograph no longer has the "100vw" width hint on its three sources');
  }
}

if (failures.length) {
  console.error(`Homepage desktop hero check failed (${failures.length}):`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(`Homepage desktop hero check passed: ${baseName} at ${widths.join(", ")} pixels, width hint "${sizes}", home page, airport hub and the two Dublin Airport pages${existsSync(builtHome) ? ", built pages included" : ""}.`);
