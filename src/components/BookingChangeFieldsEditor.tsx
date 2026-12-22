"use client";

/**
 * The fields a booking change can touch. Used by the customer's "Request a Booking Change" form and by the
 * owner's "Amend and Propose Alternative", so both always offer the same choices.
 */
import AddressInput from "@/components/AddressInput";
import { PLACES_LOOKUP_A2A } from "@/lib/selected-place";
import {
  BOOKING_CHANGE_MAX_CHILD_SEATS,
  BOOKING_CHANGE_MAX_PASSENGERS,
  BOOKING_CHANGE_MAX_SUITCASES,
  canReportFlightDelay,
  type BookingChangeFields,
  type BookingChangeJourney,
} from "../../shared/booking-change";

export type ChangeForm = {
  tripDate: string;
  tripTime: string;
  pickupLabel: string;
  dropoffLabel: string;
  returnDate: string;
  returnTime: string;
  passengers: number;
  suitcases: number;
  childSeats: number;
  childSeatNotes: string;
  flightNumber: string;
  returnFlightNumber: string;
  mobileNumber: string;
  otherRequirements: string;
  pickupChosen: boolean;
  dropoffChosen: boolean;
};

export function changeFormFrom(journey: Partial<BookingChangeJourney>, changes: BookingChangeFields = {}): ChangeForm {
  const j = { ...journey, ...changes };
  return {
    tripDate: j.tripDate ?? "",
    tripTime: (j.tripTime ?? "").slice(0, 5),
    pickupLabel: j.pickupLabel ?? "",
    dropoffLabel: j.dropoffLabel ?? "",
    returnDate: j.returnDate ?? "",
    returnTime: (j.returnTime ?? "").slice(0, 5),
    passengers: j.passengers ?? 1,
    suitcases: j.suitcases ?? 0,
    childSeats: j.childSeats ?? 0,
    childSeatNotes: j.childSeatNotes ?? "",
    flightNumber: j.flightNumber ?? "",
    returnFlightNumber: j.returnFlightNumber ?? "",
    mobileNumber: j.mobileNumber ?? "",
    otherRequirements: changes.otherRequirements ?? "",
    pickupChosen: true,
    dropoffChosen: true,
  };
}

/** What is sent. The server keeps only the values that differ from the booking. */
export function changeFormPayload(form: ChangeForm, returnJourney: boolean): BookingChangeFields {
  const { pickupChosen: _p, dropoffChosen: _d, returnDate, returnTime, returnFlightNumber, ...rest } = form;
  void _p;
  void _d;
  return {
    ...rest,
    pickupLabel: rest.pickupLabel.trim(),
    dropoffLabel: rest.dropoffLabel.trim(),
    ...(returnJourney ? { returnDate, returnTime, returnFlightNumber } : {}),
  };
}

const field =
  "quote-text-input min-h-12 w-full rounded-xl border border-white/15 bg-navy px-3 text-base text-white placeholder:text-white/35 disabled:opacity-60";
const label = "mb-1.5 block text-sm text-white/75";
const heading = "text-sm font-semibold text-white";

export default function BookingChangeFieldsEditor({
  idPrefix,
  form,
  onChange,
  returnJourney,
  showFlight,
  journeyLocked = false,
  showMobile = true,
  notesLabel = "Any other requirements",
  dark = false,
}: {
  idPrefix: string;
  form: ChangeForm;
  /** Takes an update rather than a value: an address lookup can finish after another field was edited. */
  onChange: (update: (current: ChangeForm) => ChangeForm) => void;
  returnJourney: boolean;
  showFlight: boolean;
  /** Past the cancellation deadline: only minor changes. The date, airport and addresses are not offered. */
  journeyLocked?: boolean;
  showMobile?: boolean;
  notesLabel?: string;
  /** The dashboard is dark; the customer page is light. Sets the date and time picker icons to suit. */
  dark?: boolean;
}) {
  const showDelay = canReportFlightDelay(form);
  const id = (name: string) => `${idPrefix}-${name}`;
  const set = (patch: Partial<ChangeForm>) => onChange((current) => ({ ...current, ...patch }));
  const input = (name: keyof ChangeForm, text: string, type = "text", extra: Record<string, unknown> = {}) => (
    <div className="min-w-0">
      <label htmlFor={id(name)} className={label}>{text}</label>
      <input id={id(name)} name={name} type={type} className={field} value={String(form[name])} onChange={(e) => set({ [name]: e.target.value } as Partial<ChangeForm>)} autoComplete="off" {...extra} />
    </div>
  );
  const count = (name: "passengers" | "suitcases" | "childSeats", text: string, from: number, to: number) => (
    <div className="min-w-0">
      <label htmlFor={id(name)} className={label}>{text}</label>
      <select id={id(name)} name={name} className={field} value={form[name]} onChange={(e) => set({ [name]: Number(e.target.value) } as Partial<ChangeForm>)}>
        {Array.from({ length: to - from + 1 }, (_, i) => i + from).map((n) => <option key={n} value={n}>{n}</option>)}
      </select>
    </div>
  );
  const address = (name: "pickup" | "dropoff", text: string) => {
    const key = `${name}Label` as const;
    const chosen = `${name}Chosen` as const;
    return (
      <AddressInput
        id={id(name)}
        name={name}
        label={text}
        value={form[key]}
        onChange={(value) => set({ [key]: value, [chosen]: false } as Partial<ChangeForm>)}
        onSelectAddress={(value) => set({ [key]: value, [chosen]: true } as Partial<ChangeForm>)}
        requireSuggestion
        airportCode={PLACES_LOOKUP_A2A}
        disableAutoScroll
        className="manage-address-field"
      />
    );
  };

  return (
    <div className={`space-y-5 ${dark ? "[&_input]:[color-scheme:dark]" : "[&_.quote-secondary]:!text-[#33445a]"}`}>
      {!journeyLocked ? (
        <>
          <div className="space-y-3">
            <p className={heading}>{returnJourney ? "Outbound journey" : "Your journey"}</p>
            <div className="grid grid-cols-2 gap-3">
              {input("tripDate", "Pickup date", "date")}
              {input("tripTime", "Pickup time", "time")}
            </div>
            {address("pickup", "Pickup address")}
            {address("dropoff", "Destination")}
          </div>
          {returnJourney ? (
            <div className="space-y-3">
              <p className={heading}>Return journey</p>
              <div className="grid grid-cols-2 gap-3">
                {input("returnDate", "Return date", "date")}
                {input("returnTime", "Return time", "time")}
              </div>
            </div>
          ) : null}
        </>
      ) : showDelay ? (
        <div className="space-y-2">
          <div className={returnJourney ? "grid grid-cols-2 gap-3" : ""}>
            {input("tripTime", returnJourney ? "Outbound pickup time" : "Pickup time", "time")}
            {returnJourney ? input("returnTime", "Return pickup time", "time") : null}
          </div>
          <p className="text-sm text-white/75">If your flight is delayed, choose a later pickup time on the same day.</p>
        </div>
      ) : null}
      <div className="grid grid-cols-3 gap-3">
        {count("passengers", "Passengers", 1, BOOKING_CHANGE_MAX_PASSENGERS)}
        {count("suitcases", "Suitcases", 0, BOOKING_CHANGE_MAX_SUITCASES)}
        {count("childSeats", "Child seats", 0, BOOKING_CHANGE_MAX_CHILD_SEATS)}
      </div>
      {form.childSeats > 0 ? input("childSeatNotes", "Child seat details", "text", { placeholder: "e.g. one infant seat, one booster", maxLength: 200 }) : null}
      {showFlight ? (
        <div className={returnJourney ? "grid grid-cols-2 gap-3" : ""}>
          {input("flightNumber", "Flight number", "text", { placeholder: "e.g. EZY1234", maxLength: 16 })}
          {returnJourney ? input("returnFlightNumber", "Return flight number", "text", { placeholder: "e.g. EZY1235", maxLength: 16 }) : null}
        </div>
      ) : null}
      {showMobile ? input("mobileNumber", "Mobile number", "tel", { autoComplete: "tel", maxLength: 32 }) : null}
      <div>
        <label htmlFor={id("other")} className={label}>{notesLabel}</label>
        <textarea id={id("other")} name="otherRequirements" rows={3} maxLength={600} className={`${field} py-3`} value={form.otherRequirements} onChange={(e) => set({ otherRequirements: e.target.value })} />
      </div>
    </div>
  );
}
