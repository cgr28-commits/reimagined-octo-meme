"use client";

import { useEffect } from "react";

/**
 * Shown in place of a map whose code could not be loaded. Without it the failure would replace the whole
 * page, and with it the customer's journey and details. Reports "no route drawn", so the journey map
 * offers its Google Maps link as it already does when a route can't be drawn.
 */
export default function MapUnavailable({ onRouteDrawn }: { onRouteDrawn?: (drawn: boolean) => void }) {
  useEffect(() => onRouteDrawn?.(false), [onRouteDrawn]);
  return (
    <div className="flex h-48 items-center justify-center px-4 text-center" data-map-unavailable>
      <p className="text-sm text-white/75">The map couldn&apos;t load. Your journey details are not affected.</p>
    </div>
  );
}
