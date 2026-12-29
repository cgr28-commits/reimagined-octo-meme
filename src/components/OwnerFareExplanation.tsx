"use client";

/**
 * WhatsApp Message Centre → Fare explanation (#1390, owner 29 Dec 2026).
 * One switch per channel, all off by default. Turning one on for customers takes a second tap.
 * Saving never sends a message, and no fare, offer or booking rule is changed by it.
 */
import { useEffect, useState } from "react";
import type { FareExplanationMode, FareExplanationSettings } from "../../shared/fare-explanation-settings";
import { fetchFareExplanation, saveFareExplanation, type FareExplanationReport } from "@/lib/fare-explanation-api";

type Draft = Pick<FareExplanationSettings, "whatsapp" | "email" | "phone" | "whenAbove" | "dublin">;
type Channel = "whatsapp" | "email" | "phone";

const CHANNELS: { channel: Channel; label: string; help: string; modes: { mode: FareExplanationMode; label: string }[] }[] = [
  {
    channel: "whatsapp",
    label: "WhatsApp",
    help: "The reply when a customer says the price is too high (beside your existing 5% offer), and a short note under quotations for Christmas Eve, Christmas Day, New Year’s Eve and New Year’s Day.",
    modes: [
      { mode: "off", label: "Off" },
      { mode: "owner", label: "Owner only" },
      { mode: "on", label: "On" },
    ],
  },
  {
    channel: "email",
    label: "“Quote saved” email",
    help: "A section under the Book now button, for journeys on those four dates only.",
    modes: [
      { mode: "off", label: "Off" },
      { mode: "on", label: "On" },
    ],
  },
  {
    channel: "phone",
    label: "Phone (Olivia)",
    help: "Added to prices on those four dates. Her answer to “that’s too dear” also needs the new line in her Fonio prompt.",
    modes: [
      { mode: "off", label: "Off" },
      { mode: "on", label: "On" },
    ],
  },
];

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
}

export function OwnerFareExplanation({ ownerKey }: { ownerKey: string }) {
  const [report, setReport] = useState<FareExplanationReport | null>(null);
  const [draft, setDraft] = useState<Draft>({ whatsapp: "off", email: "off", phone: "off", whenAbove: "omit", dublin: "omit" });
  const [confirmOn, setConfirmOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

  async function load() {
    const next = await fetchFareExplanation(ownerKey);
    setReport(next);
    setDraft({ whatsapp: next.settings.whatsapp, email: next.settings.email, phone: next.settings.phone, whenAbove: next.settings.whenAbove, dublin: next.settings.dublin });
  }
  useEffect(() => {
    load().catch((error) => setStatus(error instanceof Error ? error.message : "Could not load the fare explanation switches."));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey]);

  const changed = report ? CHANNELS.filter(({ channel }) => report.settings[channel] !== draft[channel]) : [];
  const turningOn = changed.some(({ channel }) => draft[channel] === "on");
  const dirty = Boolean(report) && (changed.length > 0 || report?.settings.whenAbove !== draft.whenAbove || report?.settings.dublin !== draft.dublin);

  async function save() {
    if (turningOn && !confirmOn) {
      setConfirmOn(true);
      return;
    }
    setConfirmOn(false);
    setBusy(true);
    try {
      setStatus(await saveFareExplanation(ownerKey, draft));
      await load();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section data-fare-explanation className="space-y-4 rounded-xl border border-white/15 p-4">
      <div>
        <p className="text-base font-bold text-white">Fare explanation</p>
        <p className="text-xs text-white/65">
          Why the fixed fare is worth it: 24/7 service, guaranteed collection once booked, driver’s details 24 hours before, and a price that doesn’t rise with traffic. Where the journey is inside Northern Ireland it also gives a labelled estimate of the maximum meter fare. Prices and your 5% offer don’t change.
        </p>
      </div>

      {/* At the top: at the foot of the panel the owner saw only locked buttons (29 Dec 2026). */}
      {!report && !status ? <p role="status" data-panel-loading className="text-sm text-white/80">Loading your settings…</p> : null}
      {!report && status ? (
        <div data-panel-load-failed className="space-y-2 rounded-lg border border-[#e0b44c] bg-[#fff4d6] p-3">
          <p role="alert" className="text-sm font-semibold text-[#5c3d00]">{status}</p>
          <button
            type="button"
            onClick={() => {
              setStatus("");
              load().catch((error) => setStatus(error instanceof Error ? error.message : "Could not load the fare explanation switches."));
            }}
            className="min-h-11 rounded-lg border border-[#5c3d00] bg-white px-4 text-sm font-bold text-[#5c3d00]"
          >
            Try again
          </button>
        </div>
      ) : null}

      {CHANNELS.map(({ channel, label, help, modes }) => (
        <div key={channel} className="space-y-2">
          <p className="text-sm font-bold text-white">{label}</p>
          <p className="text-xs text-white/65">{help}</p>
          <div role="radiogroup" aria-label={label} className="flex gap-2">
            {modes.map((m) => {
              const selected = draft[channel] === m.mode;
              return (
                <button
                  key={m.mode}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-fare-explanation-mode={`${channel}-${m.mode}`}
                  disabled={!report || busy}
                  onClick={() => {
                    setConfirmOn(false);
                    setStatus("");
                    setDraft({ ...draft, [channel]: m.mode });
                  }}
                  className={`flex min-h-11 flex-1 items-center justify-center whitespace-nowrap rounded-lg border px-1 text-sm font-bold text-white disabled:opacity-60 ${selected ? "border-2 border-[#2FBF4A] bg-[#2FBF4A]/15" : "border-white/20"}`}
                >
                  {m.label}
                </button>
              );
            })}
          </div>
        </div>
      ))}

      <label className="flex min-h-11 items-start gap-3 rounded-lg border border-white/20 p-3 text-sm text-white">
        <input
          type="checkbox"
          data-fare-explanation-when-above
          className="mt-0.5 h-5 w-5 flex-none accent-[#2FBF4A]"
          disabled={!report || busy}
          checked={draft.whenAbove === "omit"}
          onChange={(event) => {
            setStatus("");
            setDraft({ ...draft, whenAbove: event.target.checked ? "omit" : "show" });
          }}
        />
        <span>
          <span className="block font-bold">Northern Ireland journeys: leave the meter figure out when your fare is higher</span>
          <span className="mt-1 block text-xs text-white/65">
            Ticked (your choice, 29 Dec): when your price is above the estimate, which is most short journeys, customers get your fixed price and the four points only. Unticked: they see the estimate either way.
          </span>
        </span>
      </label>

      <div className="space-y-2 rounded-lg border border-white/20 p-3">
        <p className="text-sm font-bold text-white">Belfast ⇄ Dublin illustration</p>
        <p className="text-xs text-white/65">
          City or airport, both ways. What Northern Ireland meter rates would come to over the whole route, labelled as not a real cross-border fare. “If lower” leaves it out when your fare is above it. This doesn’t change Northern Ireland journeys, and WhatsApp, email or phone must be on above.
        </p>
        <div role="radiogroup" aria-label="Belfast and Dublin illustration" className="flex gap-2">
          {([["off", "Off"], ["omit", "If lower"], ["show", "Always"]] as const).map(([mode, label]) => {
            const selected = draft.dublin === mode;
            return (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={selected}
                data-fare-explanation-dublin={mode}
                disabled={!report || busy}
                onClick={() => {
                  setStatus("");
                  setDraft({ ...draft, dublin: mode });
                }}
                className={`flex min-h-11 flex-1 items-center justify-center whitespace-nowrap rounded-lg border px-1 text-sm font-bold text-white disabled:opacity-60 ${selected ? "border-2 border-[#2FBF4A] bg-[#2FBF4A]/15" : "border-white/20"}`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {report && !report.ownerReady && draft.whatsapp === "owner" ? (
        <p className="rounded-lg border border-[#e0b44c] bg-[#fff4d6] px-3 py-2 text-xs font-semibold text-[#5c3d00]">
          Your verified owner mobile isn’t set on the server yet, so “Owner only” would reach nobody.
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={!report || busy || !dirty} onClick={() => void save()} className="min-h-11 rounded-lg bg-[#2FBF4A] px-4 text-sm font-bold text-[#071C38] disabled:opacity-50">
          {confirmOn ? "Tap again to turn on for customers" : "Save"}
        </button>
        {dirty ? <span className="text-xs text-white/65">Not saved yet</span> : null}
      </div>
      {report && status ? <p role="status" className="rounded-lg bg-white/10 px-3 py-2 text-sm text-white">{status}</p> : null}

      {report?.audit.length ? (
        <details className="text-xs text-white/70">
          <summary className="min-h-11 cursor-pointer py-3 text-sm font-semibold text-white">Changes</summary>
          <ul className="space-y-1">
            {report.audit.map((a) => (
              <li key={a.at}>
                <span className="text-white/50">{when(a.at)}</span> — {a.change}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
