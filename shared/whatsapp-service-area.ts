/**
 * WhatsApp service area (owner decision, 11 Dec 2026, WhatsApp only): a journey where
 * neither the pickup nor the drop-off is in Greater Belfast or at an airport (e.g. Omagh →
 * Dungannon) gets no instant price. The bot collects the details and passes them to the
 * owner to decide. Greater Belfast is the existing boundary in ldy-service-area.ts
 * (BT1–20, 22, 23, 26–29, 36–43 and the Belfast-area town names).
 */
import { isGreaterBelfastServiceAddress } from "./ldy-service-area";
import { isServedAirportLabel } from "./served-airports";
import { explicitAirportCode, type WhatsAppQuoteDraft } from "./whatsapp-quote-bot";

const isAirport = (address: string) => explicitAirportCode(address) != null || isServedAirportLabel(address);

/** True when both ends are known and neither is in Greater Belfast nor an airport. */
export function isWhatsAppOutOfAreaJourney(draft: WhatsAppQuoteDraft): boolean {
  const { pickupAddress: pickup, dropoffAddress: dropoff } = draft;
  if (!pickup?.trim() || !dropoff?.trim()) return false;
  if (draft.airportCode) return false;
  if (isAirport(pickup) || isAirport(dropoff)) return false;
  return !isGreaterBelfastServiceAddress(pickup) && !isGreaterBelfastServiceAddress(dropoff);
}

/** Sent instead of a price; the owner is notified and replies in the chat. */
export const WHATSAPP_OUT_OF_AREA_REPLY =
  "Thanks, I've got all your details. This journey is outside our usual area, so a member of our team will check it and reply here shortly. 👍";
