import { withBasePath } from "./paths";

/**
 * The picture files a vehicle card offers the browser, as plain data.
 *
 * The cards render their <source> elements from these lists, and warmVehicleQuoteArt() fetches from
 * the same lists, so the pictures fetched ahead of the price are always the pictures shown.
 *
 * Why one list (owner, 25 Dec 2026: "slow at loading vehicles"): the files fetched ahead used to be
 * named in a second place, which went on naming the older pictures after the cards changed on
 * 14 Nov 2026. The browser downloaded four pictures no card shows, and the ones the cards do show
 * only started downloading once the vehicle step was on screen.
 */
export type VehicleArtId = "saloon" | "estate" | "executive" | "minibus";

/** "option": a card in the vehicle list. "result": the selected vehicle on the price card. */
export type VehicleArtSize = "option" | "result";

export type VehiclePictureSource = { media: string; type: string; sizes: string; srcSet: string };

const DESKTOP_PICTURE_MEDIA = "(min-width: 1024px)";
const DESKTOP_PICTURE_WIDTHS = [640, 960, 1600] as const;
const DESKTOP_PICTURE_FORMATS = ["avif", "webp"] as const;

/** Desktop pictures (AVIF first, then WebP), for a picture shown at `sizes`. */
export function desktopVehicleSources(vehicle: VehicleArtId, sizes = "100vw"): VehiclePictureSource[] {
  const asset = vehicle === "executive" ? "business-class" : vehicle;
  return DESKTOP_PICTURE_FORMATS.map((format) => ({
    media: DESKTOP_PICTURE_MEDIA,
    type: `image/${format}`,
    sizes,
    srcSet: DESKTOP_PICTURE_WIDTHS.map(
      (width) => `${withBasePath(`/images/vehicles/desktop/${asset}-${width}.${format}`)} ${width}w`,
    ).join(", "),
  }));
}

/** Phones and tablets: tightly cropped, higher-resolution transparent pictures (14 Nov 2026). */
const CARD_PICTURE_MEDIA = "(max-width: 1199px)";
const CARD_PICTURE_SIZES = "(max-width: 1199px) 22rem";

function cardPictureSource(src: string): VehiclePictureSource {
  return {
    media: CARD_PICTURE_MEDIA,
    type: "image/webp",
    sizes: CARD_PICTURE_SIZES,
    srcSet: `${src.replace(/\.webp$/, "-card-600.webp")} 600w, ${src.replace(/\.webp$/, "-card-1200.webp")} 1200w`,
  };
}

/** How wide the quote tool's desktop pictures are drawn. */
export function quoteArtDesktopSizes(size: VehicleArtSize): string {
  return size === "option" ? "256px" : "(min-width: 1440px) 672px, 65vw";
}

/**
 * Every source of a quote-tool vehicle picture, in the order the browser tries them.
 * `src` is the picture's plain fallback file, e.g. /images/vehicles/quote-saloon.webp.
 */
export function vehicleQuoteArtSources(vehicle: VehicleArtId, src: string, size: VehicleArtSize): VehiclePictureSource[] {
  return [cardPictureSource(src), ...desktopVehicleSources(vehicle, quoteArtDesktopSizes(size))];
}

export type VehicleQuoteArtRequest = { vehicle: VehicleArtId; src: string; size: VehicleArtSize };

/** How long a browser is given to choose a source for a picture built off the page. */
const WARM_UP_CHECK_MS = 250;

/**
 * Fetch, at low priority, the exact file each of these pictures will show on this screen.
 *
 * Builds each picture off the page with the same sources as its card and lets the browser choose among
 * them, so screen width, pixel density and AVIF / WebP support are judged exactly as they will be for the
 * card. Returns the pictures: keep them, so the browser keeps the files ready. Browser only.
 *
 * Browsers start the download as soon as the <img> joins its <picture>, on the page or off it. Should one
 * not have chosen a source a moment later, the pictures are put into the page inside a hidden holder,
 * where choosing a source is part of every browser's normal page handling. Nothing is shown either way.
 */
export function warmVehicleQuoteArt(requests: ReadonlyArray<VehicleQuoteArtRequest>): HTMLPictureElement[] {
  if (typeof document === "undefined") return [];
  const page = document;
  const pictures = requests.map(({ vehicle, src, size }) => {
    const picture = page.createElement("picture");
    for (const spec of vehicleQuoteArtSources(vehicle, src, size)) {
      const source = page.createElement("source");
      source.media = spec.media;
      source.type = spec.type;
      source.sizes = spec.sizes;
      source.srcset = spec.srcSet;
      picture.appendChild(source);
    }
    const image = page.createElement("img");
    image.decoding = "async";
    image.fetchPriority = "low";
    // No src: the plain fallback file is never what a current browser shows, so it is not fetched here.
    // Joining the <picture> is what starts the download of the source the browser picks.
    picture.appendChild(image);
    return picture;
  });
  setTimeout(() => {
    const waiting = pictures.filter((picture) => !(picture.lastChild as HTMLImageElement | null)?.currentSrc);
    if (waiting.length === 0 || !page.body) return;
    const holder = page.createElement("div");
    holder.hidden = true;
    holder.setAttribute("aria-hidden", "true");
    holder.setAttribute("data-vehicle-art-warm-up", "");
    for (const picture of waiting) holder.appendChild(picture);
    page.body.appendChild(holder);
  }, WARM_UP_CHECK_MS);
  return pictures;
}
