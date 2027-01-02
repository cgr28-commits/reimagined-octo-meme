"use client";

/**
 * Promo Codes → Belfast ⇄ Dublin offer (#1419, owner 30 Dec 2026): his own switches and percentage for that route,
 * separate from the 10% offers for other journeys. Off by default, and turning one on takes a second tap.
 * Saving never sends a message, and an offer already sent keeps its price and deadline whatever is changed here.
 */
import { useEffect, useState } from "react";
import { BELFAST_DUBLIN_OFFER_MAX_PERCENT } from "../../shared/belfast-dublin-offer";
import { formatOfferPence, promotionalOfferAmounts } from "../../shared/promotional-offer";
import { belfastDublinOfferChoices, fetchBelfastDublinOffer, sameBelfastDublinOfferChoices, saveBelfastDublinOffer, type BelfastDublinOfferChoices, type BelfastDublinOfferReport } from "@/lib/belfast-dublin-offer-api";
import {
  OWNER_PANEL_BEHIND,
  OWNER_PANEL_CHECKING,
  OWNER_PANEL_SAVED_ON_CHECK,
  OWNER_PANEL_SAVE_NOT_SHOWN,
  OWNER_PANEL_SAVE_UNKNOWN,
  ownerPanelReadingIsBehind,
  type OwnerPanelSave,
} from "@/lib/owner-panel-fetch";

type Draft = BelfastDublinOfferChoices;

/** A made-up Belfast to Dublin Airport price: £230 for the vehicle and £20 for charges and tolls. */
const EXAMPLE = { totalGbp: 250, vehicleGbp: 230 };
const CHANNELS: { key: "website" | "whatsapp"; label: string; help: string; modes: { mode: "off" | "owner" | "on"; label: string }[] }[] = [
  { key: "website", label: "On the website", help: "Beside the price: the customer asks for their quote and gets your discount, by email for now.", modes: [{ mode: "off", label: "Off" }, { mode: "on", label: "On" }] },
  { key: "whatsapp", label: "On WhatsApp and the phone", help: "In the quote itself, straight away. Olivia says it on a call too, and her offer starts when she sends the link.", modes: [{ mode: "off", label: "Off" }, { mode: "owner", label: "Owner only" }, { mode: "on", label: "On" }] },
];
const PERCENTS = Array.from({ length: BELFAST_DUBLIN_OFFER_MAX_PERCENT }, (_, i) => i + 1);

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
}

export function OwnerBelfastDublinOffer({ ownerKey }: { ownerKey: string }) {
  const [report, setReport] = useState<BelfastDublinOfferReport | null>(null);
  const [draft, setDraft] = useState<Draft>({ website: "off", whatsapp: "off", percent: BELFAST_DUBLIN_OFFER_MAX_PERCENT });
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

  function show(next: BelfastDublinOfferReport) {
    setReport(next);
    setDraft(belfastDublinOfferChoices(next.settings));
  }
  async function load() {
    setReading(true);
    setProblem("");
    try {
      const next = await fetchBelfastDublinOffer(ownerKey);
      // Never unlock on a reading older than one this page has already seen.
      if (unconfirmed && ownerPanelReadingIsBehind(next.settings.updatedAt, unconfirmed.seenAt)) {
        setProblem(OWNER_PANEL_BEHIND);
        return;
      }
      show(next);
      if (unconfirmed) {
        setStatus(sameBelfastDublinOfferChoices(next.settings, unconfirmed.sent) ? OWNER_PANEL_SAVED_ON_CHECK : OWNER_PANEL_SAVE_NOT_SHOWN);
        setUnconfirmed(null);
      }
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Could not load the Belfast and Dublin offer.");
    } finally {
      setReading(false);
    }
  }
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey]);

  const example = promotionalOfferAmounts(EXAMPLE.totalGbp, EXAMPLE.vehicleGbp, draft.percent)!;
  const dirty = Boolean(report) && !sameBelfastDublinOfferChoices(report!.settings, draft);
  const turningOn = Boolean(report) && CHANNELS.some(({ key }) => draft[key] === "on" && report!.settings[key] !== "on");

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
    let result: OwnerPanelSave<BelfastDublinOfferReport>;
    try {
      result = await saveBelfastDublinOffer(ownerKey, report.settings, sent, () => setStatus(OWNER_PANEL_CHECKING));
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

  const change = (next: Partial<Draft>) => {
    setConfirmOn(false);
    setStatus("");
    setDraft({ ...draft, ...next });
  };
  return (
    <section data-belfast-dublin-offer-panel className="space-y-4 rounded-2xl border border-white/10 bg-white/5 p-4 sm:p-5">
      <div>
        <h3 className="text-base font-semibold text-white">Belfast ⇄ Dublin offer</h3>
        <p className="mt-1 text-sm text-white/75">
          Your own discount for this route, both ways, city or airport. It’s separate from your 10% offers: turning either on or off never changes the other.
        </p>
      </div>

      {!report && reading ? <p role="status" data-panel-loading className="text-sm text-white/80">Loading your settings…</p> : null}
      {!report && !reading ? locked(false) : null}

      {CHANNELS.map(({ key, label, help, modes }) => (
        <div key={key} className="space-y-2">
          <p className="text-sm font-semibold text-white">{label}</p>
          <p className="text-xs text-white/70">{help}</p>
          <div role="radiogroup" aria-label={`Belfast and Dublin offer: ${label}`} className="flex gap-2">
            {modes.map((m) => (
              <button
                key={m.mode}
                type="button"
                role="radio"
                aria-checked={draft[key] === m.mode}
                data-belfast-dublin-offer-mode={`${key}-${m.mode}`}
                disabled={!report || busy}
                onClick={() => change({ [key]: m.mode } as Partial<Draft>)}
                className={`flex min-h-11 flex-1 items-center justify-center whitespace-nowrap rounded-lg border px-1 text-sm font-bold text-white disabled:opacity-60 ${draft[key] === m.mode ? "border-2 border-[#2FBF4A] bg-[#2FBF4A]/15" : "border-white/20"}`}
              >
                {m.label}
              </button>
            ))}
          </div>
        </div>
      ))}
      <label className="block text-sm text-white">
        <span className="mb-1 block font-semibold">Discount off the vehicle fare</span>
        <select
          data-belfast-dublin-offer-percent
          value={draft.percent}
          disabled={!report || busy}
          onChange={(event) => change({ percent: Number(event.target.value) })}
          className="min-h-11 w-full rounded-lg border border-white/25 bg-[#071C38] px-3 text-base text-white disabled:opacity-60"
        >
          {PERCENTS.map((n) => <option key={n} value={n}>{n}%</option>)}
        </select>
      </label>

      <div data-belfast-dublin-offer-example className="rounded-lg border border-white/20 p-3 text-sm text-white">
        <p className="font-semibold">Example (made up)</p>
        <dl className="mt-1 space-y-1">
          <div className="flex justify-between gap-3"><dt>Normal price</dt><dd className="whitespace-nowrap">{formatOfferPence(example.originalPence)}</dd></div>
          <div className="flex justify-between gap-3"><dt>{example.percent}% off the {formatOfferPence(example.vehicleFarePence)} vehicle fare</dt><dd className="whitespace-nowrap">−{formatOfferPence(example.savingPence)}</dd></div>
          <div className="flex justify-between gap-3 font-bold"><dt>Offer price</dt><dd className="whitespace-nowrap">{formatOfferPence(example.totalPence)}</dd></div>
        </dl>
        <p className="mt-1 text-xs text-white/70">Tolls and airport charges are never reduced.</p>
      </div>

      {report && !report.serverReady ? (
        <p className="rounded-lg border border-[#e0b44c] bg-[#fff4d6] px-3 py-2 text-xs font-semibold text-[#5c3d00]">Offers aren’t set up on the server yet, so customers would only be given their full price.</p>
      ) : report && !report.whatsappReady && draft.whatsapp !== "off" ? (
        <p className="rounded-lg border border-[#e0b44c] bg-[#fff4d6] px-3 py-2 text-xs font-semibold text-[#5c3d00]">The WhatsApp offer isn’t set up on the server yet, so WhatsApp customers would only be given their full price.</p>
      ) : null}
      {report && !report.ownerReady && draft.whatsapp === "owner" ? (
        <p className="rounded-lg border border-[#e0b44c] bg-[#fff4d6] px-3 py-2 text-xs font-semibold text-[#5c3d00]">Your verified owner mobile isn’t set on the server yet, so “Owner only” would reach nobody.</p>
      ) : null}

      <ul className="list-disc space-y-1 pl-5 text-sm text-white/80">
        <li>Covers greater Belfast (your service area) or a Belfast airport, to or from Dublin city or Dublin Airport.</li>
        <li>One-way Saloon and Estate only, one offer per journey, for 24 hours at most. Never on top of another discount, and never under your minimum fares.</li>
        <li>While WhatsApp and the phone are off here, Belfast ⇄ Dublin customers there get no discount, even if they say it’s too expensive. Your instant 5% offer is never used on this route.</li>
        <li>How long an offer lasts, its smallest fare and the end date for all offers come from the 10% website offer above, even while that is off.</li>
        <li>If the address can’t be confirmed, there is no offer and your normal price stays.</li>
        <li>Your 5% return discount and your prices don’t change.</li>
      </ul>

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
