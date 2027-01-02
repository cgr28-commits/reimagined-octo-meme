"use client";
import { useEffect, useRef, useState } from "react";

/**
 * The whole 10% promotion can end while a page is left open (#1476). Draws the page again at that moment, and when a sleeping
 * phone or a hidden tab comes back after it, so an ended offer is never left showing. Time only: it reads and changes nothing else
 * on the page, so nothing typed, chosen or being paid is ever touched by it.
 */
export function usePromotionEnd(endsAt: string | null, onEnd: () => void): void {
  const [, drawAgain] = useState(0);
  const ended = useRef(onEnd);
  useEffect(() => { ended.current = onEnd; });
  useEffect(() => {
    const end = endsAt ? Date.parse(endsAt) : NaN;
    if (!Number.isFinite(end)) return;
    let timer: number | undefined;
    const stop = () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", look);
      window.removeEventListener("focus", look);
    };
    function look() {
      window.clearTimeout(timer);
      if (Date.now() < end) {
        timer = window.setTimeout(look, Math.min(end - Date.now(), 3_600_000));
        return;
      }
      stop();
      ended.current();
      drawAgain(end);
    }
    document.addEventListener("visibilitychange", look);
    window.addEventListener("focus", look);
    look();
    return stop;
  }, [endsAt]);
}
