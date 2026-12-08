import { EVENTS_REQUEST_PAGES_ENABLED } from "@/lib/events-public";

/**
 * Where a "Request a Personalised Quote" button points. While the request pages are not
 * enabled (Events switch off) they 404, so the button falls back to WhatsApp instead of a dead link.
 */
export function eventRequestHref(path: string, whatsappHref: string): string {
  return EVENTS_REQUEST_PAGES_ENABLED ? path : whatsappHref;
}
