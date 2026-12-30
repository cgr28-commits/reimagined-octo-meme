"use client";

/**
 * WhatsApp Message Centre → Fare explanation (#1390, owner 29 Dec 2026).
 * One switch per channel, all off by default. Turning one on for customers takes a second tap.
 * Saving never sends a message, and no fare, offer or booking rule is changed by it.
 */
import { useEffect, useState } from "react";
import type { FareExplanationMode } from "../../shared/fare-explanation-settings";
import {
  fareExplanationChoices,
  fetchFareExplanation,
  sameFareExplanationChoices,
  saveFareExplanation,
  type FareExplanationChoices,
  type FareExplanationReport,
} from "@/lib/fare-explanation-api";
import {
  OWNER_PANEL_BEHIND,
  OWNER_PANEL_CHECKING,
  OWNER_PANEL_SAVED_ON_CHECK,
  OWNER_PANEL_SAVE_NOT_SHOWN,
  OWNER_PANEL_SAVE_UNKNOWN,
  ownerPanelReadingIsBehind,
  type OwnerPanelSave,
} from "@/lib/owner-panel-fetch";

type Draft = FareExplanationChoices;
type Channel = "whatsapp" | "email" | "phone" | "website";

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
  {
    channel: "website",
    label: "Website quote screen",
    help: "A small box under the price, for journeys on Christmas Eve, Christmas Day, New Year’s Eve and New Year’s Day only. It appears only when there is a meter figure to show, and never beside a promo code, Smart Journey or Business Class price.",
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
  const [draft, setDraft] = useState<Draft>({ whatsapp: "off", email: "off", phone: "off", website: "off", whenAbove: "omit", dublin: "omit", irish: "off" });
  const [confirmOn, setConfirmOn] = useState(false);
  const [busy, setBusy] = useState(false);
  /** Beside Save, once the settings have loaded. */
  const [status, setStatus] = useState("");
  /** A read is under way. The switches are locked whenever there is no report. */
  const [reading, setReading] = useState(true);
  /** Why the last read failed. */
  const [problem, setProblem] = useState("");
  /**
   * A save that got no reply and could not be checked: what was sent, and the stamp of the newest settings
   * this page had seen. Locked until settings at least that new are read.
   */
  const [unconfirmed, setUnconfirmed] = useState<{ sent: Draft; seenAt: string | null } | null>(null);

  function show(next: FareExplanationReport) {
    setReport(next);
    setDraft(fareExplanationChoices(next.settings));
  }
  async function load() {
    setReading(true);
    setProblem("");
    try {
      const next = await fetchFareExplanation(ownerKey);
      // Never unlock on a reading older than one this page has already seen.
      if (unconfirmed && ownerPanelReadingIsBehind(next.settings.updatedAt, unconfirmed.seenAt)) {
        setProblem(OWNER_PANEL_BEHIND);
        return;
      }
      show(next);
      if (unconfirmed) {
        setStatus(sameFareExplanationChoices(next.settings, unconfirmed.sent) ? OWNER_PANEL_SAVED_ON_CHECK : OWNER_PANEL_SAVE_NOT_SHOWN);
        setUnconfirmed(null);
      }
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Could not load the fare explanation switches.");
    } finally {
      setReading(false);
    }
  }
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey]);

  const changed = report ? CHANNELS.filter(({ channel }) => report.settings[channel] !== draft[channel]) : [];
  const turningOn = changed.some(({ channel }) => draft[channel] === "on") || (report?.settings.irish === "off" && draft.irish !== "off");
  const dirty = Boolean(report) && (changed.length > 0 || report?.settings.whenAbove !== draft.whenAbove || report?.settings.dublin !== draft.dublin || report?.settings.irish !== draft.irish);

  async function save() {
    if (!report) return;
    if (turningOn && !confirmOn) {
      setConfirmOn(true);
      return;
    }
    setConfirmOn(false);
    setBusy(true);
    setStatus("Saving…");
    const sent = draft;
    let result: OwnerPanelSave<FareExplanationReport>;
    try {
      result = await saveFareExplanation(ownerKey, report.settings, sent, () => setStatus(OWNER_PANEL_CHECKING));
    } catch {
      result = { outcome: "unknown", message: OWNER_PANEL_SAVE_UNKNOWN };
    }
    // The switches only ever show what the server holds. A change it did not confirm is never left
    // on screen as a draft that one more tap would send again.
    if (result.outcome === "unknown") {
      setReport(null);
      setUnconfirmed({ sent, seenAt: report.settings.updatedAt });
    } else if (result.outcome === "saved" || result.outcome === "showing_saved") {
      show(result.report);
    }
    setStatus(result.message);
    setBusy(false);
  }

  /** Why the switches are locked, with the one thing to tap. `foot`: beside Save, after a save with no reply. */
  const locked = (foot: boolean) => (
    <div {...(foot ? { "data-panel-unconfirmed": true } : { "data-panel-load-failed": true })} className="space-y-2 rounded-lg border border-[#e0b44c] bg-[#fff4d6] p-3">
      <p role="alert" className="text-sm font-semibold text-[#5c3d00]">{unconfirmed ? OWNER_PANEL_SAVE_UNKNOWN : problem}</p>
      {unconfirmed ? (
        problem ? <p className="text-xs text-[#5c3d00]">{problem}</p> : null
      ) : (
        <p className="text-xs text-[#5c3d00]">Nothing has been changed. The switches below unlock once your settings have loaded.</p>
      )}
      <button type="button" onClick={() => void load()} className="min-h-11 rounded-lg border border-[#5c3d00] bg-white px-4 text-sm font-bold text-[#5c3d00]">
        {unconfirmed ? "Check saved settings" : "Try again"}
      </button>
    </div>
  );

  return (
    <section data-fare-explanation className="space-y-4 rounded-xl border border-white/15 p-4">
      <div>
        <p className="text-base font-bold text-white">Fare explanation</p>
        <p className="text-xs text-white/65">
          Why the fixed fare is worth it: 24/7 service, guaranteed collection once booked, driver’s details 24 hours before, and a price that doesn’t rise with traffic. Where the journey is inside Northern Ireland it also gives a labelled estimate of the maximum meter fare. Prices and your 5% offer don’t change.
        </p>
      </div>

      {/* At the top: at the foot of the panel the owner saw only locked buttons (29 Dec 2026). */}
      {!report && reading ? <p role="status" data-panel-loading className="text-sm text-white/80">Loading your settings…</p> : null}
      {!report && !reading ? locked(false) : null}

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
          City or airport, both ways. What Northern Ireland meter rates would come to over the whole route, labelled as not a real cross-border fare. “If lower” leaves it out when your fare is above it. This doesn’t change Northern Ireland journeys, and WhatsApp, email, phone or the website must be on above.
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

      <div className="space-y-2 rounded-lg border border-white/20 p-3">
        <p className="text-sm font-bold text-white">Belfast ⇄ Dublin: Irish meter illustration</p>
        <p className="text-xs text-white/65">
          The same journeys at Republic of Ireland meter rates, in euro and smaller than the Northern Ireland figure, labelled as not a real cross-border fare. “If lower” (recommended) shows it only when your whole fare is below the lowest figure, converted to pounds. It is separate from the Northern Ireland illustration above: either, both or neither can be on. On WhatsApp, the longest quotations (such as Dublin Airport returns) have room for one of the two, and keep the Northern Ireland one.
        </p>
        <div role="radiogroup" aria-label="Irish meter illustration" className="flex gap-2">
          {([["off", "Off"], ["omit", "If lower"], ["show", "Always"]] as const).map(([mode, label]) => {
            const selected = draft.irish === mode;
            return (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={selected}
                data-fare-explanation-irish={mode}
                disabled={!report || busy}
                onClick={() => {
                  setConfirmOn(false);
                  setStatus("");
                  setDraft({ ...draft, irish: mode });
                }}
                className={`flex min-h-11 flex-1 items-center justify-center whitespace-nowrap rounded-lg border px-1 text-sm font-bold text-white disabled:opacity-60 ${selected ? "border-2 border-[#2FBF4A] bg-[#2FBF4A]/15" : "border-white/20"}`}
              >
                {label}
              </button>
            );
          })}
        </div>
        {report && report.settings.irish !== "off" ? (
          <p data-fare-explanation-rate className="text-xs text-white/65">
            {report.eurGbp
              ? `Exchange rate: €1 = £${report.eurGbp.gbpPerEur.toFixed(4)}, European Central Bank, ${report.eurGbp.date.split("-").reverse().join("/")}.`
              : "No recent exchange rate yet. It is collected within the hour. Until then “If lower” shows nothing. “Always” doesn’t need it."}
          </p>
        ) : null}
      </div>

      {report && !report.ownerReady && draft.whatsapp === "owner" ? (
        <p className="rounded-lg border border-[#e0b44c] bg-[#fff4d6] px-3 py-2 text-xs font-semibold text-[#5c3d00]">
          Your verified owner mobile isn’t set on the server yet, so “Owner only” would reach nobody.
        </p>
      ) : null}

      {/* After a save with no reply he is down here, by the Save button, not at the top. */}
      {!report && unconfirmed && reading ? <p role="status" className="text-sm text-white/80">Checking what is saved…</p> : null}
      {!report && unconfirmed && !reading ? locked(true) : null}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={!report || busy || !dirty} onClick={() => void save()} className="min-h-11 rounded-lg bg-[#2FBF4A] px-4 text-sm font-bold text-[#071C38] disabled:opacity-50">
          {confirmOn ? "Tap again to turn on for customers" : "Save"}
        </button>
        {dirty && !busy ? <span className="text-xs text-white/65">Not saved yet</span> : null}
      </div>
      {report && status ? <p role="status" data-panel-status className="rounded-lg bg-white/10 px-3 py-2 text-sm text-white">{status}</p> : null}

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
