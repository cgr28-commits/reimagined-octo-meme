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
import { openedFromAirport } from "@/components/FromAirportText";
import {
  JOURNEY_BENEFIT_TEXT,
  JOURNEY_BENEFITS,
  type JourneyBenefitId,
  type JourneyBenefitType,
} from "@/lib/journey-benefits";

const ICONS: Record<JourneyBenefitId, LucideIcon> = {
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

/**
 * Tells the benefit lists around the calculator which journey the page is about. A context, so
 * the compact list inside the quote form gets it without any change to the calculator itself.
 */
export function JourneyBenefitsProvider({
  type,
  fromAirportType,
  children,
}: {
  type: JourneyBenefitType;
  /** Town-to-airport pages opened with ?from=airport (the heading swaps the same way). */
  fromAirportType?: JourneyBenefitType;
  children: ReactNode;
}) {
  const [swap, setSwap] = useState(false);
  useEffect(() => {
    if (fromAirportType && openedFromAirport()) setSwap(true);
  }, [fromAirportType]);
  return (
    <JourneyBenefitsContext.Provider value={swap && fromAirportType ? fromAirportType : type}>
      {children}
    </JourneyBenefitsContext.Provider>
  );
}

/** The benefits for this page: six on desktop, four in the compact row. */
export function useJourneyBenefits(size: "desktop" | "compact") {
  const type = useContext(JourneyBenefitsContext);
  return JOURNEY_BENEFITS[type][size].map((id) => {
    const copy = JOURNEY_BENEFIT_TEXT[id];
    return { id, icon: ICONS[id], label: (size === "compact" && copy.compactTitle) || copy.title, text: copy.text };
  });
}
