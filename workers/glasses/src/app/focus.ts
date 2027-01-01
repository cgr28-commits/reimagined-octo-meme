/** Swipes arrive as arrow keys. Move to the nearest control in that direction, or scroll. */
export type Direction = "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight";
export const isDirection = (key: string): key is Direction => key.startsWith("Arrow");

const controls = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>("button:not([disabled])")].filter((el) => el.getClientRects().length > 0);

export function moveFocus(root: HTMLElement, key: Direction): void {
  const all = controls(root);
  const from = root.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
  if (!from || !all.includes(from)) {
    all[0]?.focus();
    return;
  }
  const a = from.getBoundingClientRect();
  const horizontal = key === "ArrowLeft" || key === "ArrowRight";
  const forward = key === "ArrowRight" || key === "ArrowDown";
  const mid = (r: DOMRect) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
  const c = mid(a);
  let best: HTMLElement | null = null;
  let bestScore = Infinity;
  for (const el of all) {
    if (el === from) continue;
    const r = el.getBoundingClientRect();
    const p = mid(r);
    const main = horizontal ? p.x - c.x : p.y - c.y;
    const cross = Math.abs(horizontal ? p.y - c.y : p.x - c.x);
    if (forward ? main <= 1 : main >= -1) continue;
    // Sideways swipes stay on their own row.
    if (horizontal && (r.bottom <= a.top || r.top >= a.bottom)) continue;
    const score = Math.abs(main) + cross * 0.4;
    if (score < bestScore) [best, bestScore] = [el, score];
  }
  if (best) {
    best.focus({ preventScroll: true });
    best.scrollIntoView({ block: "nearest" });
    return;
  }
  if (!horizontal) root.querySelector("[data-scroll]")?.scrollBy({ top: forward ? 160 : -160 });
}
