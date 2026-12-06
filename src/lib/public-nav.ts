/**
 * Website navigation links. Kept out of src/lib/data.ts because the Cloudflare Worker
 * imports data.ts, and build-time switches (process.env) are not available there.
 *
 * Business Class (/business-class/) appears while its page switch is on.
 */
import { NAV_LINKS } from "@/lib/data";
import { BUSINESS_CLASS_PAGE_PUBLIC_ENABLED } from "@/lib/bespoke-public";

export const BUSINESS_CLASS_NAV_LINK = { label: "Business Class", href: "/business-class/" } as const;

export const PUBLIC_NAV_LINKS: ReadonlyArray<{ label: string; href: string }> = BUSINESS_CLASS_PAGE_PUBLIC_ENABLED
  ? [NAV_LINKS[0], BUSINESS_CLASS_NAV_LINK, ...NAV_LINKS.slice(1)]
  : NAV_LINKS;

/**
 * Header menu only (desktop bar and mobile menu), owner request 6 Dec 2026:
 * Golf Transfers beside Tours, and "Grand Central Station" (same link) instead of
 * "Train Station". The footer keeps PUBLIC_NAV_LINKS unchanged until the January review.
 */
export const GOLF_TRANSFERS_NAV_LINK = { label: "Golf Transfers", href: "/golf-transfers-northern-ireland/" } as const;
const MENU_LABELS: Record<string, string> = { "/belfast-grand-central-station-taxi/": "Grand Central Station" };

export const PUBLIC_MENU_LINKS: ReadonlyArray<{ label: string; href: string }> = PUBLIC_NAV_LINKS.flatMap((link) => {
  const renamed = MENU_LABELS[link.href] ? { ...link, label: MENU_LABELS[link.href] } : link;
  return link.href === "/tours/" ? [renamed, GOLF_TRANSFERS_NAV_LINK] : [renamed];
});
