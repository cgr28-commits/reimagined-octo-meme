"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { getSelection, setSelection, addToSelection, readDraft, writeDraft } from "@/lib/private-tours-selection";
import {
  ATTRACTION_BY_ID, TAGS, TAG_LABELS, TOUR_BY_ID, ZONES, ZONE_BY_ID, buildSchedule, durationLabel, parseHM, publicView, suggest, suggestAdditions, toHM,
  toursApi, toursApiConfigured,
} from "@/lib/private-tours";
import { TOURS_LIVE } from "@/lib/private-tours-mode";

type Item = { type: string; id: string; name: string; startMinutes: number; minutes: number; driveMinutes?: number; ticketed?: boolean; ticketNote?: string; mobility?: string; minMinutes?: number; maxMinutes?: number };
type Issue = { code: string; severity: string; message: string };
type Result = { ok: boolean; status: "fits" | "tight" | "blocked"; customer: { startMinutes: number; endMinutes: number; durationMinutes: number; items: Item[]; breakdown: { driving: number; stops: number; meals: number; waiting: number; contingency: number }; slackMinutes: number | null }; issues: Issue[]; cruise: { latestBack: string; bufferMinutes: number; allAboard: string; earliestStart: string | null; slackMinutes: number } | null; airport: { landing: string | null; earliestStart: string | null; departure: string | null; latestArrival: string | null } | null; price: { pence: number | null; note: string }; reviewRequired: boolean };
type Receipt = { ok: boolean; reference?: string; handling?: string; message?: string; error?: string; errors?: string[] };

const MOBILITY_CHOICES = [["limited-walking", "Limited walking"], ["avoid-steps", "Avoid steps"], ["avoid-steep-paths", "Avoid steep paths"], ["wheelchair-folding", "Folding wheelchair"], ["needs-seating", "Frequent seating"]];
type Flight = { number: string; time: string; tbc: boolean };
type Flights = { arrival: Flight; departure: Flight };
type Zone = { id: string; label: string; kind: string };
type Draft = { date: string; startTime: string; guests: number; pickup: string; dropoff: string; interests: string[]; pace: string; cruiseOn: boolean; allAboard: string; canLeaveTerminal: string; arrivalTime: string; departureTime: string };
const NO_FLIGHT: Flight = { number: "", time: "", tbc: false };
const FLIGHT_NUMBER = /^[A-Z0-9]{2,3} ?\d{1,4}[A-Z]?$/i;
const zone = (id: string) => ZONE_BY_ID.get(id) as Zone | undefined;
const isAirport = (id: string) => zone(id)?.kind === "airport";
/** An address is only needed where the area alone does not say where to meet. */
const needsAddress = (id: string) => ["city", "other"].includes(zone(id)?.kind ?? "");
const ERROR_LABELS: Record<string, string> = {
  name: "your name", email: "your email address", phone: "your phone number", date: "the date", "date-range": "the date", startTime: "the start time", guests: "the number of guests",
  pickupZoneId: "where you start", stopIds: "your stops", luggage: "your luggage", "cruise.ship": "your ship's name", "cruise.allAboard": "your all-aboard time", "cruise.canLeaveTerminal": "when you can leave the terminal",
  "cruise.confirmed": "the tick to confirm your cruise times", "mobility.consent": "the tick to let us store your access needs", consentToStore: "the tick to let us store your details",
  "flights.arrival.number": "your arriving flight number", "flights.arrival.time": "your landing time", "flights.departure.number": "your departing flight number", "flights.departure.time": "your departure time",
};
const futureDate = (days: number) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

export default function PlanBuilder() {
  const params = useSearchParams();
  const [date, setDate] = useState(() => futureDate(30));
  const [startTime, setStartTime] = useState("09:00");
  const [guests, setGuests] = useState(2);
  const [pickup, setPickup] = useState("belfast-centre");
  const [dropoff, setDropoff] = useState(""); // "" = same as pick-up
  const [flights, setFlights] = useState<Flights>({ arrival: NO_FLIGHT, departure: NO_FLIGHT });
  const [help, setHelp] = useState<boolean | null>(null); // null = open until there is an itinerary
  const [interests, setInterests] = useState<string[]>([]);
  const [pace, setPace] = useState("balanced");
  const [stepFree, setStepFree] = useState("any"); // suggestion filter only; never stored
  const [budget, setBudget] = useState("");
  const [stopIds, setStopIds] = useState<string[]>([]);
  const [visits, setVisits] = useState<Record<string, number>>({});
  const [seed, setSeed] = useState(1);
  const [why, setWhy] = useState("");
  const [note, setNote] = useState("");
  const [cruiseOn, setCruiseOn] = useState(false);
  const [cruise, setCruise] = useState({ ship: "", allAboard: "20:00", canLeaveTerminal: "08:30", confirmed: false });
  const [tourId, setTourId] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ token: string; expiresAt: string } | null>(null);
  const [saveMsg, setSaveMsg] = useState("");
  const [hydrated, setHydrated] = useState(false);
  const applied = useRef(false);
  // A cruise day always finishes back at the ship.
  const finish = cruiseOn ? "belfast-harbour" : dropoff || pickup;
  // Chosen on purpose, even in the same area: two different Belfast hotels are not "the same place".
  const separateFinish = !cruiseOn && dropoff !== "";
  /** Every change of start, finish or cruise goes through here, so a flight never carries over to another airport. */
  function changeEnds(next: { pickup?: string; dropoff?: string; cruiseOn?: boolean }) {
    const p = next.pickup ?? pickup;
    const c = next.cruiseOn ?? cruiseOn;
    let d = next.dropoff ?? dropoff;
    if (d === p && !needsAddress(p)) d = ""; // one airport, station or harbour is one place
    if (p !== pickup) setFlights((f) => ({ ...f, arrival: NO_FLIGHT }));
    if ((c ? "belfast-harbour" : d || p) !== finish) setFlights((f) => ({ ...f, departure: NO_FLIGHT }));
    setPickup(p); setDropoff(d); setCruiseOn(c);
  }

  // Starting points: ?tour=, ?add=, ?cruise=1, ?plan=<token>
  useEffect(() => {
    const token = params.get("plan");
    const linked = Boolean(token || params.get("tour") || params.get("add") || params.get("cruise"));
    if (applied.current && !linked) return; // our own address tidy-up below, not a new link
    if (!applied.current) {
      const d = readDraft<Draft>();
      if (d.date && d.date >= futureDate(1)) setDate(d.date);
      if (d.startTime && parseHM(d.startTime) !== null) setStartTime(d.startTime);
      if (d.guests && [1, 2, 3, 4].includes(d.guests)) setGuests(d.guests);
      if (d.pickup && zone(d.pickup)) setPickup(d.pickup);
      if (d.dropoff && zone(d.dropoff)) setDropoff(d.dropoff);
      if (Array.isArray(d.interests)) setInterests(d.interests.filter((i) => (TAGS as string[]).includes(i)));
      if (d.pace && ["relaxed", "balanced", "full"].includes(d.pace)) setPace(d.pace);
      if (d.cruiseOn) setCruiseOn(true);
      setCruise((c) => ({ ...c, allAboard: d.allAboard || c.allAboard, canLeaveTerminal: d.canLeaveTerminal || c.canLeaveTerminal }));
      setFlights({ arrival: { ...NO_FLIGHT, time: d.arrivalTime || "" }, departure: { ...NO_FLIGHT, time: d.departureTime || "" } });
    }
    applied.current = true;
    const t = params.get("tour");
    const add = params.get("add");
    const toShip = () => { setCruiseOn(true); setPickup("belfast-harbour"); setFlights({ arrival: NO_FLIGHT, departure: NO_FLIGHT }); };
    if (params.get("cruise") === "1") { toShip(); setStartTime("10:00"); }
    const tour = t ? TOUR_BY_ID.get(t) : undefined;
    if (t && tour) {
      setTourId(t); setStopIds([...tour.stops]); setStartTime(tour.start);
      if (tour.cruise) toShip();
    } else if (add && ATTRACTION_BY_ID.has(add)) { addToSelection(add); setStopIds(getSelection().filter((id) => ATTRACTION_BY_ID.has(id))); }
    else if (getSelection().length) setStopIds(getSelection().filter((id) => ATTRACTION_BY_ID.has(id)));
    if (token) {
      toursApi<{ ok: boolean; plan: { stopIds: string[]; date: string | null; startTime: string; guests: number; pickupZoneId: string; dropoffZoneId?: string | null; separateFinish?: boolean; cruise?: { allAboard: string; canLeaveTerminal: string | null } | null; flightTimes?: { arrival: string | null; departure: string | null }; interests: string[]; pace: string } }>(`/itinerary/saved/${encodeURIComponent(token)}`).then((r) => {
        if (r.ok && r.data?.plan) {
          const p = r.data.plan;
          setStopIds(p.stopIds); if (p.date) setDate(p.date); setStartTime(p.startTime); setGuests(p.guests); setPickup(p.pickupZoneId);
          // Plans saved before the separate finish existed return to the pick-up point.
          setDropoff(p.dropoffZoneId && !p.cruise && (p.separateFinish ?? p.dropoffZoneId !== p.pickupZoneId) ? p.dropoffZoneId : "");
          setCruiseOn(Boolean(p.cruise));
          if (p.cruise) setCruise((c) => ({ ...c, allAboard: p.cruise!.allAboard, canLeaveTerminal: p.cruise!.canLeaveTerminal ?? c.canLeaveTerminal, confirmed: false }));
          setFlights({ arrival: { ...NO_FLIGHT, time: p.flightTimes?.arrival ?? "" }, departure: { ...NO_FLIGHT, time: p.flightTimes?.departure ?? "" } });
          setInterests(p.interests); setPace(p.pace);
          setNote(p.flightTimes?.arrival || p.flightTimes?.departure ? "Your saved plan has been restored. Please add your flight number again and check the time." : "Your saved plan has been restored.");
        } else setNote("That saved plan has expired or was deleted.");
      });
    }
    setHydrated(true);
    // Take the tour link out of the address, so Back or a refresh keeps the customer's own changes. Advertising parameters stay.
    if (!token && linked) {
      const url = new URL(window.location.href);
      for (const k of ["tour", "add", "cruise"]) url.searchParams.delete(k);
      setSelection(t && tour ? [...tour.stops] : getSelection());
      window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
    }
  }, [params]);
  useEffect(() => {
    if (hydrated) writeDraft({ date, startTime, guests, pickup, dropoff, interests, pace, cruiseOn, allAboard: cruise.allAboard, canLeaveTerminal: cruise.canLeaveTerminal, arrivalTime: flights.arrival.time, departureTime: flights.departure.time } satisfies Draft);
  }, [hydrated, date, startTime, guests, pickup, dropoff, interests, pace, cruiseOn, cruise.allAboard, cruise.canLeaveTerminal, flights.arrival.time, flights.departure.time]);

  useEffect(() => { if (hydrated) setSelection(stopIds); }, [stopIds, hydrated]);
  const startMinutes = parseHM(startTime);
  const showHelp = help ?? stopIds.length === 0;
  // The same day facts go to the fit check, the suggestions and the "still fits" ideas, so they can never disagree.
  const day = useMemo(() => ({
    date, startMinutes, pickupZoneId: pickup, dropoffZoneId: finish, separateFinish, guests,
    flights: { arrival: { time: flights.arrival.tbc ? "" : flights.arrival.time }, departure: { time: flights.departure.tbc ? "" : flights.departure.time } },
    cruise: cruiseOn ? { allAboard: cruise.allAboard, canLeaveTerminal: cruise.canLeaveTerminal, confirmed: cruise.confirmed } : undefined,
  }), [date, startMinutes, pickup, finish, separateFinish, guests, flights, cruiseOn, cruise]);
  const result: Result | null = useMemo(() => {
    if (stopIds.length === 0 || startMinutes === null) return null;
    return publicView(buildSchedule({ ...day, stopIds, visitMinutes: visits })) as Result;
  }, [stopIds, startMinutes, day, visits]);

  const runSuggest = useCallback((surprise: boolean, nextSeed: number) => {
    if (startMinutes === null) return;
    const budgetPence = budget ? Math.round(Number(budget) * 100) : undefined;
    const s = suggest({
      ...day, interests, pace, mobility: stepFree, surprise, seed: nextSeed,
      budgetPence: Number.isFinite(budgetPence) ? budgetPence : undefined,
      cruiseScope: cruiseOn ? "belfastOnly" : undefined,
    });
    setSeed(nextSeed); setTourId(null); setVisits({}); setHelp(true);
    if (s.ok) { setStopIds(s.stopIds); setWhy([s.why, s.budgetNote].filter(Boolean).join(" ")); } else setWhy(s.message ?? "");
  }, [startMinutes, day, interests, pace, stepFree, budget, cruiseOn]);

  const additions = useMemo(() => {
    if (stopIds.length === 0 || startMinutes === null || stopIds.length >= 8) return [];
    return suggestAdditions({ ...day, stopIds, visitMinutes: visits }, interests) as { id: string; name: string; minutes: number }[];
  }, [stopIds, startMinutes, day, visits, interests]);

  const move = (i: number, d: number) => setStopIds((ids) => { const n = [...ids]; const j = i + d; if (j < 0 || j >= n.length) return ids; [n[i], n[j]] = [n[j], n[i]]; return n; });
  const remove = (id: string) => { setStopIds((ids) => ids.filter((x) => x !== id)); setTourId(null); };
  const toggle = (t: string) => setInterests((l) => (l.includes(t) ? l.filter((x) => x !== t) : [...l, t]));

  async function save() {
    setSaveMsg("");
    const r = await toursApi<{ ok: boolean; token: string; expiresAt: string }>("/itinerary/save", { method: "POST", body: JSON.stringify({ plan: { stopIds, date, startTime, guests, pickupZoneId: pickup, dropoffZoneId: finish, separateFinish, interests, pace,
      cruise: cruiseOn ? { allAboard: cruise.allAboard, canLeaveTerminal: cruise.canLeaveTerminal } : null, flightTimes: { arrival: isAirport(pickup) ? flights.arrival.time : null, departure: isAirport(finish) ? flights.departure.time : null } } }) });
    if (r.ok && r.data?.token) { setSaved({ token: r.data.token, expiresAt: r.data.expiresAt }); setSaveMsg("Saved. Anyone with the link can open this plan until it expires. You can delete it at any time."); }
    else setSaveMsg(r.status === 429 ? "Too many saves just now. Please try again later." : toursApiConfigured ? "We could not save this plan. Please try again." : "Saving is not connected in this preview build.");
  }
  async function unsave() {
    if (!saved) return;
    await toursApi(`/itinerary/saved/${encodeURIComponent(saved.token)}`, { method: "DELETE" });
    setSaved(null); setSaveMsg("Your saved plan has been deleted.");
  }
  const link = saved && typeof window !== "undefined" ? `${window.location.origin}${window.location.pathname}?plan=${saved.token}` : "";

  return (
    <div className="pt-builder" style={{ marginTop: 28 }}>
      <div className="pt-panel pt-form">
        <h2 style={{ fontSize: "1.6rem" }}><span className="pt-step">1</span>Your day</h2>
        <div className="pt-two">
          <div><label htmlFor="d">Date</label><input id="d" type="date" value={date} min={futureDate(1)} onChange={(e) => setDate(e.target.value)} /></div>
          <div><label htmlFor="t">Start time</label><input id="t" type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} /></div>
        </div>
        <div><label htmlFor="g">Guests (up to 4)</label><select id="g" value={guests} onChange={(e) => setGuests(Number(e.target.value))}>{[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}</option>)}</select></div>
        <div><label htmlFor="p">Start from</label><select id="p" value={pickup} onChange={(e) => changeEnds({ pickup: e.target.value })}>{(ZONES as readonly Zone[]).map((z) => <option key={z.id} value={z.id}>{z.label}</option>)}</select>
          {cruiseOn ? null : <p className="pt-muted" style={{ marginTop: 6 }}>Staying in Dublin? That is by request only: <Link className="pt-inline" href="/tours/#message">send us a message</Link>.</p>}</div>
        {isAirport(pickup) ? <FlightFields kind="arrival" airport={zone(pickup)!.label} value={flights.arrival} onChange={(arrival) => setFlights((f) => ({ ...f, arrival }))} hint={result?.airport?.earliestStart && result.airport.earliestStart !== startTime ? { time: result.airport.earliestStart, use: () => setStartTime(result.airport!.earliestStart!) } : null} /> : null}
        <div>
          <label htmlFor="q">Finish at</label>
          {cruiseOn ? <select id="q" disabled value="ship"><option value="ship">Belfast Harbour, back at your ship</option></select> : (
            <select id="q" value={dropoff} onChange={(e) => changeEnds({ dropoff: e.target.value })}>
              <option value="">Same as pick-up</option>
              {(ZONES as readonly Zone[]).filter((z) => z.id !== pickup || needsAddress(z.id)).map((z) => <option key={z.id} value={z.id}>{z.id === pickup ? `${z.label.replace(" (we confirm a supplement)", "")} (different address)` : z.label}</option>)}
            </select>
          )}
          {!cruiseOn && !dropoff ? <p className="pt-muted" style={{ marginTop: 6 }}>Landing in Belfast or flying home? You can start or finish at an airport.</p> : null}
        </div>
        {!cruiseOn && isAirport(finish) ? <FlightFields kind="departure" airport={zone(finish)!.label} value={flights.departure} onChange={(departure) => setFlights((f) => ({ ...f, departure }))} hint={null} /> : null}
        <label className="check"><input type="checkbox" checked={cruiseOn} onChange={(e) => changeEnds(e.target.checked ? { cruiseOn: true, pickup: "belfast-harbour" } : { cruiseOn: false })} /> I am on a cruise and must be back for all-aboard</label>
        {cruiseOn ? (
          <div className="pt-form">
            <div className="pt-two">
              <div><label htmlFor="cs">Ship</label><input id="cs" value={cruise.ship} onChange={(e) => setCruise({ ...cruise, ship: e.target.value })} /></div>
              <div><label htmlFor="ca">All-aboard time</label><input id="ca" type="time" value={cruise.allAboard} onChange={(e) => setCruise({ ...cruise, allAboard: e.target.value })} /></div>
            </div>
            <div><label htmlFor="cl">Earliest you can leave the terminal</label><input id="cl" type="time" value={cruise.canLeaveTerminal} onChange={(e) => setCruise({ ...cruise, canLeaveTerminal: e.target.value })} /></div>
            <label className="check"><input type="checkbox" checked={cruise.confirmed} onChange={(e) => setCruise({ ...cruise, confirmed: e.target.checked })} /> These times come from my cruise line</label>
          </div>
        ) : null}
        <div className="pt-help">
          <button type="button" className="pt-help-toggle" aria-expanded={showHelp} aria-controls="pt-help" onClick={() => setHelp(!showHelp)}><span>Help me choose places</span><span aria-hidden="true">{showHelp ? "−" : "+"}</span></button>
          <div id="pt-help" className="pt-form" hidden={!showHelp}>
        <div>
          <span className="lbl">What do you enjoy?</span>
          <div className="pt-chips">{TAGS.map((t: string) => <button type="button" key={t} className="pt-chip" aria-pressed={interests.includes(t)} onClick={() => toggle(t)}>{(TAG_LABELS as Record<string, string>)[t] ?? t}</button>)}</div>
        </div>
        <div className="pt-two">
          <div><label htmlFor="pace">Pace</label><select id="pace" value={pace} onChange={(e) => setPace(e.target.value)}><option value="relaxed">Relaxed (fewer stops)</option><option value="balanced">Balanced</option><option value="full">Full (more stops)</option></select></div>
          <div><label htmlFor="mob">Walking preference (a provisional guide only)</label><select id="mob" value={stepFree} onChange={(e) => setStepFree(e.target.value)}><option value="any">No preference</option><option value="avoid-steep">Prefer gentler walking</option><option value="level-only">Prefer the least walking</option></select></div>
        </div>
        <div><label htmlFor="b">Flexible budget for the day, £ (optional)</label><input id="b" inputMode="numeric" value={budget} placeholder="e.g. 450" onChange={(e) => setBudget(e.target.value.replace(/[^\d]/g, ""))} /><p className="pt-muted" style={{ marginTop: 6 }}>A budget only steers suggestions. It never changes our prices or removes safety checks.</p></div>
        <div className="pt-actions" style={{ marginTop: 4 }}>
          <button type="button" className="pt-btn green" onClick={() => runSuggest(false, seed)}>Suggest a day</button>
          <button type="button" className="pt-btn alt" onClick={() => runSuggest(true, Math.floor(Math.random() * 1e6))}>Surprise me</button>
          {stopIds.length > 0 ? <button type="button" className="pt-btn alt" onClick={() => runSuggest(false, seed + 1)}>Reshuffle</button> : null}
        </div>
          </div>
        </div>
        {why ? <p className="pt-muted" aria-live="polite">{why}</p> : null}
        {note ? <p className="pt-muted" aria-live="polite">{note}</p> : null}
      </div>

      <div style={{ display: "grid", gap: 20, minWidth: 0 }}>
        {!result ? (
          <div className="pt-panel"><h2 style={{ fontSize: "1.6rem" }}>Your itinerary</h2><p className="pt-muted" style={{ marginTop: 10 }}>Choose “Suggest a day” or “Surprise me”, or start from a <Link href="/private-tours/#tours">signature tour</Link> or the <Link href="/private-tours/attractions/">attraction library</Link>.</p></div>
        ) : (
          <>
            <div className={`pt-status ${result.status}`} role="status" aria-live="polite">
              {result.status === "fits" ? "This day fits." : result.status === "tight" ? "This day fits, but check the notes." : "This day does not fit yet."}
              {result.issues.length ? <ul className="pt-issues">{result.issues.map((i, n) => <li key={n}>{i.message}</li>)}</ul> : null}
              {result.ok ? <a className="pt-jump" href="#request">Happy with it? Request your quote</a> : null}
            </div>
            <div className="pt-panel">
              <h2 style={{ fontSize: "1.6rem" }}><span className="pt-step">2</span>{tourId ? TOUR_BY_ID.get(tourId)?.name : "Your itinerary"}</h2>
              <div className="pt-stats">
                <div><b>{toHM(result.customer.startMinutes)}</b><span>Pick-up</span></div>
                <div><b>{toHM(result.customer.endMinutes)}</b><span>{finish === pickup && !separateFinish ? "Back at" : "Finish"}</span></div>
                <div><b>{durationLabel(result.customer.durationMinutes)}</b><span>Total</span></div>
              </div>
              <p className="pt-route"><b>Start:</b> {zoneName(pickup)}<br /><b>Finish:</b> {finishName(pickup, finish, separateFinish)}</p>
              {result.airport?.latestArrival ? <p className="pt-muted">Your {result.airport.departure} flight: we plan to have you at the airport by {result.airport.latestArrival}.</p> : null}
              {result.cruise ? <p className="pt-muted">Latest safe return {result.cruise.latestBack} ({result.cruise.bufferMinutes}-minute buffer plus a traffic margin before {result.cruise.allAboard}).</p> : null}
              <ol className="pt-timeline">
                {result.customer.items.map((i, n) => {
                  const idx = stopIds.indexOf(i.id);
                  return (
                    <li key={`${i.id}-${n}`}>
                      <time>{toHM(i.startMinutes)}</time>
                      <div>
                        {i.driveMinutes ? <div className="drive">{i.driveMinutes} min drive (estimate)</div> : null}
                        <div className="name">{i.name}</div>
                        {i.minutes ? <div className="pt-muted">{i.minutes} min</div> : null}
                        {i.type === "stop" ? (
                          <div className="pt-row">
                            <button type="button" className="pt-chip" onClick={() => move(idx, -1)} disabled={idx === 0} aria-label={`Move ${i.name} earlier`}>↑</button>
                            <button type="button" className="pt-chip" onClick={() => move(idx, 1)} disabled={idx === stopIds.length - 1} aria-label={`Move ${i.name} later`}>↓</button>
                            <button type="button" className="pt-chip" onClick={() => setVisits((v) => ({ ...v, [i.id]: Math.max(i.minMinutes ?? 15, i.minutes - 15) }))} aria-label={`Shorter visit at ${i.name}`}>−15 min</button>
                            <button type="button" className="pt-chip" onClick={() => setVisits((v) => ({ ...v, [i.id]: Math.min(i.maxMinutes ?? 240, i.minutes + 15) }))} aria-label={`Longer visit at ${i.name}`}>+15 min</button>
                            <button type="button" className="pt-chip" onClick={() => remove(i.id)} aria-label={`Remove ${i.name}`}>Remove</button>
                          </div>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ol>
              {additions.length ? (
                <div style={{ marginTop: 16 }}><span className="lbl">Add something that still fits</span>
                  <div className="pt-chips">{additions.map((a) => <button type="button" key={a.id} className="pt-chip" onClick={() => { setStopIds((ids) => [...ids, a.id]); setTourId(null); }}>+ {a.name}</button>)}</div>
                </div>
              ) : null}
              <div style={{ marginTop: 18 }}>
                <div className="pt-price">Price confirmed in your personal quote<small>Our published private tour prices apply to the signature tours. A tailored route is priced personally, and nothing is booked or charged until you accept your quote.</small></div>
                {result.reviewRequired ? <p className="pt-note" style={{ marginTop: 10 }}>We will review this plan personally before quoting.</p> : null}
              </div>
              <div className="pt-actions">
                <button type="button" className="pt-btn alt small" onClick={save} disabled={!!saved}>Save this plan (30 days)</button>
                {saved ? <button type="button" className="pt-btn alt small" onClick={unsave}>Delete saved plan</button> : null}
              </div>
              {saveMsg ? <p className="pt-muted" style={{ marginTop: 8 }} aria-live="polite">{saveMsg}</p> : null}
              {link ? <p className="pt-muted" style={{ wordBreak: "break-all" }}>{link}</p> : null}
            </div>
            <EnquiryForm result={result} date={date} startTime={startTime} guests={guests} pickup={pickup} finish={finish} separateFinish={separateFinish} flights={flights} stopIds={stopIds} visits={visits} tourId={tourId} cruiseOn={cruiseOn} cruise={cruise} />
          </>
        )}
      </div>
    </div>
  );
}

const zoneName = (id: string) => (zone(id)?.label ?? "").replace(" (we confirm a supplement)", "");

const finishName = (pickup: string, finish: string, separate: boolean) => (finish !== pickup ? zoneName(finish) : separate ? `${zoneName(finish)} (a different address)` : "Same as pick-up");

/** Each Belfast airport has one terminal, so there is nothing to ask about terminals. */
function FlightFields({ kind, airport, value, onChange, hint }: { kind: "arrival" | "departure"; airport: string; value: Flight; onChange: (f: Flight) => void; hint: { time: string; use: () => void } | null }) {
  const arriving = kind === "arrival";
  return (
    <fieldset className="pt-flight">
      <legend>{arriving ? "Your flight in" : "Your flight home"}</legend>
      <p className="pt-muted">{airport}</p>
      {value.tbc ? null : (
        <div className="pt-two">
          <div><label htmlFor={`${kind}-n`}>Flight number</label><input id={`${kind}-n`} autoComplete="off" autoCapitalize="characters" maxLength={9} placeholder="e.g. BA1420" value={value.number} onChange={(e) => onChange({ ...value, number: e.target.value.toUpperCase() })} /></div>
          <div><label htmlFor={`${kind}-t`}>{arriving ? "Landing time" : "Departure time"}</label><input id={`${kind}-t`} type="time" value={value.time} onChange={(e) => onChange({ ...value, time: e.target.value })} /></div>
        </div>
      )}
      {!value.tbc && hint ? <p className="pt-muted">Allow time for bags. <button type="button" className="link" onClick={hint.use}>Start at {hint.time}</button></p> : null}
      {!arriving && !value.tbc ? <p className="pt-muted">We plan to have you there at least 2 hours before, with extra time for traffic.</p> : null}
      <label className="check"><input type="checkbox" checked={value.tbc} onChange={(e) => onChange({ ...NO_FLIGHT, tbc: e.target.checked })} /> {arriving ? "I don’t have flight details yet, or I’m not flying in" : "I don’t have flight details yet, or I’m not flying out"}</label>
    </fieldset>
  );
}

function EnquiryForm({ result, date, startTime, guests, pickup, finish, separateFinish, flights, stopIds, visits, tourId, cruiseOn, cruise }: {
  result: Result; date: string; startTime: string; guests: number; pickup: string; finish: string; separateFinish: boolean; flights: Flights; stopIds: string[]; visits: Record<string, number>; tourId: string | null; cruiseOn: boolean; cruise: { ship: string; allAboard: string; canLeaveTerminal: string; confirmed: boolean };
}) {
  const [f, setF] = useState({ name: "", email: "", phone: "", contactVia: "email", large: 0, cabin: 0, notes: "", consent: false, mobilityConsent: false, website: "" });
  const [mobility, setMobility] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Receipt | null>(null);
  const [error, setError] = useState("");
  // An address belongs to the area it was typed for, so it can never show or be sent for another one.
  const [startNote, setStartNote] = useState({ area: "", text: "" });
  const [finishNote, setFinishNote] = useState({ area: "", text: "" });
  const pickupNote = startNote.area === pickup ? startNote.text : "";
  const dropoffNote = separateFinish && finishNote.area === finish ? finishNote.text : "";
  const doneRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (done) { doneRef.current?.scrollIntoView({ block: "center" }); doneRef.current?.focus({ preventScroll: true }); } }, [done]);
  const arriving = isAirport(pickup);
  const departing = !cruiseOn && isAirport(finish);
  const flightProblem = (f: Flight, what: string) => (f.tbc ? "" : !f.number || !f.time ? `Please add ${what} number and time in “Your day”, or tick that you don’t have them yet.` : !FLIGHT_NUMBER.test(f.number.trim()) ? `Please check ${what} number, for example BA1420.` : "");
  const set = (k: string, v: string | number | boolean) => setF((s) => ({ ...s, [k]: v }));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (!result.ok) { setError("Please fix the problems above before requesting a quote."); return; }
    const problem = (!f.name.trim() && "Please enter your name.") || (!/^\S+@\S+\.\S{2,}$/.test(f.email.trim()) && "Please enter your email address.") ||
      (f.contactVia !== "email" && !f.phone.trim() && "Please enter a phone or WhatsApp number, or choose email.") ||
      (needsAddress(pickup) && !pickupNote.trim() && "Please tell us the hotel or address you start from.") ||
      (separateFinish && needsAddress(finish) && !dropoffNote.trim() && "Please tell us the hotel or address you finish at.") ||
      (arriving && flightProblem(flights.arrival, "your arriving flight")) || (departing && flightProblem(flights.departure, "your departing flight")) ||
      (!f.consent && "Please tick the box to let us store your details for the quote.");
    if (problem) { setError(problem); return; }
    const flight = (x: Flight) => (x.tbc ? { number: "", time: "" } : { number: x.number.trim(), time: x.time });
    setBusy(true);
    const body = {
      name: f.name, email: f.email, phone: f.phone, contactVia: f.contactVia, date, startTime, guests, pickupZoneId: pickup, dropoffZoneId: finish, separateFinish, pickupNote, dropoffNote,
      flights: { arrival: arriving ? flight(flights.arrival) : undefined, departure: departing ? flight(flights.departure) : undefined },
      stopIds, tourId, visitMinutes: visits, luggage: { large: Number(f.large), cabin: Number(f.cabin) }, notes: f.notes, website: f.website, consentToStore: f.consent,
      cruise: cruiseOn ? { ship: cruise.ship, allAboard: cruise.allAboard, canLeaveTerminal: cruise.canLeaveTerminal, confirmed: cruise.confirmed } : undefined,
      mobility: mobility.length ? { preferences: mobility, consent: f.mobilityConsent } : undefined,
    };
    const r = await toursApi<Receipt>("/enquiries", { method: "POST", body: JSON.stringify(body) });
    setBusy(false);
    if (r.ok && r.data?.ok) setDone(r.data);
    else if (r.status === 429) setError("You have sent several requests recently. Please try again later.");
    else if (r.status === 400 && r.data?.errors) setError(`Please check: ${[...new Set(r.data.errors.map((x) => ERROR_LABELS[x] ?? "your details"))].join(", ")}.`);
    else setError(toursApiConfigured ? "We could not send your request, and nothing has been lost. Please try again in a moment." : "Requests are not connected in this preview build.");
  }

  if (done) return (
    <div className="pt-ok" role="status" ref={doneRef} tabIndex={-1}>
      <h2 style={{ fontSize: "1.5rem" }}>Request received</h2>
      <p style={{ marginTop: 8 }}>{done.message}</p>
      <p style={{ marginTop: 8 }}><b>Reference {done.reference}</b></p>
      <p className="pt-muted" style={{ marginTop: 8 }}>{date.split("-").reverse().join("/")} at {startTime}, {guests} guest{guests === 1 ? "" : "s"}. Start: {zoneName(pickup)}. Finish: {finishName(pickup, finish, separateFinish)}.</p>
      <p className="pt-muted" style={{ marginTop: 8 }}>{TOURS_LIVE ? "This is a request, not a booking. Please keep your reference." : "This is a staging preview: no real quote will be sent."}</p>
    </div>
  );

  return (
    <form id="request" className="pt-panel pt-form" onSubmit={submit} noValidate>
      <h2 style={{ fontSize: "1.6rem" }}><span className="pt-step">3</span>Request a private quote</h2>
      <p className="pt-muted">No payment is taken. We check availability and reply with a personal quote valid for 7 days.</p>
      <div className="pt-two">
        <div><label htmlFor="n">Your name</label><input id="n" autoComplete="name" value={f.name} onChange={(e) => set("name", e.target.value)} required /></div>
        <div><label htmlFor="e">Email</label><input id="e" type="email" autoComplete="email" value={f.email} onChange={(e) => set("email", e.target.value)} required /></div>
      </div>
      <div className="pt-two">
        <div><label htmlFor="ph">Phone or WhatsApp (optional)</label><input id="ph" type="tel" autoComplete="tel" value={f.phone} onChange={(e) => set("phone", e.target.value)} /></div>
        <div><label htmlFor="cv">Best way to reach you</label><select id="cv" value={f.contactVia} onChange={(e) => set("contactVia", e.target.value)}><option value="email">Email</option><option value="whatsapp">WhatsApp</option><option value="phone">Phone</option></select></div>
      </div>
      <div><label htmlFor="pn">{needsAddress(pickup) ? "Hotel or address you start from" : `Anything about meeting you at ${zoneName(pickup)}? (optional)`}</label><input id="pn" maxLength={200} placeholder={needsAddress(pickup) ? "Hotel name, or address and postcode" : ""} value={pickupNote} onChange={(e) => setStartNote({ area: pickup, text: e.target.value })} /></div>
      {separateFinish ? <div><label htmlFor="dn">{needsAddress(finish) ? "Hotel or address you finish at" : `Anything about your drop-off at ${zoneName(finish)}? (optional)`}</label><input id="dn" maxLength={200} placeholder={needsAddress(finish) ? "Hotel name, or address and postcode" : ""} value={dropoffNote} onChange={(e) => setFinishNote({ area: finish, text: e.target.value })} /></div> : null}
      <div className="pt-two">
        <div><label htmlFor="lg">Large suitcases</label><select id="lg" value={f.large} onChange={(e) => set("large", Number(e.target.value))}>{[0, 1, 2, 3, 4].map((n) => <option key={n}>{n}</option>)}</select></div>
        <div><label htmlFor="cb">Cabin bags</label><select id="cb" value={f.cabin} onChange={(e) => set("cabin", Number(e.target.value))}>{[0, 1, 2, 3, 4].map((n) => <option key={n}>{n}</option>)}</select></div>
      </div>
      <p className="pt-muted">The car takes up to 4 guests, as long as the luggage fits. We check yours before quoting.</p>
      <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="lbl">Mobility or access needs (optional)</legend>
        <div className="pt-chips">{MOBILITY_CHOICES.map(([id, label]) => <button type="button" key={id} className="pt-chip" aria-pressed={mobility.includes(id)} onClick={() => setMobility((m) => (m.includes(id) ? m.filter((x) => x !== id) : [...m, id]))}>{label}</button>)}</div>
        {mobility.length ? <label className="check" style={{ marginTop: 10 }}><input type="checkbox" checked={f.mobilityConsent} onChange={(e) => set("mobilityConsent", e.target.checked)} /> I agree you may store these needs to plan my day. They are used only for this request and are never used for marketing or analytics.</label> : null}
      </fieldset>
      <div><label htmlFor="no">Anything else we should know?</label><textarea id="no" value={f.notes} maxLength={1000} onChange={(e) => set("notes", e.target.value)} /></div>
      <div className="pt-hp" aria-hidden="true"><label htmlFor="web">Website</label><input id="web" tabIndex={-1} autoComplete="off" value={f.website} onChange={(e) => set("website", e.target.value)} /></div>
      <label className="check"><input type="checkbox" checked={f.consent} onChange={(e) => set("consent", e.target.checked)} /> I agree My Airport Taxi NI may store these details for 30 days to prepare and send my quote.</label>
      {error ? <p className="pt-status blocked" role="alert">{error}</p> : null}
      <button className="pt-btn green" type="submit" disabled={busy}>{busy ? "Sending…" : "Request my private quote"}</button>
    </form>
  );
}
