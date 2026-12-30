/**
 * Runs in the page: the contrast of every piece of text inside `selector` against what is really
 * behind it, see-through layers included (WCAG 2: 4.5 to 1, or 3 to 1 for large text). Returns the
 * ones that are too faint to read. Emoji are left out: they have their own colours.
 */
export const faintText = (selector) => {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const pen = canvas.getContext("2d", { willReadFrequently: true });
  const rgba = (colour) => {
    pen.clearRect(0, 0, 1, 1);
    pen.fillStyle = colour;
    pen.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = pen.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3]));
  const light = (rgb) => {
    const [r, g, b] = rgb.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const faint = [];
  let looked = 0;
  for (const box of document.querySelectorAll(selector)) {
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.data.replace(/\p{Extended_Pictographic}/gu, "").trim();
      const el = node.parentElement;
      if (!text || !el.getClientRects().length) continue;
      const layers = [];
      for (let at = el; at; at = at.parentElement) {
        const layer = rgba(getComputedStyle(at).backgroundColor);
        if (layer[3] > 0) layers.push(layer);
        if (layer[3] >= 0.999) break;
      }
      let behind = [255, 255, 255];
      for (const layer of layers.reverse()) behind = over(layer, behind);
      const style = getComputedStyle(el);
      const ink = over(rgba(style.webkitTextFillColor || style.color), behind);
      const [a, b] = [light(ink), light(behind)];
      const contrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      const size = parseFloat(style.fontSize);
      const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
      looked += 1;
      if (contrast < (large ? 3 : 4.5)) faint.push(`"${text}" ${contrast.toFixed(1)}`);
    }
  }
  return { looked, faint };
};
