import DesktopVehicleSources from "./DesktopVehicleSources";
import { withBasePath } from "@/lib/paths";

type Props = {
  compact?: boolean;
  /**
   * Fetch the photo as it comes near the screen. For a section well below the first screen (the
   * homepage), where it otherwise downloads with the page and competes with the hero photo (23 Dec 2026).
   * Leave off where the photo is near the top of its page.
   */
  lazy?: boolean;
};

/** Representative 7-seater people carrier. A specific vehicle is not guaranteed. */
export default function VitoVehiclePlaceholder({ compact = false, lazy = false }: Props) {
  return (
    <figure
      className={`desktop-vito-figure overflow-hidden rounded-2xl border border-white/15 bg-white ${
        compact ? "" : "mx-auto max-w-3xl"
      }`}
    >
      <picture className="contents">
      <DesktopVehicleSources vehicle="minibus" sizes={compact ? "40vw" : "768px"} />
      <img
        src={withBasePath("/images/vehicles/quote-minibus.webp")}
        alt="Representative 7-seater people carrier (illustrative image; the vehicle sent can vary)"
        width={1400}
        height={700}
        {...(lazy ? { loading: "lazy" as const, decoding: "async" as const } : {})}
        className={`w-full bg-white object-contain ${compact ? "max-h-40" : "h-auto max-h-72"}`}
      />
      </picture>
      <figcaption
        data-vito-caption
        className="border-t border-white/10 bg-[#071c38] px-4 py-3 text-sm leading-snug text-white/80"
      >
        Representative image only. The 7-seater is available on request, subject to
        confirmation, and the people carrier sent can vary.
      </figcaption>
    </figure>
  );
}
