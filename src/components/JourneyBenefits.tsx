"use client";

import {
  Building2,
  CalendarCheck,
  CarFront,
  Clock,
  Handshake,
  House,
  MapPin,
  Plane,
  Sunrise,
  Tag,
  UserRoundCheck,
  type LucideIcon,
} from "lucide-react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import {
  JOURNEY_BENEFIT_TEXT,
  JOURNEY_BENEFITS,
  journeyBenefitTypeFor,
  type JourneyBenefitId,
  type JourneyBenefitType,
} from "@/lib/journey-benefits";
import { detectAirportCodeFromPlace, type SelectedPlace } from "@/lib/selected-place";

export const JOURNEY_BENEFIT_ICONS: Record<JourneyBenefitId, LucideIcon> = {
  fixed: Tag,
  flight: Plane,
  waiting: Clock,
  door: House,
  early: Sunrise,
  address: Building2,
  collection: CarFront,
  meeting: Handshake,
  cancel: CalendarCheck,
  driver: UserRoundCheck,
  tracking: MapPin,
};

const JourneyBenefitsContext = createContext<JourneyBenefitType>("general");
const ReportJourneyContext = createContext<(type: JourneyBenefitType | null) => void>(() => {});

/**
 * Tells the benefit lists around the calculator which journey they are about: the page's own type
 * first, then whatever the customer has chosen. A context, so the lists outside and inside the quote
 * form stay in step without any change to the calculator itself.
 */
export function JourneyBenefitsProvider({ type, children }: { type: JourneyBenefitType; children: ReactNode }) {
  const [chosen, setChosen] = useState<JourneyBenefitType | null>(null);
  return (
    <ReportJourneyContext.Provider value={setChosen}>
      <JourneyBenefitsContext.Provider value={chosen ?? type}>{children}</JourneyBenefitsContext.Provider>
    </ReportJourneyContext.Provider>
  );
}

const isGrandCentral = (place: SelectedPlace | null) =>
  Boolean(place && /grand central station/i.test([place.placeName, place.displayAddress, place.formattedAddress].join(" ")));

/** Quote form: keeps the benefits in step with the chosen pickup and drop-off. */
export function useReportJourney(pickup: SelectedPlace | null, dropoff: SelectedPlace | null, returnJourney: boolean) {
  const report = useContext(ReportJourneyContext);
  const type = journeyBenefitTypeFor({
    hasPickup: Boolean(pickup),
    hasDropoff: Boolean(dropoff),
    pickupIsAirport: Boolean(pickup && detectAirportCodeFromPlace(pickup)),
    dropoffIsAirport: Boolean(dropoff && detectAirportCodeFromPlace(dropoff)),
    includesStation: isGrandCentral(pickup) || isGrandCentral(dropoff),
    returnJourney,
  });
  useEffect(() => report(type), [report, type]);
}

/** The benefits for this page: six on desktop, four in the compact row. */
export function useJourneyBenefits(size: "desktop" | "compact") {
  const type = useContext(JourneyBenefitsContext);
  return JOURNEY_BENEFITS[type][size].map((id) => {
    const { title: label, text, note } = JOURNEY_BENEFIT_TEXT[id];
    return { id, icon: JOURNEY_BENEFIT_ICONS[id], label, text, note };
  });
}
