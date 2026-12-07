import { BESPOKE_PUBLIC_PAGES_ENABLED } from "@/lib/bespoke-public";

/**
 * Where a "Request a Personalised Quote" button points. While the request pages are not
 * enabled (flag off) they 404, so the button falls back to WhatsApp instead of a dead link.
 */
export function eventRequestHref(path: string, whatsappHref: string): string {
  return BESPOKE_PUBLIC_PAGES_ENABLED ? path : whatsappHref;
}
