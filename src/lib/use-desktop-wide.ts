"use client";

import { useEffect, useState } from "react";

/**
 * Desktop quote layout (1200px+), client-detected; false during the static render. Worked out as
 * "not the phone/tablet width" (max-width: 1199.98px, as the phone hooks use) so zoomed in-between
 * widths never fall between the two layouts.
 */
export const DESKTOP_WIDE_QUERY = "(max-width: 1199.98px)";

export function useDesktopWide(): boolean {
  const [active, setActive] = useState(false);
  useEffect(() => {
    const media = window.matchMedia(DESKTOP_WIDE_QUERY);
    const update = () => setActive(!media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return active;
}
