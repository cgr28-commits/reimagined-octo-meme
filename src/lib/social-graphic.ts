/**
 * Draws the branded post picture (1080 × 1350) on a canvas in the owner's own browser, so no image
 * service is needed. Navy #071C38, emerald #2FBF4A, Cormorant heading, Manrope text, white logo.
 */
import type { SocialGraphic } from "../../shared/social-centre";

export const GRAPHIC_W = 1080;
export const GRAPHIC_H = 1350;
const NAVY = "#071C38";
const EMERALD = "#2FBF4A";
const M = 84;

const cache = new Map<string, Promise<HTMLImageElement>>();
export function loadImage(src: string): Promise<HTMLImageElement> {
  let p = cache.get(src);
  if (!p) {
    p = new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("That picture couldn’t be loaded."));
      img.src = src;
    });
    p.catch(() => cache.delete(src));
    cache.set(src, p);
  }
  return p;
}

function family(variable: string, fallback: string): string {
  for (const el of [document.body, document.documentElement]) {
    const v = getComputedStyle(el).getPropertyValue(variable).trim();
    if (v) return `${v}, ${fallback}`;
  }
  return fallback;
}

function wrap(ctx: CanvasRenderingContext2D, text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (line && ctx.measureText(next).width > width) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

/** Largest size at which the text fits the width, the line count and the height. */
function fit(ctx: CanvasRenderingContext2D, text: string, font: (px: number) => string, sizes: number[], width: number, maxLines: number, leading: number, height = Infinity) {
  for (const px of sizes) {
    ctx.font = font(px);
    const lines = wrap(ctx, text, width);
    if (lines.length <= maxLines && lines.length * px * leading <= height && lines.every((l) => ctx.measureText(l).width <= width)) return { px, lines };
  }
  const px = sizes[sizes.length - 1];
  ctx.font = font(px);
  return { px, lines: wrap(ctx, text, width).slice(0, maxLines) };
}

export async function drawGraphic(canvas: HTMLCanvasElement, g: SocialGraphic, photo: { src: string; credit?: string; focusY?: number } | null): Promise<void> {
  const serif = family("--font-cormorant", "Georgia, serif");
  const sans = family("--font-manrope", "system-ui, sans-serif");
  await Promise.all([document.fonts.load(`700 100px ${serif}`), document.fonts.load(`600 40px ${sans}`), document.fonts.load(`700 40px ${sans}`)]).catch(() => undefined);
  const [logo, pic] = await Promise.all([loadImage("/logo-wide.svg"), photo ? loadImage(photo.src) : null]);

  // Drawn off-screen first, so a slower earlier drawing can't leave a half-finished picture behind.
  const off = document.createElement("canvas");
  off.width = GRAPHIC_W;
  off.height = GRAPHIC_H;
  const ctx = off.getContext("2d")!;
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = NAVY;
  ctx.fillRect(0, 0, GRAPHIC_W, GRAPHIC_H);

  const width = GRAPHIC_W - 2 * M;
  const rows = g.rows.slice(0, 4);
  const photoH = pic ? (rows.length >= 4 ? 470 : 560) : 0;
  if (pic) {
    const scale = Math.max(GRAPHIC_W / pic.naturalWidth, photoH / pic.naturalHeight);
    const sw = GRAPHIC_W / scale;
    const sh = photoH / scale;
    ctx.drawImage(pic, (pic.naturalWidth - sw) / 2, (pic.naturalHeight - sh) * (photo?.focusY ?? 0.5), sw, sh, 0, 0, GRAPHIC_W, photoH);
    if (photo?.credit) {
      ctx.font = `600 19px ${sans}`;
      const w = ctx.measureText(photo.credit).width;
      ctx.fillStyle = "rgba(7,28,56,.72)";
      ctx.fillRect(GRAPHIC_W - w - 28, photoH - 38, w + 28, 38);
      ctx.fillStyle = "#fff";
      ctx.fillText(photo.credit, GRAPHIC_W - w - 14, photoH - 13);
    }
    ctx.fillStyle = EMERALD;
    ctx.fillRect(0, photoH, GRAPHIC_W, 8);
  }

  const footerTop = GRAPHIC_H - 138;
  const rowPx = 37;
  ctx.font = `600 ${rowPx}px ${sans}`;
  const rowLines = rows.map((r) => wrap(ctx, r, width - 44).slice(0, 2));
  const rowsH = rowLines.reduce((h, l) => h + l.length * rowPx * 1.28 + 30, 0);
  const noteH = g.footnote ? 62 : 0;
  let y = photoH + (pic ? 84 : 150);
  if (g.kicker) {
    ctx.font = `700 33px ${sans}`;
    ctx.fillStyle = EMERALD;
    ctx.fillText(g.kicker, M, y);
    y += 26;
  }
  const room = footerTop - 34 - rowsH - noteH - y;
  const h = fit(ctx, g.heading, (px) => `700 ${px}px ${serif}`, pic ? [112, 100, 90, 80, 70, 60, 52] : [150, 132, 116, 100, 88, 76, 64], width, pic ? 3 : 4, 1, room);
  ctx.fillStyle = "#fff";
  for (const line of h.lines) {
    y += h.px * (line === h.lines[0] ? 0.86 : 1);
    ctx.fillText(line, M, y);
  }
  y += pic ? 44 : 78;
  rowLines.forEach((lines, i) => {
    if (i || !pic) {
      ctx.fillStyle = "rgba(255,255,255,.16)";
      ctx.fillRect(M, y - 8, width, 2);
    }
    ctx.fillStyle = EMERALD;
    ctx.beginPath();
    ctx.arc(M + 8, y + 34, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.font = `600 ${rowPx}px ${sans}`;
    lines.forEach((line, n) => ctx.fillText(line, M + 44, y + 47 + n * rowPx * 1.28));
    y += lines.length * rowPx * 1.28 + 30;
  });
  if (g.footnote) {
    const f = fit(ctx, g.footnote, (px) => `500 ${px}px ${sans}`, [25, 23, 21], width, 2, 1.3);
    ctx.fillStyle = "#C9D6E8";
    f.lines.forEach((line, n) => ctx.fillText(line, M, footerTop - 20 - (f.lines.length - 1 - n) * f.px * 1.3));
  }
  ctx.fillStyle = "rgba(255,255,255,.16)";
  ctx.fillRect(M, footerTop + 8, width, 2);
  const logoW = 360;
  const logoH = (logoW * (logo.naturalHeight || 177)) / (logo.naturalWidth || 1011);
  ctx.drawImage(logo, M, footerTop + 38, logoW, logoH);
  ctx.font = `600 28px ${sans}`;
  ctx.fillStyle = "#fff";
  ctx.textAlign = "right";
  ctx.fillText("myairporttaxini.co.uk", GRAPHIC_W - M, footerTop + 38 + logoH / 2 + 10);

  canvas.width = GRAPHIC_W;
  canvas.height = GRAPHIC_H;
  canvas.getContext("2d")!.drawImage(off, 0, 0);
}

/** Re-draws a chosen photo as a JPEG no wider than 1600px. This also removes its location data. */
export async function preparePhoto(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("That photo couldn’t be read. Try a JPEG or a screenshot of it."));
      i.src = url;
    });
    for (const [side, quality] of [[1600, 0.86], [1600, 0.74], [1280, 0.72], [1080, 0.66]]) {
      const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(img.naturalWidth * scale));
      c.height = Math.max(1, Math.round(img.naturalHeight * scale));
      c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
      const base64 = c.toDataURL("image/jpeg", quality).split(",")[1] ?? "";
      if (base64 && base64.length * 0.75 < 1_450_000) return base64;
    }
    throw new Error("That photo is too large. Try a smaller one.");
  } finally {
    URL.revokeObjectURL(url);
  }
}
