"use client";

/**
 * Owner Dashboard → Add a stop (#1462): the switch, the charge per stop, and a trial quote using the same stop rows
 * customers will see. A trial price is never saved, sent or bookable.
 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import AddressInput from "@/components/AddressInput";
import JourneyStops, { stopsConfirmed, type StopDraft } from "@/components/JourneyStops";
import { fetchJourneyStops, fetchQuoteWithStops, sameJourneyStopsChoices, saveJourneyStops, type JourneyStopsReport, type StopsQuoteResult } from "@/lib/journey-stops-api";
import { OWNER_PANEL_CHECKING } from "@/lib/owner-panel-fetch";
import type { SelectedPlace } from "@/lib/selected-place";
import { ESTATE_VEHICLE, SALOON_VEHICLE } from "@/lib/vehicle-selection";
import { JOURNEY_STOP_INCLUDED_MINUTES, JOURNEY_STOPS_MAX_PER_LEG, journeyViaLine, type JourneyStopsChoices, type JourneyStopsMode } from "../../shared/journey-stops";

const OWNER_KEY_STORAGE = "matni-owner-key";
const money = (gbp: number) => `${gbp < 0 ? "−" : ""}£${Math.abs(gbp).toFixed(gbp % 1 ? 2 : 0)}`;
const time = (minutes: number) => (minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} hr ${minutes % 60} min`);
const field = "min-h-11 w-full rounded-lg border border-navy/25 bg-white px-3 text-base text-navy";
type End = { text: string; place: SelectedPlace | null };
const EMPTY: End = { text: "", place: null };

function StopsSwitch({ ownerKey, onMode }: { ownerKey: string; onMode: (mode: JourneyStopsMode | null) => void }) {
  const [report, setReport] = useState<JourneyStopsReport | null>(null);
  const [draft, setDraft] = useState<JourneyStopsChoices>({ mode: "off", chargeGbp: 5 });
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

  function show(next: JourneyStopsReport | null) {
    setReport(next);
    if (next) setDraft({ mode: next.settings.mode, chargeGbp: next.settings.chargeGbp });
    onMode(next?.settings.mode ?? null);
  }
  async function load() {
    setBusy(true);
    setStatus("Loading your settings…");
    try {
      show(await fetchJourneyStops(ownerKey));
      setStatus("");
    } catch (error) {
      show(null);
      setStatus(error instanceof Error ? error.message : "Could not load this setting.");
    }
    setBusy(false);
  }
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey]);

  async function save() {
    if (!report) return;
    setBusy(true);
    setStatus("Saving…");
    const result = await saveJourneyStops(ownerKey, report.settings, draft, () => setStatus(OWNER_PANEL_CHECKING)).catch(() => null);
    if (!result || result.outcome === "unknown") show(null);
    else if (result.outcome === "saved" || result.outcome === "showing_saved") show(result.report);
    setStatus(result?.message ?? "No reply from the server. Check the saved setting.");
    setBusy(false);
  }
  const dirty = report && !sameJourneyStopsChoices(report.settings, draft);
  const modes: { mode: JourneyStopsMode; label: string }[] = [{ mode: "off", label: "Off" }, { mode: "owner", label: "Owner only" }, { mode: "on", label: "On" }];
  return (
    <section data-stops-switch className="space-y-4 rounded-2xl border border-white/10 bg-white/5 p-4 sm:p-5">
      <div role="radiogroup" aria-label="Add a stop" className="flex gap-2">
        {modes.map(({ mode, label }) => (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={Boolean(report) && draft.mode === mode}
            disabled={!report || busy || (mode === "on" && !report.customerReady)}
            onClick={() => setDraft({ ...draft, mode })}
            className={`min-h-11 flex-1 whitespace-nowrap rounded-lg border px-1 text-sm font-bold text-white disabled:opacity-50 ${report && draft.mode === mode ? "border-2 border-[#2FBF4A] bg-[#2FBF4A]/15" : "border-white/20"}`}
          >
            {label}
          </button>
        ))}
      </div>
      {report && !report.customerReady ? <p className="text-sm text-white/80">On isn&apos;t available yet: bookings, payments and your diary don&apos;t carry stops. Owner only lets you try prices below.</p> : null}
      <label className="block text-sm font-semibold text-white">
        Charge per stop
        <select value={draft.chargeGbp} disabled={!report || busy} onChange={(event) => setDraft({ ...draft, chargeGbp: Number(event.target.value) })} className="mt-1 min-h-11 w-full rounded-lg border border-white/25 bg-[#071C38] px-3 text-base text-white disabled:opacity-50">
          {Array.from({ length: 51 }, (_, n) => <option key={n} value={n}>£{n}</option>)}
        </select>
      </label>
      <p className="text-sm text-white/80">Extra miles are added at your normal fares. Up to {JOURNEY_STOPS_MAX_PER_LEG} stops each way, with {JOURNEY_STOP_INCLUDED_MINUTES} minutes included at each.</p>
      <div className="flex flex-wrap items-center gap-3">
        {report ? (
          <button type="button" disabled={busy || !dirty} onClick={() => void save()} className="min-h-11 rounded-lg bg-[#2FBF4A] px-5 text-sm font-bold text-[#071C38] disabled:opacity-50">Save</button>
        ) : (
          <button type="button" disabled={busy} onClick={() => void load()} className="min-h-11 rounded-lg border border-white/40 px-5 text-sm font-bold text-white disabled:opacity-50">Check saved setting</button>
        )}
        <p role="status" className="text-sm text-white">{status}</p>
      </div>
    </section>
  );
}

function TrialQuote({ ownerKey }: { ownerKey: string }) {
  const [pickup, setPickup] = useState<End>(EMPTY);
  const [dropoff, setDropoff] = useState<End>(EMPTY);
  const [out, setOut] = useState<StopDraft[]>([]);
  const [back, setBack] = useState<StopDraft[]>([]);
  const [returning, setReturning] = useState(false);
  const [when, setWhen] = useState({ outboundDate: "", outboundTime: "", returnDate: "", returnTime: "" });
  const [party, setParty] = useState({ passengers: 2, suitcases: 2, vehicleType: SALOON_VEHICLE as string });
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<{ result: StopsQuoteResult; via: Record<"outbound" | "return", string> } | null>(null);
  /** Any change makes the price on screen out of date, and an answer still on its way is dropped. */
  const asked = useRef(0);
  const stale = () => { asked.current += 1; setAnswer(null); setBusy(false); };
  const edit = <T,>(set: (value: T) => void) => (value: T) => { set(value); stale(); };

  const stopCount = out.length + (returning ? back.length : 0);
  const ready = pickup.place && dropoff.place && stopsConfirmed(out) && (!returning || stopsConfirmed(back)) && stopCount > 0;
  async function submit(event: FormEvent) {
    event.preventDefault();
    setTried(true);
    if (!ready || !pickup.place || !dropoff.place) return;
    const ask = ++asked.current;
    setBusy(true);
    setAnswer(null);
    const send = (stops: StopDraft[]) => stops.map((stop) => ({ address: stop.place!.formattedAddress, placeId: stop.place!.placeId }));
    const result = await fetchQuoteWithStops(ownerKey, {
      pickupAddress: pickup.place.formattedAddress, pickupPlaceId: pickup.place.placeId,
      dropoffAddress: dropoff.place.formattedAddress, dropoffPlaceId: dropoff.place.placeId,
      returnJourney: returning, ...when, ...(returning ? {} : { returnDate: "", returnTime: "" }), ...party,
      stops: { outbound: send(out), return: returning ? send(back) : [] },
    });
    if (ask !== asked.current) return;
    const via = (stops: StopDraft[]) => journeyViaLine(stops.map((stop) => ({ address: stop.text })));
    setAnswer({ result, via: { outbound: via(out), return: via(back) } });
    setBusy(false);
  }
  const end = (id: string, label: string, value: End, set: (next: End) => void) => (
    <div>
    <span aria-hidden="true" className="mb-1 block text-sm font-semibold text-navy">{label}</span>
    <AddressInput
      hideLabel id={id} name={id} label={label} placeholder="Address, postcode or airport" value={value.text} dense reserveHelperSpace={false} helperText=""
      onChange={(text) => set({ text, place: null })}
      onSelectPlace={(place) => set({ text: place.displayAddress || place.formattedAddress, place })}
      requireSuggestion confirmedPlace={value.place} onClear={() => set(EMPTY)}
      selectionError={tried && !value.place ? "Choose an address from the suggestions." : undefined}
    />
    </div>
  );
  const input = (key: keyof typeof when, label: string, type: "date" | "time") => (
    <label className="block min-w-0 text-sm font-semibold text-navy">{label}<input type={type} value={when[key]} onChange={(event) => edit(setWhen)({ ...when, [key]: event.target.value })} className={`mt-1 ${field}`} /></label>
  );
  const count = (key: "passengers" | "suitcases", label: string, from: number) => (
    <label className="block text-sm font-semibold text-navy">{label}
      <select value={party[key]} onChange={(event) => edit(setParty)({ ...party, [key]: Number(event.target.value) })} className={`mt-1 ${field}`}>
        {Array.from({ length: 5 - from }, (_, i) => i + from).map((n) => <option key={n}>{n}</option>)}
      </select>
    </label>
  );
  const result = answer?.result;
  return (
    <form noValidate onSubmit={(event) => void submit(event)} data-stops-trial className="space-y-3 rounded-2xl bg-white p-4 text-navy sm:p-5 [&_.address-input]:!rounded-[0.7rem] [&_.address-input]:!bg-[#ffffff] [&_.address-input]:!text-navy [&_.quote-secondary]:!text-[#52627a] [&_button[aria-label^=Clear]]:!text-navy [&_.address-input]:![-webkit-text-fill-color:#071C38] [&_.address-input::placeholder]:![-webkit-text-fill-color:#52627a]">
      <h2 className="text-lg font-bold">Try a price</h2>
      {end("trial-pickup", "Pickup", pickup, edit(setPickup))}
      {end("trial-dropoff", "Drop-off", dropoff, edit(setDropoff))}
      <JourneyStops direction="outbound" stops={out} onChange={edit(setOut)} showErrors={tried} />
      <div role="radiogroup" aria-label="Journey" className="grid grid-cols-2 gap-2">
        {[false, true].map((value) => (
          <button key={String(value)} type="button" role="radio" aria-checked={returning === value} onClick={() => edit(setReturning)(value)}
            className={`min-h-11 rounded-lg border text-sm font-bold ${returning === value ? "border-2 border-[#16803C] bg-[#2FBF4A]/10" : "border-navy/25"}`}>{value ? "Return" : "One way"}</button>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-2 min-[360px]:grid-cols-2">{input("outboundDate", "Date", "date")}{input("outboundTime", "Time", "time")}</div>
      {returning ? (
        <>
          <div className="grid grid-cols-1 gap-2 min-[360px]:grid-cols-2">{input("returnDate", "Return date", "date")}{input("returnTime", "Return time", "time")}</div>
          <JourneyStops direction="return" stops={back} onChange={edit(setBack)} showErrors={tried} />
          {out.length && !back.length ? <p className="text-sm text-navy/75">Your return goes straight back unless you add a stop.</p> : null}
        </>
      ) : null}
      <div className="grid grid-cols-2 gap-2">{count("passengers", "Passengers", 1)}{count("suitcases", "Suitcases", 0)}</div>
      <label className="block text-sm font-semibold text-navy">Vehicle
        <select value={party.vehicleType} onChange={(event) => edit(setParty)({ ...party, vehicleType: event.target.value })} className={`mt-1 ${field}`}>
          <option value={SALOON_VEHICLE}>Saloon</option>
          <option value={ESTATE_VEHICLE}>Estate</option>
        </select>
      </label>
      <button type="submit" disabled={busy} className="min-h-12 w-full rounded-lg bg-[#2FBF4A] text-base font-bold text-[#071C38] disabled:opacity-60">{busy ? "Working out the price…" : "Get price"}</button>
      {tried && !ready ? <p role="alert" className="text-sm font-semibold text-[#9f1c1c]">{stopCount ? "Choose every address from the suggestions first." : "Add at least one stop to try a price."}</p> : null}
      {result && !result.ok ? (
        <div role="alert" className="rounded-lg border border-[#e0b44c] bg-[#fff4d6] p-3 text-sm text-[#5c3d00]">
          <p className="font-semibold">{result.message}</p>
          {result.ownerNote ? <p className="mt-1">Why: {result.ownerNote}</p> : null}
        </div>
      ) : null}
      {result?.ok ? (
        <div data-stops-result role="status" className="space-y-3 rounded-lg border border-navy/20 p-3">
          <p className="text-3xl font-bold">{money(result.amount)}</p>
          {result.legs.map((leg) => (
            <div key={leg.direction} className="text-sm">
              {result.legs.length > 1 ? <p className="font-bold">{leg.direction === "outbound" ? "Outbound" : "Return"}</p> : null}
              <p className="[overflow-wrap:anywhere]">{leg.stops ? answer!.via[leg.direction] : "No stops"}</p>
              <p className="text-navy/75">{leg.miles} miles, about {time(leg.durationMinutes)}</p>
            </div>
          ))}
          <dl className="space-y-1 border-t border-navy/15 pt-2 text-sm">
            {[
              ["Without stops", result.directAmount],
              [`Extra miles (${Math.round(result.legs.reduce((sum, leg) => sum + leg.extraMiles, 0) * 10) / 10})`, result.legs.reduce((sum, leg) => sum + leg.extraMilesFareGbp, 0)],
              [`${stopCount} ${stopCount === 1 ? "stop" : "stops"} at ${money(result.chargePerStopGbp)}`, result.legs.reduce((sum, leg) => sum + leg.stopChargeGbp, 0)],
              ...(result.returnDiscountOnStopsGbp > 0 ? [["Return discount on the stops", -result.returnDiscountOnStopsGbp]] : []),
            ].map(([label, gbp]) => <div key={label} className="flex justify-between gap-3"><dt>{label}</dt><dd className="whitespace-nowrap font-semibold">{money(gbp as number)}</dd></div>)}
          </dl>
          {result.closed ? <p className="text-sm font-semibold text-[#9f1c1c]">You&apos;ve marked this time as unavailable.</p> : null}
          <p className="text-sm text-navy/75">Trial price only. It can&apos;t be booked.</p>
        </div>
      ) : null}
    </form>
  );
}

export default function OwnerJourneyStopsClient() {
  const [ownerKey, setOwnerKey] = useState("");
  const [entry, setEntry] = useState("");
  const [mode, setMode] = useState<JourneyStopsMode | null>(null);
  useEffect(() => {
    try { setOwnerKey(sessionStorage.getItem(OWNER_KEY_STORAGE)?.trim() ?? ""); } catch { /* ask for the key */ }
  }, []);
  function unlock(event: FormEvent) {
    event.preventDefault();
    if (!entry.trim()) return;
    try { sessionStorage.setItem(OWNER_KEY_STORAGE, entry.trim()); } catch { /* this visit only */ }
    setOwnerKey(entry.trim());
    setEntry("");
  }
  return (
    <main className="px-4 py-6 text-white">
      <div className="mx-auto w-full max-w-xl space-y-4">
      <h1 className="text-2xl font-bold">Add a stop</h1>
      {ownerKey ? (
        <>
          <StopsSwitch ownerKey={ownerKey} onMode={setMode} />
          {mode === "off" ? <p className="text-sm text-white/80">Choose Owner only and save to try a price.</p> : mode ? <TrialQuote ownerKey={ownerKey} /> : null}
        </>
      ) : (
        <form onSubmit={unlock} className="space-y-3">
          <label className="block text-sm">Owner access key
            <input type="password" autoComplete="current-password" value={entry} onChange={(event) => setEntry(event.target.value)} className="mt-1 min-h-11 w-full rounded-lg border border-white/25 bg-[#071C38] px-3 text-base text-white" />
          </label>
          <button type="submit" className="min-h-11 w-full rounded-lg bg-[#2FBF4A] text-sm font-bold text-[#071C38]">Sign in</button>
        </form>
      )}
      </div>
    </main>
  );
}
