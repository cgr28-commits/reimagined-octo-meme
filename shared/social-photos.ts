/**
 * Social Media Centre — photo library (Stage 2).
 *
 * Website photographs only, each labelled honestly:
 *  - "photograph": a real photograph with a recorded photographer and licence. The credit is printed
 *    on the graphic, because the licence asks for it wherever the picture is used.
 *  - "artwork": computer-made or not confirmed as a real photograph. Offered, but marked, so it is
 *    never mistaken for a genuine picture of our vehicles or a place.
 * The owner's own uploads come first in the picker.
 */
export type SocialPhoto = { id: string; label: string; file: string; kind: "photograph" | "artwork"; credit?: string; focusY?: number };

export const SOCIAL_PHOTOS: readonly SocialPhoto[] = [
  { id: "titanic", label: "Titanic Belfast", file: "/images/hero/optimized/titanic-belfast-1920.jpg", kind: "photograph", credit: "Photo: Juan Antonio Segal, CC BY 2.0, cropped", focusY: 0.45 },
  { id: "grand-central", label: "Belfast Grand Central", file: "/images/station/grand-central-1280.webp", kind: "photograph", credit: "Photo: RooneyDonal21, CC0" },
  { id: "dublin-airport", label: "Dublin Airport Terminal 2", file: "/images/hero/optimized/dublin-airport-1920.jpg", kind: "photograph", credit: "Photo: 瑞丽江的河水, CC BY-SA 4.0, cropped" },
  { id: "causeway", label: "Giant’s Causeway", file: "/images/private-tours/giants-causeway.webp", kind: "photograph", credit: "Photo: JoachimKohler-HB, CC BY-SA 4.0, cropped" },
  { id: "portrush", label: "Portrush harbour", file: "/images/private-tours/portrush.webp", kind: "photograph", credit: "Photo: Willie Duffin, CC BY-SA 2.0, cropped" },
  { id: "city-hall", label: "Belfast City Hall", file: "/images/private-tours/city-hall.webp", kind: "photograph", credit: "Photo: Sonse, CC BY 2.0, cropped" },
  { id: "belfast-lough", label: "Belfast Lough", file: "/images/hero/optimized/newtownabbey-belfast-lough-1920.jpg", kind: "photograph", credit: "Photo: Conall, CC BY 2.0, cropped" },
  { id: "carrickfergus", label: "Carrickfergus Castle", file: "/images/hero/optimized/carrickfergus-castle-1920.jpg", kind: "photograph", credit: "Photo: Paul Jones58, CC BY-SA 4.0, cropped" },
  { id: "christmas-city-hall", label: "City Hall at Christmas, our car", file: "/images/hero/optimized/xmas-belfast-city-hall-market-taxi-960.jpg", kind: "artwork" },
  { id: "estate-airport", label: "Our estate at the airport", file: "/images/vehicles/flyer-vehicle.jpg", kind: "artwork" },
  { id: "business-class", label: "Business Class at Dublin", file: "/images/hero/optimized/business-class-executive-dublin-1920.jpg", kind: "artwork" },
] as const;

export const socialPhoto = (id: string): SocialPhoto | undefined => SOCIAL_PHOTOS.find((p) => p.id === id);

/** Smaller copy for the picker, where the website has one. */
export const photoThumb = (p: SocialPhoto): string => p.file.replace(/-(?:1920|1280)\.(jpg|webp)$/, (_, ext) => (p.file.includes("/station/") ? "-640.webp" : `-960.${ext}`));
