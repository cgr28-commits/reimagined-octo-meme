"use client";
/**
 * Owner Dashboard → Promo Codes → "10% website offer" (#1407). Off by default. Turning it on takes a second
 * tap. Saving changes no fare, sends nothing, and never ends an offer a customer already has.
 */
import { useEffect, useState } from "react";
import { OWNER_PANEL_CHECKING, OWNER_PANEL_SAVE_UNKNOWN, type OwnerPanelSave } from "@/lib/owner-panel-fetch";
import { fetchSavedQuoteOffer, sameSavedQuoteOfferChoices, savedQuoteOfferChoices, saveSavedQuoteOffer, type SavedQuoteOfferReport } from "@/lib/saved-quote-offer-api";
import { formatOfferPence, PROMOTIONAL_OFFER_DEFAULT_MINUTES, PROMOTIONAL_OFFER_MAX_MINUTES, promotionalOfferAmounts, promotionalOfferDurationLabel, promotionalOfferEnded, promotionalOfferEndFromUk, promotionalOfferEndToUk, promotionalOfferUntilLabel, readPromotionalOfferChoices, type PromotionalOfferChoices } from "../../shared/promotional-offer";

/** Up to the most the rules allow. A length saved before this list existed is shown as well. */
const LENGTHS = [30, 60, 120, 360, 720, PROMOTIONAL_OFFER_MAX_MINUTES];
/** A made-up Newry to Dublin Airport fare: £205 for the vehicle and £4 airport charges. */
const EXAMPLE = promotionalOfferAmounts(209, 205)!;
const money = (gbp: number) => `£${gbp.toLocaleString("en-GB", { minimumFractionDigits: gbp % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;

export default function OwnerSavedQuoteOffer({ ownerKey }: { ownerKey: string }) {
  const [report, setReport] = useState<SavedQuoteOfferReport | null>(null);
  const [draft, setDraft] = useState<{ website: "off" | "on"; minutes: string; minimum: string; ends: string }>({ website: "off", minutes: String(PROMOTIONAL_OFFER_DEFAULT_MINUTES), minimum: "0", ends: "" });
  const [reading, setReading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirmOn, setConfirmOn] = useState(false);
  const [problem, setProblem] = useState("");
  const [status, setStatus] = useState("");

  function show(next: SavedQuoteOfferReport) {
    setReport(next);
    setDraft({ website: next.settings.website, minutes: String(next.settings.minutes), minimum: String(next.settings.minimumVehicleFareGbp), ends: promotionalOfferEndToUk(next.settings.endsAt) });
  }
  async function load() {
    setReading(true);
    setProblem("");
    try {
      show(await fetchSavedQuoteOffer(ownerKey));
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Could not load the offer settings.");
    } finally {
      setReading(false);
    }
  }
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey]);

  const typed = (value: string) => (/^\d+$/.test(value.trim()) ? Number(value) : NaN);
  const end = promotionalOfferEndFromUk(draft.ends);
  const choices: PromotionalOfferChoices | null = end === undefined ? null : readPromotionalOfferChoices({ website: draft.website, minutes: typed(draft.minutes), minimumVehicleFareGbp: typed(draft.minimum), endsAt: end });
  const dirty = Boolean(report) && (!choices || !sameSavedQuoteOfferChoices(choices, savedQuoteOfferChoices(report!.settings)));
  const change = (next: Partial<typeof draft>) => {
    setConfirmOn(false);
    setStatus("");
    setDraft({ ...draft, ...next });
  };

  async function save() {
    if (!report) return;
    if (!choices) {
      setStatus("Not saved. Choose how long it lasts, and a minimum fare from £0 to £1,000 in whole pounds, and a full end date and time or none.");
      return;
    }
    if (choices.website === "on" && report.settings.website !== "on" && !confirmOn) {
      setConfirmOn(true);
      return;
    }
    setConfirmOn(false);
    setBusy(true);
    setStatus("Saving…");
    let result: OwnerPanelSave<SavedQuoteOfferReport>;
    try {
      result = await saveSavedQuoteOffer(ownerKey, report.settings, choices, () => setStatus(OWNER_PANEL_CHECKING));
    } catch {
      result = { outcome: "unknown", message: OWNER_PANEL_SAVE_UNKNOWN };
    }
    if (result.outcome === "saved" || result.outcome === "showing_saved") show(result.report);
    else if (result.outcome === "unknown") {
      setReport(null);
      setProblem(result.message);
    }
    setStatus(result.message);
    setBusy(false);
  }

  const locked = !report || busy;
  const field = "min-h-11 w-full rounded-lg border border-white/25 bg-transparent px-3 text-base text-white disabled:opacity-60";
  return (
    <section data-owner-saved-quote-offer className="space-y-4 rounded-2xl border border-white/10 bg-white/5 p-4 sm:p-5">
      <div>
        <h3 className="text-base font-semibold text-white">10% website offer</h3>
        <p className="mt-1 text-sm text-white/75">
          On the quote screen, beside the price: “Claim your 10% discount”, with the saving in pounds. The customer asks for the quote, gets one message with a Book now button, and can carry straight on at the lower price.
        </p>
      </div>
      {!report && reading ? <p role="status" className="text-sm text-white/80">Loading your settings…</p> : null}
      {!report && !reading ? (
        <div className="space-y-2 rounded-lg border border-[#e0b44c] bg-[#fff4d6] p-3">
          <p role="alert" className="text-sm font-semibold text-[#5c3d00]">{problem}</p>
          <button type="button" onClick={() => void load()} className="min-h-11 rounded-lg border border-[#5c3d00] bg-white px-4 text-sm font-bold text-[#5c3d00]">Try again</button>
        </div>
      ) : null}

      <div role="radiogroup" aria-label="10% website offer" className="flex gap-2">
        {(["off", "on"] as const).map((mode) => (
          <button key={mode} type="button" role="radio" aria-checked={draft.website === mode} data-offer-mode={mode} disabled={locked} onClick={() => change({ website: mode })}
            className={`min-h-11 flex-1 rounded-lg border text-sm font-bold text-white disabled:opacity-60 ${draft.website === mode ? "border-2 border-[#2FBF4A] bg-[#2FBF4A]/15" : "border-white/20"}`}>
            {mode === "off" ? "Off" : "On"}
          </button>
        ))}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-sm text-white">
          <span className="mb-1 block font-semibold">Lasts up to</span>
          <select data-offer-minutes value={draft.minutes} disabled={locked} onChange={(event) => change({ minutes: event.target.value })} className={`${field} !bg-[#071C38]`}>
            {[...new Set([...LENGTHS, Number(draft.minutes)])].sort((a, b) => a - b).map((minutes) => (
              <option key={minutes} value={String(minutes)}>{promotionalOfferDurationLabel(minutes)}</option>
            ))}
          </select>
        </label>
        <label className="block text-sm text-white">
          <span className="mb-1 block font-semibold">Smallest vehicle fare (£, 0 for none)</span>
          <input inputMode="numeric" data-offer-minimum value={draft.minimum} disabled={locked} onChange={(event) => change({ minimum: event.target.value })} className={field} />
        </label>
      </div>

      <div className="space-y-2">
        <label className="block text-sm text-white">
          <span className="mb-1 block font-semibold">All 10% offers end (UK time, blank for no end)</span>
          <input type="datetime-local" data-offer-ends value={draft.ends} disabled={locked} onChange={(event) => change({ ends: event.target.value })} className={`${field} [color-scheme:dark]`} />
        </label>
        {/* The picker above is drawn by the phone or browser, and some put the month first. This line can't be misread. */}
        {end ? <p data-offer-ends-chosen className="text-sm font-bold text-white">Chosen: {promotionalOfferUntilLabel(end, new Date(0))} (UK time)</p> : null}
        {draft.ends ? (
          <button type="button" data-offer-ends-clear disabled={locked} onClick={() => change({ ends: "" })} className="min-h-11 rounded-lg border border-white/40 px-4 text-sm font-bold text-white disabled:opacity-60">No end date</button>
        ) : null}
        {report ? (
          <p data-offer-ends-note className="text-sm text-white/80">
            {end === undefined
              ? "Choose the full date and time."
              : end === null
                ? "No end date: the offers run until you switch them off."
                : promotionalOfferEnded({ endsAt: end }, new Date())
                  ? `${promotionalOfferUntilLabel(end)} has passed, so no new offers are given, even with a switch on.`
                  : `New offers stop on ${promotionalOfferUntilLabel(end)}: the website, Belfast ⇄ Dublin, WhatsApp and Olivia. Offers already sent keep their own deadline.`}
          </p>
        ) : null}
      </div>

      <div className="rounded-lg border border-white/20 p-3 text-sm text-white">
        <p className="font-semibold">Example (made up)</p>
        <p className="mt-1">
          {formatOfferPence(EXAMPLE.originalPence)} quote, of which {formatOfferPence(EXAMPLE.vehicleFarePence)} is the vehicle. 10% off the vehicle is {formatOfferPence(EXAMPLE.savingPence)}, so the customer pays <strong>{formatOfferPence(EXAMPLE.totalPence)}</strong>.
        </p>
      </div>
      {report ? (
        <p data-offer-whatsapp={report.whatsappReady ? "ready" : "waiting"} className="rounded-lg border border-white/20 p-3 text-sm text-white">
          {report.whatsappReady
            ? "WhatsApp: ready. Customers can choose email or WhatsApp."
            : "WhatsApp: not available yet. WhatsApp has to approve a marketing message for this offer first, so it goes by email only."}
        </p>
      ) : null}
      <ul className="list-disc space-y-1 pl-5 text-sm text-white/80">
        <li>The WhatsApp 10% offer lasts the same time. Both end sooner when the quote or online booking does.</li>
        <li>Only one-way Saloon and Estate prices that can be booked straight away.</li>
        <li>Never on returns, Business Class, 8-seaters, events, Smart Journey or any other reduced price.</li>
        <li>Belfast ⇄ Dublin journeys follow only their own switches and discount, below.</li>
        <li>Not on the dates your promo codes exclude, except New Year’s Eve and New Year’s Day, which are included at your holiday prices.</li>
        <li>Pickups less than 24 hours away: the offer lasts 30 minutes at most, whatever length you choose.</li>
        <li>One offer per journey, and one per customer in 24 hours. Airport charges and tolls are never reduced, and it never goes under your minimum fares, except on your own Belfast city centre prices.</li>
      </ul>

      <div className="flex flex-wrap items-center gap-3">
        <button type="button" data-offer-save disabled={locked || !dirty} onClick={() => void save()} className="min-h-11 rounded-lg bg-[#2FBF4A] px-4 text-sm font-bold !text-[#071C38] disabled:opacity-50">
          {confirmOn ? "Tap again to turn on for customers" : "Save"}
        </button>
        {dirty && !busy ? <span className="text-xs text-white/70">Not saved yet</span> : null}
      </div>
      {report && status ? <p role="status" className="rounded-lg bg-white/10 px-3 py-2 text-sm text-white">{status}</p> : null}

      {report ? (
        <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {([
            ["Offers given", report.stats.issued],
            ["Messages accepted", report.stats.delivered],
            ["Booked", report.stats.booked],
            ["Still open", report.stats.waiting],
            ["Discounts given", money(report.stats.savingGbp)],
            ["Revenue from them", money(report.stats.revenueGbp)],
          ] as const).map(([label, value]) => (
            <div key={label} className="rounded-xl border border-white/10 px-3 py-2">
              <dt className="text-xs text-white/70">{label}</dt>
              <dd className="text-lg font-bold tabular-nums text-white">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </section>
  );
}
