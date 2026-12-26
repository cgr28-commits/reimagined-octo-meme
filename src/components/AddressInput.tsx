"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  fetchAddressPredictionsDetailed,
  fetchPlaceDetails,
  fetchSelectedPlaceDetails,
  geocodePickupAddress,
  isGooglePlacesEnabled,
  isPureFullNorthernIrelandPostcodeQuery,
  type AddressPrediction,
} from "@/lib/google-maps";
import type { SelectedPlace } from "@/lib/selected-place";
import { addressFieldShellClass } from "@/lib/quote-ui-highlight";
import {
  buildDisplayAddress,
  placeDisplayText,
  looksLikeStreetAddressLine,
  venueNameForPlace,
} from "@/lib/selected-place";
import { hasLeadingStreetNumber } from "../../shared/journey-address-label";
import { isHighConfidenceAddressMatch } from "@/lib/address-match";

type AddressInputProps = {
  id: string;
  name: string;
  value: string;
  onChange: (value: string) => void;
  label: ReactNode;
  placeholder?: string;
  helperText?: string;
  /** Keep a blank line under the field so later rows do not jump. */
  reserveHelperSpace?: boolean;
  required?: boolean;
  action?: ReactNode;
  /** Icon or button drawn inside the field, on the left. */
  startAdornment?: ReactNode;
  airportCode?: string;
  /** Skip scrolling the page when suggestions open (e.g. inside the quote bot). */
  disableAutoScroll?: boolean;
  /** Called after a suggestion is chosen (full formatted address). */
  onSelectAddress?: (address: string) => void;
  /** Structured place (Place ID, lat/lng, country) when a suggestion is chosen. */
  onSelectPlace?: (place: SelectedPlace) => void;
  /**
   * When true, typing clears the previous Place ID selection and shows a hint
   * until a suggestion is chosen again.
   */
  requireSuggestion?: boolean;
  /**
   * Parent-held confirmed place (including restored from storage). Hydrates the
   * internal selection so continue works without re-tapping the same suggestion.
   */
  confirmedPlace?: SelectedPlace | null;
  /** Subtle “using previous address” hint when a confirmed place was restored. */
  restoredHint?: boolean;
  onClear?: () => void;
  selectionError?: string;
  /**
   * Soft emerald “still needed” border for required empty / unconfirmed fields.
   * Ignored when selectionError is set (error styling wins).
   */
  needsCompletion?: boolean;
  /**
   * below = suggestions float under the field.
   * above = suggestions float above the field (quote bot typing bar).
   */
  suggestionsPlacement?: "below" | "above";
  /** Hide the visible label (still available to screen readers). */
  hideLabel?: boolean;
  className?: string;
  /**
   * When this token changes, run Places search for the current value and open
   * suggestions (skipped when a confirmed place is already set).
   */
  autoSuggestToken?: number | string | null;
  /**
   * With autoSuggestToken: auto-confirm only an exact/high-confidence match;
   * otherwise leave suggestions open for a one-tap confirm.
   */
  autoConfirmExactMatch?: boolean;
  /** Lets a sticky action hide while this field's suggestion list is open. */
  onSuggestionsVisibilityChange?: (open: boolean) => void;
  /** Slightly tighter label spacing for the compact homepage quote form. */
  dense?: boolean;
  compactHomepage?: boolean;
};

/** Bold the part of a suggestion that matches what the customer typed. */
function highlightMatch(text: string, query: string) {
  const q = query.trim();
  if (q.length < 2) return text;
  const at = text.toLowerCase().indexOf(q.toLowerCase());
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <mark data-suggestion-match>{text.slice(at, at + q.length)}</mark>
      {text.slice(at + q.length)}
    </>
  );
}

function suggestionKind(text: string): "airport" | "station" | "place" {
  if (/\bairport\b/i.test(text)) return "airport";
  if (/\b(station|bus centre|coach)\b/i.test(text)) return "station";
  return "place";
}

export default function AddressInput({
  id,
  name,
  value,
  onChange,
  label,
  placeholder,
  helperText,
  reserveHelperSpace = true,
  required = true,
  action,
  startAdornment = null,
  airportCode = "",
  disableAutoScroll = true,
  onSelectAddress,
  onSelectPlace,
  requireSuggestion = false,
  confirmedPlace = null,
  restoredHint = false,
  onClear,
  selectionError,
  needsCompletion = false,
  suggestionsPlacement = "below",
  hideLabel = false,
  className = "",
  autoSuggestToken = null,
  autoConfirmExactMatch = false,
  onSuggestionsVisibilityChange,
  dense = false,
  compactHomepage = false,
}: AddressInputProps) {
  const autocompleteEnabled = isGooglePlacesEnabled();
  const containerRef = useRef<HTMLDivElement>(null);
  const suggestionListRef = useRef<HTMLUListElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const houseInputRef = useRef<HTMLInputElement>(null);
  const selectedPlaceRef = useRef<SelectedPlace | null>(null);
  const selectPredictionRef = useRef<(prediction: AddressPrediction) => Promise<void>>(
    async () => undefined,
  );
  const lastAutoSuggestTokenRef = useRef<number | string | null>(null);
  const [suggestions, setSuggestions] = useState<AddressPrediction[]>([]);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [needsHouseNumber, setNeedsHouseNumber] = useState(false);
  const [houseOrBuilding, setHouseOrBuilding] = useState("");
  const [lockedPostcode, setLockedPostcode] = useState<string | null>(null);
  const debounceRef = useRef<number | null>(null);
  const suggestionRequestIdRef = useRef(0);
  const suggestionAbortRef = useRef<AbortController | null>(null);
  const hintId = useId();
  const listboxId = useId();
  const houseHintId = useId();
  const showAbove = suggestionsPlacement === "above";

  const cancelSuggestionSearch = useCallback(() => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    suggestionAbortRef.current?.abort();
    suggestionRequestIdRef.current += 1;
  }, []);

  useEffect(() => cancelSuggestionSearch, [cancelSuggestionSearch]);

  // Keep internal selection in sync with parent-confirmed / restored places.
  useEffect(() => {
    if (confirmedPlace?.placeId?.trim() && confirmedPlace.formattedAddress?.trim()) {
      selectedPlaceRef.current = confirmedPlace;
      return;
    }
    if (!confirmedPlace?.placeId?.trim()) {
      // Parent cleared confirmation (edit / clear) — drop local selection.
      if (!value.trim()) {
        selectedPlaceRef.current = null;
      } else if (!selectedPlaceRef.current?.placeId?.trim()) {
        selectedPlaceRef.current = null;
      }
    }
  }, [confirmedPlace, value]);

  useEffect(() => {
    function dismissOutside(event: Event) {
      const target = event.target as Node;
      if (containerRef.current?.contains(target) || suggestionListRef.current?.contains(target)) {
        return;
      }
      cancelSuggestionSearch();
      setSuggestionsOpen(false);
    }

    document.addEventListener("focusin", dismissOutside);
    document.addEventListener("mousedown", dismissOutside);
    document.addEventListener("touchstart", dismissOutside);
    return () => {
      document.removeEventListener("focusin", dismissOutside);
      document.removeEventListener("mousedown", dismissOutside);
      document.removeEventListener("touchstart", dismissOutside);
    };
  }, [cancelSuggestionSearch]);

  // Start again from scratch when the airport setting CHANGES. Not when the box first starts up: there is
  // nothing to clear then, and anything typed in the box's first moments would have its search cancelled,
  // so no suggestions came until another key was pressed.
  const airportCodeSeenRef = useRef(airportCode);
  useEffect(() => {
    if (airportCodeSeenRef.current === airportCode) {
      return;
    }
    airportCodeSeenRef.current = airportCode;
    cancelSuggestionSearch();
    setSuggestions([]);
    setSuggestionsOpen(false);
    setNeedsHouseNumber(false);
    setHouseOrBuilding("");
    setLockedPostcode(null);
  }, [airportCode, cancelSuggestionSearch]);

  const requestSuggestions = useCallback(
    (query: string, options?: { autoConfirmExact?: boolean }) => {
      if (!autocompleteEnabled) {
        return;
      }

      const trimmed = query.trim();
      suggestionAbortRef.current?.abort();
      const requestId = ++suggestionRequestIdRef.current;
      if (trimmed.length < 3) {
        setSuggestions([]);
        setSuggestionsOpen(false);
        setNeedsHouseNumber(false);
        return;
      }

      const controller = new AbortController();
      suggestionAbortRef.current = controller;
      void fetchAddressPredictionsDetailed(trimmed, airportCode, controller.signal)
        .then((result) => {
          if (requestId !== suggestionRequestIdRef.current) {
            return;
          }
          if (options?.autoConfirmExact) {
            const exact = result.predictions.find((prediction) =>
              isHighConfidenceAddressMatch(trimmed, prediction),
            );
            if (exact) {
              void selectPredictionRef.current(exact);
              return;
            }
          }

          setSuggestions(result.predictions);
          setSuggestionsOpen(result.predictions.length > 0);
          setNeedsHouseNumber(result.needsHouseNumber);
          if (result.needsHouseNumber && result.postcode) {
            setLockedPostcode(result.postcode);
            window.requestAnimationFrame(() => {
              houseInputRef.current?.focus({ preventScroll: true });
            });
          } else if (!result.needsHouseNumber) {
            setLockedPostcode(null);
          }

          setLoadError(
            result.unavailable
              ? requireSuggestion
                ? "Address suggestions are unavailable right now. Please try again shortly."
                : "Address suggestions are unavailable right now. Enter your address manually."
              : result.predictions.length === 0 && !result.needsHouseNumber
                ? requireSuggestion
                  ? "No matching addresses found — try a fuller street, hotel or airport name."
                  : "No matching addresses found — keep typing or enter your full address manually."
                : null,
          );

          // Avoid scrollIntoView on suggestion updates — it causes mobile page jump.
          if (
            result.predictions.length > 0 &&
            !disableAutoScroll &&
            !showAbove &&
            typeof window !== "undefined" &&
            window.matchMedia("(min-width: 768px)").matches
          ) {
            window.requestAnimationFrame(() => {
              containerRef.current?.scrollIntoView({
                block: "nearest",
                inline: "nearest",
                behavior: "smooth",
              });
            });
          }
        })
        .catch((error: unknown) => {
          if (requestId !== suggestionRequestIdRef.current) {
            return;
          }
          if (
            (error instanceof DOMException && error.name === "AbortError") ||
            (error instanceof Error && error.name === "AbortError")
          ) {
            return;
          }
          setSuggestions([]);
          setSuggestionsOpen(false);
          setNeedsHouseNumber(false);
          setLoadError(
            requireSuggestion
              ? "Address suggestions are unavailable right now. Please try again shortly."
              : "Address suggestions are unavailable right now. Enter your address manually.",
          );
        });
    },
    [airportCode, autocompleteEnabled, disableAutoScroll, requireSuggestion, showAbove],
  );

  // Parent-driven search after WhatsApp extract (or similar) — open suggestions for one-tap confirm.
  useEffect(() => {
    if (autoSuggestToken == null || autoSuggestToken === "") return;
    if (lastAutoSuggestTokenRef.current === autoSuggestToken) return;
    lastAutoSuggestTokenRef.current = autoSuggestToken;
    if (confirmedPlace?.placeId?.trim()) return;
    const query = value.trim();
    if (query.length < 3 || !autocompleteEnabled) return;
    const timer = window.setTimeout(() => {
      requestSuggestions(query, { autoConfirmExact: autoConfirmExactMatch });
    }, 40);
    return () => window.clearTimeout(timer);
  }, [
    autoSuggestToken,
    autoConfirmExactMatch,
    autocompleteEnabled,
    confirmedPlace?.placeId,
    requestSuggestions,
    value,
  ]);

  function clearSelectionOnType(next: string) {
    if (!requireSuggestion) {
      return;
    }

    const previous = selectedPlaceRef.current;
    const previousCore =
      previous?.route?.trim() ||
      previous?.formattedAddress.replace(/^\d+[a-zA-Z]?\s+/, "").split(",")[0]?.trim() ||
      "";
    const canKeepSelection =
      Boolean(previous?.placeId) &&
      previousCore.length >= 4 &&
      next
        .toLowerCase()
        .includes(previousCore.toLowerCase().slice(0, Math.min(previousCore.length, 18)));

    if (canKeepSelection && previous) {
      const numberMatch = next.match(/^(\d+[a-zA-Z]?)\b/);
      const refined: SelectedPlace = {
        ...previous,
        // Keep the structured postal address for area/geo checks — only the
        // visible display line tracks what the customer is typing.
        formattedAddress: previous.formattedAddress || next,
        displayAddress: next,
        streetNumber: numberMatch?.[1] ?? previous.streetNumber ?? null,
      };
      selectedPlaceRef.current = refined;
      onSelectPlace?.(refined);
      return;
    }

    selectedPlaceRef.current = null;
    onSelectPlace?.({
      placeId: "",
      formattedAddress: next,
      displayAddress: next,
      placeName: null,
      lat: null,
      lng: null,
      countryCode: null,
      postalCode: null,
      streetNumber: null,
      route: null,
      locality: null,
    });
  }

  function handleChange(event: React.ChangeEvent<HTMLInputElement>) {
    const next = event.target.value;
    setLoadError(null);
    onChange(next);
    clearSelectionOnType(next);

    if (!isPureFullNorthernIrelandPostcodeQuery(next)) {
      setNeedsHouseNumber(false);
      setHouseOrBuilding("");
      setLockedPostcode(null);
    }

    cancelSuggestionSearch();
    setSuggestions([]);
    setSuggestionsOpen(false);
    debounceRef.current = window.setTimeout(() => {
      requestSuggestions(next);
    }, 220);
  }

  function handleHouseChange(event: React.ChangeEvent<HTMLInputElement>) {
    const nextHouse = event.target.value;
    setHouseOrBuilding(nextHouse);
    setLoadError(null);

    const postcode = lockedPostcode ?? value.trim();
    const composed = nextHouse.trim() ? `${nextHouse.trim()} ${postcode}` : postcode;
    onChange(composed);
    clearSelectionOnType(composed);

    if (debounceRef.current) {
      window.clearTimeout(debounceRef.current);
    }

    debounceRef.current = window.setTimeout(() => {
      if (nextHouse.trim().length >= 1) {
        requestSuggestions(composed);
      } else {
        setSuggestions([]);
        setSuggestionsOpen(false);
        setNeedsHouseNumber(true);
      }
    }, 180);
  }

  function handleClear() {
    cancelSuggestionSearch();
    selectedPlaceRef.current = null;
    setSuggestions([]);
    setSuggestionsOpen(false);
    setLoadError(null);
    setNeedsHouseNumber(false);
    setHouseOrBuilding("");
    setLockedPostcode(null);
    if (onClear) {
      onClear();
    } else {
      onChange("");
      if (requireSuggestion) {
        onSelectPlace?.({
          placeId: "",
          formattedAddress: "",
          displayAddress: "",
          placeName: null,
          lat: null,
          lng: null,
          countryCode: null,
          postalCode: null,
          streetNumber: null,
          route: null,
          locality: null,
        });
      }
    }
    inputRef.current?.focus({ preventScroll: true });
  }

  async function handleSelect(prediction: AddressPrediction) {
    cancelSuggestionSearch();
    setSuggestionsOpen(false);
    setSuggestions([]);
    setNeedsHouseNumber(false);
    setHouseOrBuilding("");
    setLockedPostcode(null);

    const place = await fetchSelectedPlaceDetails(
      prediction.placeId,
      airportCode,
      value,
      prediction.mainText,
    );
    if (place) {
      const typedNumber = value.trim().match(/^(\d+[a-zA-Z]?)\b/)?.[1];
      const postal = place.formattedAddress;
      const resolvedHasNumber = hasLeadingStreetNumber(postal);
      const suggestionHasNumber = hasLeadingStreetNumber(prediction.description);
      const postalWithNumber =
        typedNumber && !resolvedHasNumber && suggestionHasNumber
          ? prediction.description
          : postal;

      // Never treat a street-line suggestion ("18 Example Avenue") as a
      // venue name — that duplicates Ave/Avenue (and Rd/Road) onto the postal.
      const suggestionName = prediction.mainText?.trim() || "";
      const suggestionIsStreetLine = looksLikeStreetAddressLine(suggestionName);
      const apiPlaceName = place.placeName?.trim() || "";
      const apiNameIsStreetLine = looksLikeStreetAddressLine(apiPlaceName);

      let placeName: string | null = null;
      if (apiPlaceName && !apiNameIsStreetLine) {
        placeName = apiPlaceName;
      } else if (suggestionName && !suggestionIsStreetLine) {
        // A landmark already written into the formatted address ("Belfast City
        // Hall, Belfast BT1 5JD") is still the building identifier. Road-only
        // lines stay incomplete so a street without a number is not accepted.
        placeName = venueNameForPlace(suggestionName, place.locality);
      }

      const resolvedDisplay = buildDisplayAddress(placeName, postalWithNumber);
      let nextPlace: SelectedPlace = {
        ...place,
        formattedAddress: postalWithNumber,
        displayAddress: resolvedDisplay,
        placeName,
        streetNumber: place.streetNumber || typedNumber || null,
      };
      // Ideal/GetAddress picks often omit lat/lng — geocode so Quick Quote /
      // TripMap can measure the route (BFS distance floor needs miles).
      if (
        (typeof nextPlace.lat !== "number" || typeof nextPlace.lng !== "number") &&
        resolvedDisplay.trim().length >= 8
      ) {
        const coords = await geocodePickupAddress(resolvedDisplay);
        if (coords) {
          nextPlace = { ...nextPlace, lat: coords.lat, lng: coords.lng };
        }
      }
      const display = placeDisplayText(nextPlace);
      nextPlace = { ...nextPlace, displayAddress: display };
      selectedPlaceRef.current = nextPlace;
      onChange(display);
      onSelectAddress?.(display);
      onSelectPlace?.(nextPlace);
      setLoadError(null);
      return;
    }

    const formatted = await fetchPlaceDetails(
      prediction.placeId,
      airportCode,
      value,
      prediction.mainText,
    );
    const nextAddress =
      formatted ?? buildDisplayAddress(prediction.mainText, prediction.description);
    const typedNumber = value.trim().match(/^(\d+[a-zA-Z]?)\b/)?.[1];
    let nextPlace: SelectedPlace = {
      placeId: prediction.placeId,
      formattedAddress: prediction.description,
      displayAddress: nextAddress,
      placeName: prediction.mainText || null,
      lat: null,
      lng: null,
      countryCode: null,
      postalCode: null,
      streetNumber: typedNumber ?? null,
      route: null,
      locality: null,
    };
    if (nextAddress.trim().length >= 8) {
      const coords = await geocodePickupAddress(nextAddress);
      if (coords) {
        nextPlace = { ...nextPlace, lat: coords.lat, lng: coords.lng };
      }
    }
    const display = placeDisplayText(nextPlace);
    nextPlace = { ...nextPlace, displayAddress: display };
    selectedPlaceRef.current = nextPlace;
    onChange(display);
    onSelectAddress?.(display);
    onSelectPlace?.(nextPlace);
    setLoadError(null);
  }
  selectPredictionRef.current = handleSelect;

  const showSuggestions = suggestionsOpen && suggestions.length > 0;

  useEffect(() => {
    onSuggestionsVisibilityChange?.(showSuggestions);
    return () => {
      if (showSuggestions) onSuggestionsVisibilityChange?.(false);
    };
  }, [onSuggestionsVisibilityChange, showSuggestions]);
  const showHouseStep = needsHouseNumber || Boolean(lockedPostcode && houseOrBuilding);
  const hasConfirmedSelection = Boolean(confirmedPlace?.placeId?.trim());
  const placeComplete = requireSuggestion
    ? hasConfirmedSelection
    : Boolean(value.trim());
  const showNeedsCompletion =
    needsCompletion && !selectionError && !loadError && !placeComplete;
  const hintMessage =
    selectionError ??
    loadError ??
    (restoredHint && hasConfirmedSelection
      ? "Using your previous address — edit or clear to choose a different one."
      : hasConfirmedSelection && requireSuggestion
        ? "Address confirmed — edit to choose a different one."
        : showNeedsCompletion && requireSuggestion
          ? "Required — type, then tap a suggestion from the list."
        : autocompleteEnabled
          ? helperText ??
            (requireSuggestion
              ? "Type your address, then tap a suggestion from the list — typing alone is not enough."
              : "Type a street, hotel or landmark — or a postcode, then your house number.")
          : "Enter your full address including town and postcode");

  const hintToneClass =
    selectionError || loadError
      ? "text-red-300"
      : showNeedsCompletion
        ? "text-emerald/85"
      : restoredHint && hasConfirmedSelection
        ? "text-emerald/80"
        : "quote-secondary";

  const fieldShellRef = useRef<HTMLDivElement>(null);
  const [overlayStyle, setOverlayStyle] = useState<CSSProperties | undefined>(undefined);

  const updateOverlayPosition = useCallback(() => {
    if (!showSuggestions || !fieldShellRef.current) {
      setOverlayStyle(undefined);
      return;
    }
    const rect = fieldShellRef.current.getBoundingClientRect();
    const visual = window.visualViewport;
    const offsetTop = visual?.offsetTop ?? 0;
    const offsetLeft = visual?.offsetLeft ?? 0;
    const layoutTop = rect.top + offsetTop;
    const layoutBottom = rect.bottom + offsetTop;
    const viewportTop = offsetTop;
    const viewportBottom = offsetTop + (visual?.height ?? window.innerHeight);
    const quoteBarRaw = getComputedStyle(document.documentElement)
      .getPropertyValue("--homepage-quote-bar")
      .trim();
    const quoteBar = quoteBarRaw.endsWith("px") ? Number.parseFloat(quoteBarRaw) : 0;
    const reservedBelow = Number.isFinite(quoteBar) ? quoteBar : 0;
    const spaceBelow = viewportBottom - rect.bottom - 12 - reservedBelow;
    const spaceAbove = rect.top - viewportTop - 12;
    const placeAbove = showAbove || (spaceBelow < 160 && spaceAbove > spaceBelow);
    const maxHeight = Math.max(120, Math.min(placeAbove ? spaceAbove : spaceBelow, 16 * 16));
    setOverlayStyle((prev) => {
      const next: CSSProperties = placeAbove
        ? {
            position: "fixed",
            left: rect.left + offsetLeft,
            width: rect.width,
            bottom: window.innerHeight - layoutTop + 6,
            maxHeight,
            zIndex: 90,
          }
        : {
            position: "fixed",
            left: rect.left + offsetLeft,
            width: rect.width,
            top: layoutBottom + 6,
            maxHeight,
            zIndex: 90,
          };
      if (
        prev &&
        prev.position === next.position &&
        prev.left === next.left &&
        prev.width === next.width &&
        prev.top === next.top &&
        prev.bottom === next.bottom &&
        prev.maxHeight === next.maxHeight
      ) {
        return prev;
      }
      return next;
    });
  }, [showAbove, showSuggestions]);

  useLayoutEffect(() => {
    if (!showSuggestions) {
      setOverlayStyle(undefined);
      return;
    }
    updateOverlayPosition();
    window.addEventListener("resize", updateOverlayPosition);
    window.addEventListener("scroll", updateOverlayPosition, true);
    const visual = window.visualViewport;
    visual?.addEventListener("resize", updateOverlayPosition);
    visual?.addEventListener("scroll", updateOverlayPosition);
    return () => {
      window.removeEventListener("resize", updateOverlayPosition);
      window.removeEventListener("scroll", updateOverlayPosition, true);
      visual?.removeEventListener("resize", updateOverlayPosition);
      visual?.removeEventListener("scroll", updateOverlayPosition);
    };
  }, [showAbove, showSuggestions, updateOverlayPosition, suggestions.length, value]);

  const suggestionList = showSuggestions ? (
    <ul
      ref={suggestionListRef}
      id={listboxId}
      role="listbox"
      style={overlayStyle}
      className={`address-suggestions address-suggestions-overlay overflow-y-auto overscroll-contain rounded-xl border border-[#244B70] bg-[#0B2748] shadow-xl shadow-black/25 ${
        overlayStyle
          ? "z-[90]"
          : showAbove
            ? "absolute left-0 right-0 bottom-[calc(100%+0.35rem)] z-[90] max-h-[min(40vh,16rem)]"
            : "absolute left-0 right-0 top-[calc(100%+0.35rem)] z-[80] max-h-[min(40vh,16rem)]"
      }`}
    >
      {suggestions.map((prediction, index) => (
        <li key={`${prediction.placeId}-${index}`} role="option">
          <button
            type="button"
            data-suggestion-kind={suggestionKind(`${prediction.mainText} ${prediction.secondaryText ?? ""}`)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void handleSelect(prediction)}
            className="block min-h-[3.25rem] w-full px-4 py-3.5 text-left transition-colors hover:bg-emerald/15 active:bg-emerald/20 focus-visible:bg-emerald/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald"
          >
            <span className="block truncate text-base font-semibold leading-snug text-white" data-suggestion-main>
              {highlightMatch(prediction.mainText, value)}
            </span>
            {prediction.secondaryText ? (
              <span className="mt-0.5 block truncate text-sm leading-snug text-[#C4D3E5]">
                {prediction.secondaryText}
              </span>
            ) : null}
          </button>
        </li>
      ))}
      <li role="presentation" className="hidden" data-powered-by-google aria-hidden="true">
        powered by Google
      </li>
    </ul>
  ) : null;

  return (
    <div
      ref={containerRef}
      className={`relative min-w-0 ${showSuggestions || showHouseStep ? "z-30" : "z-10"} ${className}`}
    >
      {hideLabel ? (
        <label htmlFor={id} className="sr-only">
          {label}
        </label>
      ) : (
        <div className={`${dense ? "mb-1" : "mb-1.5"} flex items-center justify-between gap-3`}>
          <label htmlFor={id} className="form-label !text-[#dce4ee]">
            {label}
          </label>
          {action}
        </div>
      )}

      <div className="relative min-w-0" ref={fieldShellRef}>
        <div
          className={addressFieldShellClass({
            hasError: Boolean(selectionError || loadError),
            needsCompletion: showNeedsCompletion,
            isComplete: placeComplete,
            isActiveUi: showSuggestions || showHouseStep,
          })}
        >
          <div className="relative">
            {startAdornment ? (
              <div className="absolute left-1 top-1/2 z-[1] flex -translate-y-1/2 items-center">
                {startAdornment}
              </div>
            ) : null}
            <input
              ref={inputRef}
              id={id}
              name={name}
              type="text"
              required={required}
              autoComplete="street-address"
              value={value}
              onChange={handleChange}
              onFocus={() => {
                if (suggestions.length > 0) {
                  setSuggestionsOpen(true);
                } else if (value.trim().length >= 3) {
                  requestSuggestions(value);
                }
              }}
              placeholder={placeholder}
              title={value || undefined}
              aria-describedby={hintId}
              aria-expanded={showSuggestions}
              aria-controls={listboxId}
              aria-autocomplete="list"
              role="combobox"
              className={`address-input box-border ${compactHomepage ? "h-11 py-2" : "h-12 py-3"} w-full min-w-0 border-0 bg-transparent pr-11 text-base leading-normal text-white placeholder:text-white/70 outline-none truncate ${
                startAdornment ? "pl-12" : "pl-4"
              }`}
            />
            {value ? (
              <button
                type="button"
                onClick={handleClear}
                aria-label="Clear address"
                className="absolute right-2 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-white/80 transition-colors hover:bg-white/10 hover:text-white"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden>
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            ) : null}
          </div>

          {/* Reserved slot so postcode house-number step doesn't yank the whole form as hard. */}
          <div
            className={`grid transition-[grid-template-rows] duration-200 ease-out ${
              showHouseStep ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
            }`}
          >
            <div className="min-h-0 overflow-hidden">
              <div className="border-t border-white/10 bg-white/5 px-3 py-3">
                <label
                  htmlFor={`${id}-house`}
                  className="mb-1.5 block form-label"
                >
                  House number or building name
                </label>
                <input
                  ref={houseInputRef}
                  id={`${id}-house`}
                  type="text"
                  inputMode="text"
                  autoComplete="off"
                  value={houseOrBuilding}
                  onChange={handleHouseChange}
                  placeholder="e.g. 7 or Flat 2"
                  aria-describedby={houseHintId}
                  tabIndex={showHouseStep ? 0 : -1}
                  className="box-border h-12 w-full min-w-0 rounded-lg border border-white/15 bg-white px-4 text-base font-semibold text-navy placeholder:font-normal placeholder:text-navy/35 outline-none focus:border-emerald focus:ring-1 focus:ring-emerald/40"
                />
                <p id={houseHintId} className="quote-secondary mt-1.5 min-h-[1rem] text-xs">
                  {lockedPostcode
                    ? `Finding addresses at ${lockedPostcode} — type your number, then tap your address.`
                    : "Type your house number or building name, then tap your address."}
                </p>
              </div>
            </div>
          </div>
        </div>

        {suggestionList && overlayStyle?.position === "fixed" && typeof document !== "undefined"
          ? createPortal(suggestionList, document.body)
          : suggestionList}
      </div>

      {hintMessage || reserveHelperSpace ? (
        <p
          id={hintId}
          className={`text-xs leading-snug ${hintToneClass} ${
            reserveHelperSpace ? "mt-1.5 min-h-[2.5rem]" : hintMessage ? "mt-1.5" : ""
          }`}
        >
          {hintMessage}
        </p>
      ) : (
        <p id={hintId} className="sr-only">
          {hintMessage}
        </p>
      )}
    </div>
  );
}
