"use client";

/**
 * Date / time box for the Concerts & Events request form.
 *
 * The same control as the one inside BespokeRequestForm (Business Class), kept as its own copy so
 * the Business Class form file stays byte-for-byte unchanged (it is pinned by the golf isolation
 * guard, scripts/check-golf-ads-isolation.ts). Phones and tablets on Design 3 get the dd/mm/yy
 * date over the phone's own calendar and the Design 3 hour/minute selector; desktop and the
 * classic mobile design keep the browser's own date and time boxes.
 */
import { Calendar, Clock } from "lucide-react";
import EventTimePicker from "@/components/EventTimePicker";

const inputClass =
  "mt-1.5 block min-h-12 w-full min-w-0 rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-base text-white placeholder:text-white/30 outline-none transition-colors focus:border-emerald/50 focus:ring-1 focus:ring-emerald/30";
const labelClass = "block text-sm font-semibold text-white";

function shortUkDate(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return "Select date";
  const [year, month, day] = value.split("-");
  return `${day}/${month}/${year.slice(-2)}`;
}

function openNativePicker(input: HTMLInputElement & { showPicker?: () => void }) {
  if (typeof input.showPicker !== "function") return;
  try {
    input.showPicker();
  } catch {
    // Not allowed without a user gesture — the phone opens it on tap anyway.
  }
}

export type EventScheduleFieldProps = {
  id: string;
  kind: "date" | "time";
  label: string;
  value: string;
  onChange: (value: string) => void;
  design3: boolean;
  invalid: boolean;
  describedBy?: string;
  min?: string;
};

export default function EventScheduleField({ id, kind, label, value, onChange, design3, invalid, describedBy, min }: EventScheduleFieldProps) {
  const Icon = kind === "date" ? Calendar : Clock;
  if (!design3) {
    return (
      <>
        <label className={labelClass} htmlFor={id}>
          {label}
        </label>
        <input id={id} type={kind} min={min} className={`${inputClass} [color-scheme:light]`} value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={invalid} aria-describedby={describedBy} />
      </>
    );
  }
  return (
    <>
      {kind === "date" ? (
        <label className={labelClass} htmlFor={id}>
          {label}
        </label>
      ) : (
        <span className={labelClass}>{label}</span>
      )}
      <div
        id={kind === "time" ? id : undefined}
        data-bespoke-schedule={kind}
        data-schedule-control={kind === "time" ? "time" : undefined}
        data-invalid={invalid || undefined}
        className="relative mt-1.5 h-[52px] w-full min-w-0 overflow-hidden rounded-xl border border-white/10 bg-white/5 focus-within:border-emerald/50 focus-within:ring-1 focus-within:ring-emerald/30"
      >
        <Icon className="pointer-events-none absolute left-3 top-1/2 z-10 -translate-y-1/2 text-emerald" size={18} strokeWidth={1.8} aria-hidden="true" />
        {kind === "date" ? (
          <>
            <span data-bespoke-schedule-text data-empty={!value || undefined} aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-[2.6rem] right-3 flex items-center text-base font-bold text-white">
              {shortUkDate(value)}
            </span>
            <input
              id={id}
              type="date"
              min={min}
              value={value}
              onChange={(e) => onChange(e.target.value)}
              onClick={(e) => openNativePicker(e.currentTarget)}
              aria-invalid={invalid}
              aria-describedby={describedBy}
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0 [color-scheme:light]"
            />
          </>
        ) : (
          <EventTimePicker idBase={`${id}-d3`} value={value} label={label} onChange={onChange} headingText={`Select ${label.toLowerCase()}`} confirmLabelText={`Confirm ${label.toLowerCase()}`} />
        )}
      </div>
    </>
  );
}
