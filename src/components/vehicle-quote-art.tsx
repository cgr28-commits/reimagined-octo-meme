"use client";

import Image from "next/image";
import DesktopVehicleSources from "./DesktopVehicleSources";
import { quoteArtDesktopSizes, vehicleQuoteArtSources, type VehicleArtSize } from "@/lib/vehicle-art-sources";

/**
 * Source canvases are all 1400×700, but the cars occupy different fractions
 * of that canvas. Scale each asset so the vehicle itself, not the empty
 * margin, fills the same fixed frame.
 *
 * Option cards keep each vehicle fully inside the frame. The white studio
 * canvas is object-contain, so the car is not cropped or stretched.
 */
/** Every vehicle picture is now tightly cropped to the same frame (14 Nov 2026), so no per-vehicle zoom. */
export const VEHICLE_ART_SCALE = {
  saloon: "scale-100",
  estate: "scale-100",
  executive: "scale-100",
  minibus: "scale-100",
} as const;

export type VehicleArtId = keyof typeof VEHICLE_ART_SCALE;

export function VehicleQuoteArt({
  vehicle,
  src,
  alt,
  size,
}: {
  vehicle: VehicleArtId;
  src: string;
  alt: string;
  size: VehicleArtSize;
}) {
  // The same list warmVehicleQuoteArt() fetches from, so the files fetched ahead are the files shown.
  const [cardSource] = vehicleQuoteArtSources(vehicle, src, size);
  const frame =
    size === "option"
      ? "relative h-[3.35rem] w-[6.4rem] shrink-0"
      : "relative mx-auto h-[3.3rem] w-full max-w-[11.5rem]";
  return (
    <span
      className={`${frame} flex items-center justify-center overflow-hidden`}
      data-vehicle-art={vehicle}
      data-vehicle-art-size={size}
    >
      <picture className="contents">
        {/* Phones and tablets: tightly cropped, higher-resolution transparent pictures (14 Nov 2026). */}
        <source
          media={cardSource.media}
          srcSet={cardSource.srcSet}
          sizes={cardSource.sizes}
          type={cardSource.type}
        />
        <DesktopVehicleSources vehicle={vehicle} sizes={quoteArtDesktopSizes(size)} />
        <Image
          src={src}
          alt={alt}
          width={1400}
          height={700}
          className={`h-full w-full max-w-none object-contain object-center ${VEHICLE_ART_SCALE[vehicle]} lg:scale-100 lg:translate-y-0`}
          sizes={size === "option" ? "184px" : "184px"}
          // Not `priority`: that preloads `src`, the plain fallback file, which no current browser shows here.
          loading="eager"
          fetchPriority={size === "result" ? "high" : undefined}
        />
      </picture>
    </span>
  );
}
