/**
 * Small text-only PDF writer (A4, Helvetica) for evidence reports. No dependency, so the same code
 * runs in the Worker and in tests. Wraps text, breaks pages and numbers them.
 */
const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 46;

// Helvetica / Helvetica-Bold widths (per 1000) for characters 32–126; anything else uses 556.
const REGULAR = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
const BOLD = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584];

const WIN_ANSI: Record<string, number> = { "€": 0x80, "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97, "…": 0x85 };

/** WinAnsi bytes as a string of char codes ≤ 255. Arrows become "to"; unsupported accents lose the accent. */
function encode(value: string): string {
  let out = "";
  for (const ch of value.replace(/\s*→\s*/g, " to ").replace(/[\t ]/g, " ")) {
    const code = ch.codePointAt(0)!;
    if (WIN_ANSI[ch]) out += String.fromCharCode(WIN_ANSI[ch]);
    else if ((code >= 32 && code <= 126) || (code >= 161 && code <= 255)) out += ch;
    else {
      const plain = ch.normalize("NFD").replace(/[̀-ͯ]/g, "");
      out += plain !== ch && /^[\x20-\x7e]+$/.test(plain) ? plain : "?";
    }
  }
  return out;
}

function width(encoded: string, size: number, bold: boolean): number {
  const table = bold ? BOLD : REGULAR;
  let w = 0;
  for (let i = 0; i < encoded.length; i++) w += table[encoded.charCodeAt(i) - 32] ?? 556;
  return (w * size) / 1000;
}

function wrap(value: string, size: number, bold: boolean, max: number): string[] {
  const lines: string[] = [];
  for (const paragraph of value.split(/\r?\n/)) {
    let line = "";
    for (let word of encode(paragraph).split(" ")) {
      // A single unbroken string longer than the column (a payment id, a hash) is cut to fit.
      while (width(word, size, bold) > max) {
        let n = word.length;
        while (n > 1 && width(word.slice(0, n), size, bold) > max) n--;
        if (line) { lines.push(line); line = ""; }
        lines.push(word.slice(0, n));
        word = word.slice(n);
      }
      const next = line ? `${line} ${word}` : word;
      if (width(next, size, bold) > max) { lines.push(line); line = word; } else line = next;
    }
    lines.push(line);
  }
  return lines;
}

type Rgb = [number, number, number];
const rgb = ([r, g, b]: Rgb, op: "rg" | "RG") => `${(r / 255).toFixed(3)} ${(g / 255).toFixed(3)} ${(b / 255).toFixed(3)} ${op}`;

export class SimplePdf {
  private pages: string[][] = [];
  private y = 0;
  constructor(private readonly options: { title: string; footer: string }) {
    this.newPage();
  }
  readonly contentWidth = PAGE_W - MARGIN * 2;

  private get page(): string[] {
    return this.pages[this.pages.length - 1];
  }
  private newPage() {
    this.pages.push([]);
    this.y = PAGE_H - MARGIN;
  }
  /** Start a new page unless `height` still fits on this one. */
  need(height: number) {
    if (this.y - height < MARGIN + 22) this.newPage();
  }
  gap(height: number) {
    this.y -= height;
  }
  private put(encoded: string, x: number, y: number, size: number, bold: boolean, color: Rgb) {
    const escaped = encoded.replace(/([\\()])/g, "\\$1");
    this.page.push(`BT ${rgb(color, "rg")} /${bold ? "F2" : "F1"} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${escaped}) Tj ET`);
  }
  rect(x: number, yTop: number, w: number, h: number, color: Rgb) {
    this.page.push(`${rgb(color, "rg")} ${x.toFixed(2)} ${(yTop - h).toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);
  }
  banner(title: string, subtitle: string, background: Rgb, accent: Rgb) {
    this.rect(0, PAGE_H, PAGE_W, 84, background);
    this.rect(0, PAGE_H - 84, PAGE_W, 4, accent);
    this.put(encode(title), MARGIN, PAGE_H - 42, 18, true, [255, 255, 255]);
    this.put(encode(subtitle), MARGIN, PAGE_H - 62, 10, false, [201, 212, 226]);
    this.y = PAGE_H - 108;
  }
  text(value: string, o: { size?: number; bold?: boolean; color?: Rgb; indent?: number } = {}) {
    const size = o.size ?? 10;
    const indent = o.indent ?? 0;
    for (const line of wrap(value, size, o.bold ?? false, this.contentWidth - indent)) {
      this.need(size * 1.4);
      this.y -= size * 1.4;
      this.put(line, MARGIN + indent, this.y + size * 0.35, size, o.bold ?? false, o.color ?? [34, 50, 74]);
    }
  }
  /** Section heading with a coloured tag saying how far the content can be relied on. */
  heading(value: string, tag: { label: string; bg: Rgb; fg: Rgb }) {
    this.need(70);
    this.gap(14);
    const label = encode(tag.label);
    const tagW = width(label, 8, true) + 14;
    this.y -= 18;
    this.put(encode(value), MARGIN, this.y + 4, 13, true, [7, 28, 56]);
    this.rect(PAGE_W - MARGIN - tagW, this.y + 16, tagW, 16, tag.bg);
    this.put(label, PAGE_W - MARGIN - tagW + 7, this.y + 5, 8, true, tag.fg);
    this.rect(MARGIN, this.y - 4, this.contentWidth, 0.8, [220, 227, 236]);
    this.gap(8);
  }
  row(label: string, value: string, source = "") {
    const labelW = 150;
    const size = 9.5;
    const left = wrap(label, size, true, labelW - 10);
    const right = wrap(value || "—", size, false, this.contentWidth - labelW);
    const note = source ? wrap(source, 8, false, this.contentWidth - labelW) : [];
    this.need(Math.min(Math.max(left.length, right.length) * 13.3 + note.length * 11 + 5, 200));
    const top = this.y;
    left.forEach((line, i) => this.put(line, MARGIN, top - 10 - i * 13.3, size, true, [7, 28, 56]));
    let leftBottom = top - left.length * 13.3;
    for (const [lines, sz, lead, color] of [[right, size, 13.3, [34, 50, 74]], [note, 8, 11, [91, 107, 128]]] as Array<[string[], number, number, Rgb]>) {
      for (const line of lines) {
        const pagesBefore = this.pages.length;
        this.need(lead);
        if (this.pages.length !== pagesBefore) leftBottom = this.y;
        this.y -= lead;
        this.put(line, MARGIN + labelW, this.y + (lead - 10), sz, false, color);
      }
    }
    this.y = Math.min(this.y, leftBottom) - 5;
  }
  build(): Uint8Array {
    const objects: string[] = [];
    const add = (body: string) => objects.push(body);
    const count = this.pages.length;
    const kids = this.pages.map((_, i) => `${6 + i * 2} 0 R`).join(" ");
    const escape = (s: string) => encode(s).replace(/([\\()])/g, "\\$1");
    add("<< /Type /Catalog /Pages 2 0 R >>");
    add(`<< /Type /Pages /Kids [${kids}] /Count ${count} >>`);
    add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
    add(`<< /Title (${escape(this.options.title)}) /Producer (My Airport Taxi NI) >>`);
    this.pages.forEach((ops, i) => {
      const footer = wrap(this.options.footer, 7.5, false, this.contentWidth - 70)[0] ?? "";
      const foot = [
        `BT ${rgb([91, 107, 128], "rg")} /F1 7.5 Tf ${MARGIN} 30 Td (${footer.replace(/([\\()])/g, "\\$1")}) Tj ET`,
        `BT ${rgb([91, 107, 128], "rg")} /F1 7.5 Tf ${PAGE_W - MARGIN - 52} 30 Td (Page ${i + 1} of ${count}) Tj ET`,
      ];
      const stream = [...ops, ...foot].join("\n");
      add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${7 + i * 2} 0 R >>`);
      add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    });
    let out = "%PDF-1.4\n%âãÏÓ\n";
    const offsets: number[] = [];
    objects.forEach((body, i) => {
      offsets.push(out.length);
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const xref = out.length;
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    // Every character is ≤ 255 by construction, so one character is one byte and the offsets hold.
    const bytes = new Uint8Array(out.length);
    for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 0xff;
    return bytes;
  }
}
