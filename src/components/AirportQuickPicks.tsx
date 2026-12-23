"use client";

import { createContext, useContext, type ReactNode } from "react";

const AirportQuickPicksContext = createContext(false);

/**
 * Airport landing pages (owner, 22 Dec 2026): switches on the homepage's four one-tap airport buttons
 * in this page's quote tool. A context, like JourneyBenefits, so a page can ask for them without any
 * change to the calculator itself (QuoteCard): the form (HomepageQuoteFields) reads it.
 */
export function AirportQuickPicksProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  return <AirportQuickPicksContext.Provider value={enabled}>{children}</AirportQuickPicksContext.Provider>;
}

/** True inside the quote tool of a page that asked for the airport buttons. */
export function useAirportQuickPicks(): boolean {
  return useContext(AirportQuickPicksContext);
}
