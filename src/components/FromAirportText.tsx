"use client";

import HubHeadingText from "./HubHeadingText";
import TwoWayHeadingText from "./TwoWayHeadingText";
import KeepTogether from "./KeepTogether";
import { placeNameGroups } from "@/lib/keep-together";
import { useEffect, useState } from "react";

/** True when the page was opened with ?from=<value> (default "airport"; Google Ads direction landings). */
export function openedFromAirport(value = "airport"): boolean {
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).get("from") === value;
}

/**
 * Town-to-airport pages opened with ?from=airport start the quote at the airport, so the
 * heading and intro read the other way round too. Without ?from=airport (and in the static
 * HTML Google indexes) the normal text is shown.
 */
export default function FromAirportText({
  text,
  fromAirportText,
  fromValue = "airport",
  highlight,
  fromAirportHighlight,
  twoWay = false,
  keepPlaceNames = false,
}: {
  text: string;
  fromAirportText?: string;
  /** Words to show in brand green (e.g. the destination in a heading). */
  highlight?: string;
  /** Green words for the swapped (?from=airport) text. */
  fromAirportHighlight?: string;
  /** The ?from= value that switches the text (default "airport"). */
  fromValue?: string;
  /** Headings of routes this page serves in both directions: show ⇄ in place of "to". */
  twoWay?: boolean;
  /** Introductions: mark each place name, so a page can keep it on one line. The words are unchanged. */
  keepPlaceNames?: boolean;
}) {
  const [swap, setSwap] = useState(false);
  useEffect(() => {
    if (fromAirportText && openedFromAirport(fromValue)) setSwap(true);
  }, [fromAirportText, fromValue]);
  const shown = swap && fromAirportText ? fromAirportText : text;
  const green = swap && fromAirportText ? fromAirportHighlight : highlight;
  if (green && twoWay) return <TwoWayHeadingText text={shown} subject={green} />;
  if (keepPlaceNames) return <KeepTogether text={shown} groups={placeNameGroups(shown)} />;
  return green ? <HubHeadingText text={shown} subject={green} /> : <>{shown}</>;
}
