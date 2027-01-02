"use client";

/**
 * "+ Add a stop" (#1462): optional addresses between pickup and drop-off, for a white quote form.
 * One direction at a time, in the order the driver visits them. Nothing is shown but the button until one is added.
 */
import { useEffect, useRef } from "react";
import AddressInput from "@/components/AddressInput";
import type { SelectedPlace } from "@/lib/selected-place";
import { JOURNEY_STOPS_MAX_PER_LEG } from "../../shared/journey-stops";

export type StopDraft = { id: string; text: string; place: SelectedPlace | null };

/** The address box is drawn for a dark card. On a white form it needs a white box and navy lettering (Safari reads the fill). */
const WHITE_FORM = "[&_.address-input]:!rounded-[0.7rem] [&_.address-input]:!bg-[#ffffff] [&_.address-input]:!text-navy [&_.quote-secondary]:!text-[#52627a] [&_button[aria-label^=Clear]]:!text-navy [&_.address-input]:![-webkit-text-fill-color:#071C38] [&_.address-input::placeholder]:![-webkit-text-fill-color:#52627a]";

const DARK_CARD = "[&_.address-input]:!h-[42px] [&_.address-input]:!min-h-0 [&_.quote-secondary:not(input+p)]:!text-[#dbe5f0] [&_.quote-secondary:not(input+p)]:![-webkit-text-fill-color:#dbe5f0]";

let made = 0;
export const newStopDraft = (): StopDraft => ({ id: `stop-${++made}`, text: "", place: null });
export const stopsConfirmed = (stops: readonly StopDraft[]) => stops.every((stop) => Boolean(stop.place?.placeId));

export default function JourneyStops({ stops, onChange, direction, showErrors = false, tone = "white" }: {
  stops: StopDraft[];
  onChange: (stops: StopDraft[]) => void;
  direction: "outbound" | "return";
  /** Mark stops not chosen from the list, after the customer has tried to continue. */
  showErrors?: boolean;
  /** The public quote card is dark; the owner page is white. */
  tone?: "white" | "dark";
}) {
  const dark = tone === "dark";
  // Written on the element: the public quote card recolours ordinary text classes, and these sit on its dark panel.
  const ink = dark ? { color: "#ffffff" } : { color: "#071C38" };
  const box = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const focusNext = useRef<string | null>(null);
  useEffect(() => {
    const target = focusNext.current;
    if (!target) return;
    focusNext.current = null;
    if (target === "add") addButton.current?.focus();
    else box.current?.querySelector<HTMLInputElement>(`#${target}`)?.focus();
  }, [stops]);

  const change = (id: string, next: Partial<StopDraft>) => onChange(stops.map((stop) => (stop.id === id ? { ...stop, ...next } : stop)));
  const label = direction === "return" ? "Return stop" : "Stop";
  return (
    <div ref={box} data-journey-stops={direction} data-stops-tone={tone} className={`space-y-2 ${dark ? DARK_CARD : WHITE_FORM}`}>
      {stops.map((stop, index) => (
        <div key={stop.id} data-journey-stop>
          {/* The box's own label is drawn for a dark card, so it is kept for screen readers and this one is shown. */}
          <div className="flex items-center justify-between gap-3">
            <span aria-hidden="true" className="text-sm font-semibold" style={ink}>{stops.length > 1 ? `${label} ${index + 1}` : label}</span>
            <button
              type="button"
              aria-label={`Remove ${label.toLowerCase()} ${index + 1}`}
              onClick={() => {
                focusNext.current = "add";
                onChange(stops.filter((other) => other.id !== stop.id));
              }}
              style={ink}
              className="-mr-2 min-h-11 px-2 text-sm font-semibold underline underline-offset-2"
            >
              Remove
            </button>
          </div>
          <AddressInput
            hideLabel
            compactHomepage={dark}
            id={stop.id}
            name={stop.id}
            label={stops.length > 1 ? `${label} ${index + 1}` : label}
            placeholder="Stop address or postcode"
            value={stop.text}
            onChange={(text) => change(stop.id, { text, place: null })}
            onSelectPlace={(place) => change(stop.id, { text: place.displayAddress || place.formattedAddress, place })}
            requireSuggestion
            confirmedPlace={stop.place}
            onClear={() => change(stop.id, { text: "", place: null })}
            selectionError={showErrors && !stop.place ? "Choose this stop from the suggestions, or remove it." : undefined}
            reserveHelperSpace={false}
            helperText=""
            dense
          />
        </div>
      ))}
      {stops.length < JOURNEY_STOPS_MAX_PER_LEG ? (
        <button
          ref={addButton}
          type="button"
          data-add-stop={direction}
          onClick={() => {
            const stop = newStopDraft();
            focusNext.current = stop.id;
            onChange([...stops, stop]);
          }}
          className={`inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold ${tone === "dark" ? "text-[#4ADE80]" : "text-[#16803C]"}`}
        >
          <span aria-hidden="true" className="text-lg leading-none">+</span>
          {stops.length ? "Add another stop" : direction === "return" ? "Add a stop on the way back" : "Add a stop"}
        </button>
      ) : (
        <p className={`text-sm ${tone === "dark" ? "text-white/85" : "text-navy/75"}`}>That&apos;s the most stops you can add each way.</p>
      )}
    </div>
  );
}
