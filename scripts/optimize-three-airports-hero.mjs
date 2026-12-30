/**
 * Make the web copies of the three-airport picture (the home page's, THREE_AIRPORTS_HERO in src/lib/homepage-desktop-hero.ts).
 * Run: node scripts/optimize-three-airports-hero.mjs
 *
 * Reads  public/images/hero/desktop-three-airports-dusk.jpg  (the 1920 x 1080 master, made by
 *        scripts/create-three-airports-hero.py)
 * Writes public/images/hero/optimized/desktop-three-airports-dusk-{960,1280,1600,1920}.{avif,webp,jpg}
 *
 * The widths match src/lib/homepage-desktop-hero.ts, and the quality settings are the ones
 * scripts/optimize-hero-images.mjs uses for every other hero photograph.
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const base = "desktop-three-airports-dusk";
const source = join(root, "public/images/hero", `${base}.jpg`);
const outDir = join(root, "public/images/hero/optimized");
const widths = [960, 1280, 1600, 1920];

mkdirSync(outDir, { recursive: true });

for (const width of widths) {
  const pipeline = sharp(source).rotate().resize({ width, withoutEnlargement: true, fit: "inside" });
  await pipeline.clone().avif({ quality: 55, effort: 4 }).toFile(join(outDir, `${base}-${width}.avif`));
  await pipeline.clone().webp({ quality: 72 }).toFile(join(outDir, `${base}-${width}.webp`));
  await pipeline.clone().jpeg({ quality: 78, mozjpeg: true }).toFile(join(outDir, `${base}-${width}.jpg`));
  console.log(`Wrote ${base}-${width}.{avif,webp,jpg}`);
}
