"use client";

/**
 * WhatsApp Message Centre → 10% price offer (#1398, owner 30 Dec 2026). Both switches are off by default,
 * and turning one on for customers takes a second tap. Saving never sends a message, and an offer
 * already sent keeps its price and deadline whatever is changed here.
 */
import { useEffect, useState } from "react";
import type { PriceOfferMode } from "../../shared/price-offer-settings";
import { fetchPriceOffer, priceOfferChoices, samePriceOfferChoices, savePriceOffer, type PriceOfferChoices, type PriceOfferReport } from "@/lib/price-offer-api";
import {
  OWNER_PANEL_BEHIND,
  OWNER_PANEL_CHECKING,
  OWNER_PANEL_SAVED_ON_CHECK,
  OWNER_PANEL_SAVE_NOT_SHOWN,
  OWNER_PANEL_SAVE_UNKNOWN,
  ownerPanelReadingIsBehind,
  type OwnerPanelSave,
} from "@/lib/owner-panel-fetch";

type Draft = PriceOfferChoices;

const SWITCHES: { key: keyof Draft; label: string; help: string; modes: { mode: PriceOfferMode; label: string }[] }[] = [
  {
    key: "whatsapp",
    label: "10% offer with WhatsApp and phone quotes",
    help: "If the journey qualifies, the quote itself shows the full price, the saving, the price to pay and when the offer ends. Olivia says the same on a call, and the offer starts when she sends the link. It lasts as long as you’ve set in the 10% website offer. While this is on it replaces your instant 5% offer, so nobody gets both.",
    modes: [
      { mode: "off", label: "Off" },
      { mode: "owner", label: "Owner only" },
      { mode: "on", label: "On" },
    ],
  },
  {
    key: "quickReminder",
    label: "Five-minute reminder",
    help: "Your one quote reminder goes after five quiet minutes, asking if they’d like to go ahead or have any questions. No discount. Off keeps its present timing and wording. Reminders go out every five minutes, so allow up to ten.",
    modes: [
      { mode: "off", label: "Off" },
      { mode: "on", label: "On" },
    ],
  },
];

const pounds = (gbp: number) => `£${gbp.toFixed(Number.isInteger(gbp) ? 0 : 2)}`;

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
}

export function OwnerPriceOffer({ ownerKey }: { ownerKey: string }) {
  const [report, setReport] = useState<PriceOfferReport | null>(null);
  const [draft, setDraft] = useState<Draft>({ whatsapp: "off", quickReminder: "off" });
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

  function show(next: PriceOfferReport) {
    setReport(next);
    setDraft(priceOfferChoices(next.settings));
  }
  async function load() {
    setReading(true);
    setProblem("");
    try {
      const next = await fetchPriceOffer(ownerKey);
      // Never unlock on a reading older than one this page has already seen.
      if (unconfirmed && ownerPanelReadingIsBehind(next.settings.updatedAt, unconfirmed.seenAt)) {
        setProblem(OWNER_PANEL_BEHIND);
        return;
      }
      show(next);
      if (unconfirmed) {
        setStatus(samePriceOfferChoices(next.settings, unconfirmed.sent) ? OWNER_PANEL_SAVED_ON_CHECK : OWNER_PANEL_SAVE_NOT_SHOWN);
        setUnconfirmed(null);
      }
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Could not load the price offer switches.");
    } finally {
      setReading(false);
    }
  }
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey]);

  const dirty = Boolean(report) && !samePriceOfferChoices(report!.settings, draft);
  const turningOn = Boolean(report) && SWITCHES.some(({ key }) => draft[key] === "on" && report!.settings[key] !== "on");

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
    let result: OwnerPanelSave<PriceOfferReport>;
    try {
      result = await savePriceOffer(ownerKey, report.settings, sent, () => setStatus(OWNER_PANEL_CHECKING));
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
    <section data-price-offer-panel className="space-y-4 rounded-xl border border-white/15 p-4">
      <div>
        <p className="text-base font-bold text-white">10% price offer</p>
        <p className="text-xs text-white/65">
          WhatsApp and Olivia, your phone assistant. One offer per customer, on one-way Saloon and Estate journeys at your normal online price. The 10% comes off the vehicle fare, never tolls or airport charges.
        </p>
      </div>

      {!report && reading ? <p role="status" data-panel-loading className="text-sm text-white/80">Loading your settings…</p> : null}
      {!report && !reading ? locked(false) : null}

      {SWITCHES.map(({ key, label, help, modes }) => (
        <div key={key} className="space-y-2">
          <p className="text-sm font-bold text-white">{label}</p>
          <p className="text-xs text-white/65">{help}</p>
          <div role="radiogroup" aria-label={label} className="flex gap-2">
            {modes.map((m) => {
              const selected = draft[key] === m.mode;
              return (
                <button
                  key={m.mode}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-price-offer-mode={`${key}-${m.mode}`}
                  disabled={!report || busy}
                  onClick={() => {
                    setConfirmOn(false);
                    setStatus("");
                    setDraft({ ...draft, [key]: m.mode } as Draft);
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

      <details className="rounded-lg border border-white/20 px-3 text-xs text-white/75">
        <summary className="min-h-11 cursor-pointer py-3 text-sm font-semibold text-white">Who never gets the offer</summary>
        <ul className="list-disc space-y-1 pb-3 pl-4">
          <li>Your promo code exclusion dates, except New Year’s Eve and New Year’s Day, which are included</li>
          <li>Anyone who has already had an offer for that journey, here or on the website</li>
          <li>Anyone at all once the 10% offers have ended, if you’ve set an end date (Promo Codes → 10% website offer)</li>
          <li>Belfast ⇄ Dublin journeys, which have their own switches and discount (Promo Codes → Belfast ⇄ Dublin offer)</li>
          <li>Returns, 8-Seater Minibus, Business Class, events and prices you set yourself</li>
          <li>Smart Journey prices and anything already discounted</li>
          <li>Addresses without a house number, unless it’s an airport, a hotel or another named building with its road and postcode</li>
          <li>Fares the 10% would take below your minimum fare, except your own Belfast city centre prices</li>
          <li>Journeys you need to approve first, or times you’re not free</li>
        </ul>
      </details>

      {report?.results ? (
        <p data-price-offer-results className="text-sm text-white/80">
          So far: {report.results.issued} sent, {report.results.booked} booked
          {report.results.booked ? ` (${pounds(report.results.revenueGbp)} taken, ${pounds(report.results.savingGbp)} discount)` : ""}
        </p>
      ) : null}
      {report && !report.serverReady ? (
        <p className="rounded-lg border border-[#e0b44c] bg-[#fff4d6] px-3 py-2 text-xs font-semibold text-[#5c3d00]">The offer isn’t set up on the server yet, so customers would only be given their full price.</p>
      ) : null}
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
