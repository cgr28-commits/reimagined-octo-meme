"use client";

import { useEffect, useState } from "react";

/** Desktop quote layout breakpoint (1200px+), client-detected; false during the static render. */
export const DESKTOP_WIDE_QUERY = "(min-width: 1200px)";

export function useDesktopWide(): boolean {
  const [active, setActive] = useState(false);
  useEffect(() => {
    const media = window.matchMedia(DESKTOP_WIDE_QUERY);
    const update = () => setActive(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return active;
}
