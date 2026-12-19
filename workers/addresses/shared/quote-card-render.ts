/**
 * A small drawing surface for the WhatsApp quotation picture.
 *
 * It runs inside the Worker with nothing fetched at run time: no web fonts, no image service, no
 * browser. Shapes and Manrope glyph outlines (shared/quote-card-font.ts) are filled with exact
 * area coverage, so text is properly anti-aliased, and the result is written as a PNG using the
 * platform's own deflate. One 1200 x 628 picture takes a few tens of milliseconds.
 */
import { QUOTE_CARD_FONT } from "./quote-card-font";

export type QuoteCardColor = readonly [number, number, number];
export type QuoteCardWeight = 600 | 800;
/** A closed outline: x0, y0, x1, y1, ... in pixels. */
export type QuoteCardContour = number[];

export function quoteCardColor(hex: string): QuoteCardColor {
  const value = parseInt(hex.replace("#", ""), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

const CURVE_STEPS = 8;
const glyphCache = new Map<string, { advance: number; contours: QuoteCardContour[] }>();

/** A glyph's outline as straight segments, in font units (y up). Unknown characters draw as "?". */
function glyphOutline(weight: QuoteCardWeight, ch: string): { advance: number; contours: QuoteCardContour[] } {
  const key = `${weight}:${ch}`;
  const cached = glyphCache.get(key);
  if (cached) return cached;
  const font = QUOTE_CARD_FONT[weight];
  const entry = font.glyphs[ch] ?? font.glyphs["?"] ?? [font.unitsPerEm / 2, ""];
  const contours: QuoteCardContour[] = [];
  let current: QuoteCardContour = [];
  let px = 0;
  let py = 0;
  for (const match of entry[1].matchAll(/([MLQCZ])([^MLQCZ]*)/g)) {
    const a = match[2] ? match[2].split(",").map(Number) : [];
    if (match[1] === "M") {
      current = [a[0]!, a[1]!];
      contours.push(current);
      px = a[0]!;
      py = a[1]!;
    } else if (match[1] === "L") {
      current.push(a[0]!, a[1]!);
      px = a[0]!;
      py = a[1]!;
    } else if (match[1] === "Q") {
      for (let i = 1; i <= CURVE_STEPS; i++) {
        const t = i / CURVE_STEPS;
        const u = 1 - t;
        current.push(u * u * px + 2 * u * t * a[0]! + t * t * a[2]!, u * u * py + 2 * u * t * a[1]! + t * t * a[3]!);
      }
      px = a[2]!;
      py = a[3]!;
    } else if (match[1] === "C") {
      for (let i = 1; i <= CURVE_STEPS; i++) {
        const t = i / CURVE_STEPS;
        const u = 1 - t;
        current.push(
          u * u * u * px + 3 * u * u * t * a[0]! + 3 * u * t * t * a[2]! + t * t * t * a[4]!,
          u * u * u * py + 3 * u * u * t * a[1]! + 3 * u * t * t * a[3]! + t * t * t * a[5]!,
        );
      }
      px = a[4]!;
      py = a[5]!;
    }
  }
  const outline = { advance: entry[0], contours };
  glyphCache.set(key, outline);
  return outline;
}

/** Width of a line of text in pixels, with kerning. */
export function measureQuoteCardText(text: string, weight: QuoteCardWeight, size: number, letterSpacing = 0): number {
  const font = QUOTE_CARD_FONT[weight];
  const scale = size / font.unitsPerEm;
  let width = 0;
  let previous = "";
  let count = 0;
  for (const ch of text) {
    if (previous) width += (font.kern[previous + ch] ?? 0) * scale;
    width += glyphOutline(weight, ch).advance * scale;
    previous = ch;
    count += 1;
  }
  return width + Math.max(0, count - 1) * letterSpacing;
}

/** The longest beginning of `text` that fits `maxWidth`, ending in an ellipsis when it was cut. */
export function ellipsizeQuoteCardText(text: string, weight: QuoteCardWeight, size: number, maxWidth: number): string {
  if (measureQuoteCardText(text, weight, size) <= maxWidth) return text;
  const chars = [...text];
  while (chars.length > 1) {
    chars.pop();
    const candidate = `${chars.join("").replace(/[\s,·–-]+$/u, "")}…`;
    if (measureQuoteCardText(candidate, weight, size) <= maxWidth) return candidate;
  }
  return "…";
}

/** Corner points of a rounded rectangle, clockwise. */
export function roundedRectContour(x: number, y: number, w: number, h: number, radius: number): QuoteCardContour {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  if (r === 0) return [x, y, x + w, y, x + w, y + h, x, y + h];
  const out: QuoteCardContour = [];
  const corners: [number, number, number][] = [
    [x + w - r, y + r, -Math.PI / 2],
    [x + w - r, y + h - r, 0],
    [x + r, y + h - r, Math.PI / 2],
    [x + r, y + r, Math.PI],
  ];
  for (const [cx, cy, start] of corners) {
    for (let i = 0; i <= 8; i++) {
      const angle = start + (i / 8) * (Math.PI / 2);
      out.push(cx + r * Math.cos(angle), cy + r * Math.sin(angle));
    }
  }
  return out;
}

/** Signed-area accumulation of one edge (after font-rs). `acc` is w * h, coordinates are local. */
function accumulateLine(acc: Float32Array, w: number, h: number, ax: number, ay: number, bx: number, by: number): void {
  if (ay === by) return;
  let dir = 1;
  if (ay > by) {
    dir = -1;
    [ax, ay, bx, by] = [bx, by, ax, ay];
  }
  const dxdy = (bx - ax) / (by - ay);
  let x = ax;
  if (ay < 0) x -= ay * dxdy;
  const yStart = Math.max(0, Math.floor(ay));
  const yEnd = Math.min(h, Math.ceil(by));
  for (let y = yStart; y < yEnd; y++) {
    const row = y * w;
    const dy = Math.min(y + 1, by) - Math.max(y, ay);
    const xNext = x + dxdy * dy;
    const d = dy * dir;
    const x0 = x < xNext ? x : xNext;
    const x1 = x < xNext ? xNext : x;
    const x0Floor = Math.floor(x0);
    const x1Ceil = Math.ceil(x1);
    if (x1Ceil <= x0Floor + 1) {
      const xmf = 0.5 * (x + xNext) - x0Floor;
      acc[row + x0Floor] += d - d * xmf;
      acc[row + x0Floor + 1] += d * xmf;
    } else {
      const s = 1 / (x1 - x0);
      const x0f = x0 - x0Floor;
      const a0 = 0.5 * s * (1 - x0f) * (1 - x0f);
      const x1f = x1 - x1Ceil + 1;
      const am = 0.5 * s * x1f * x1f;
      acc[row + x0Floor] += d * a0;
      if (x1Ceil === x0Floor + 2) {
        acc[row + x0Floor + 1] += d * (1 - a0 - am);
      } else {
        const a1 = s * (1.5 - x0f);
        acc[row + x0Floor + 1] += d * (a1 - a0);
        for (let xi = x0Floor + 2; xi < x1Ceil - 1; xi++) acc[row + xi] += d * s;
        const a2 = a1 + (x1Ceil - x0Floor - 3) * s;
        acc[row + x1Ceil - 1] += d * (1 - a2 - am);
      }
      acc[row + x1Ceil] += d * am;
    }
    x = xNext;
  }
}

export class QuoteCardCanvas {
  /** RGB, three bytes a pixel. */
  readonly data: Uint8Array;

  constructor(
    readonly width: number,
    readonly height: number,
    background: QuoteCardColor,
  ) {
    this.data = new Uint8Array(width * height * 3);
    this.fillRect(0, 0, width, height, background);
  }

  fillRect(x: number, y: number, w: number, h: number, color: QuoteCardColor): void {
    const x0 = Math.max(0, Math.round(x));
    const y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(this.width, Math.round(x + w));
    const y1 = Math.min(this.height, Math.round(y + h));
    for (let py = y0; py < y1; py++) {
      let p = (py * this.width + x0) * 3;
      for (let px = x0; px < x1; px++) {
        this.data[p++] = color[0];
        this.data[p++] = color[1];
        this.data[p++] = color[2];
      }
    }
  }

  /** Fills closed outlines with anti-aliasing. `evenOdd` suits traced artwork such as the logo. */
  fill(contours: QuoteCardContour[], color: QuoteCardColor, options: { evenOdd?: boolean; opacity?: number } = {}): void {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const contour of contours) {
      for (let i = 0; i + 1 < contour.length; i += 2) {
        const cx = contour[i]!;
        const cy = contour[i + 1]!;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
      }
    }
    if (!Number.isFinite(minX)) return;
    const ox = Math.floor(minX) - 1;
    const oy = Math.floor(minY) - 1;
    const w = Math.ceil(maxX) - ox + 3;
    const h = Math.ceil(maxY) - oy + 2;
    const acc = new Float32Array(w * h + 4);
    for (const contour of contours) {
      const n = contour.length;
      if (n < 6) continue;
      for (let i = 0; i < n; i += 2) {
        const j = (i + 2) % n;
        accumulateLine(acc, w, h, contour[i]! - ox, contour[i + 1]! - oy, contour[j]! - ox, contour[j + 1]! - oy);
      }
    }
    const opacity = options.opacity ?? 1;
    const data = this.data;
    for (let y = 0; y < h; y++) {
      const cy = y + oy;
      if (cy < 0 || cy >= this.height) continue;
      let sum = 0;
      const row = y * w;
      for (let x = 0; x < w; x++) {
        sum += acc[row + x]!;
        let coverage = Math.abs(sum);
        if (options.evenOdd) {
          coverage %= 2;
          if (coverage > 1) coverage = 2 - coverage;
        } else if (coverage > 1) {
          coverage = 1;
        }
        if (coverage < 0.004) continue;
        const cx = x + ox;
        if (cx < 0 || cx >= this.width) continue;
        const alpha = coverage * opacity;
        const p = (cy * this.width + cx) * 3;
        data[p] = Math.round(data[p]! + (color[0] - data[p]!) * alpha);
        data[p + 1] = Math.round(data[p + 1]! + (color[1] - data[p + 1]!) * alpha);
        data[p + 2] = Math.round(data[p + 2]! + (color[2] - data[p + 2]!) * alpha);
      }
    }
  }

  /** Draws one line of text. `x` is the left edge, the right edge or the centre, by `align`. Returns its width. */
  text(
    text: string,
    x: number,
    baseline: number,
    options: { weight: QuoteCardWeight; size: number; color: QuoteCardColor; align?: "left" | "right" | "center"; letterSpacing?: number; opacity?: number },
  ): number {
    const font = QUOTE_CARD_FONT[options.weight];
    const scale = options.size / font.unitsPerEm;
    const spacing = options.letterSpacing ?? 0;
    const width = measureQuoteCardText(text, options.weight, options.size, spacing);
    let pen = options.align === "right" ? x - width : options.align === "center" ? x - width / 2 : x;
    const contours: QuoteCardContour[] = [];
    let previous = "";
    for (const ch of text) {
      if (previous) pen += (font.kern[previous + ch] ?? 0) * scale;
      const glyph = glyphOutline(options.weight, ch);
      for (const source of glyph.contours) {
        const placed: QuoteCardContour = new Array<number>(source.length);
        for (let i = 0; i < source.length; i += 2) {
          placed[i] = pen + source[i]! * scale;
          placed[i + 1] = baseline - source[i + 1]! * scale;
        }
        contours.push(placed);
      }
      pen += glyph.advance * scale + spacing;
      previous = ch;
    }
    this.fill(contours, options.color, { opacity: options.opacity });
    return width;
  }

  async toPng(): Promise<Uint8Array> {
    const stride = this.width * 3 + 1;
    const raw = new Uint8Array(stride * this.height);
    for (let y = 0; y < this.height; y++) {
      raw.set(this.data.subarray(y * this.width * 3, (y + 1) * this.width * 3), y * stride + 1);
    }
    const header = new Uint8Array(13);
    const view = new DataView(header.buffer);
    view.setUint32(0, this.width);
    view.setUint32(4, this.height);
    header[8] = 8; // bit depth
    header[9] = 2; // truecolour
    const compressed = await zlibDeflate(raw);
    return concatBytes([PNG_SIGNATURE, pngChunk("IHDR", header), pngChunk("IDAT", compressed), pngChunk("IEND", new Uint8Array(0))]);
  }
}

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

async function zlibDeflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as unknown as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

let crcTable: Uint32Array | null = null;
function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
