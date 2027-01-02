"use client";

/**
 * Add a stop (#1462): a preview to tap through on any device, with no sign-in. It is the site's own quote form and the
 * real stop rows, on made-up addresses and example prices. Nothing is looked up, sent, saved or bookable, and the live
 * website shows a short note instead.
 */
import { useEffect, useRef, useState } from "react";
import HomepageQuoteFields from "@/components/HomepageQuoteFields";
import JourneyStops, { stopsConfirmed, type StopDraft } from "@/components/JourneyStops";
import { answerWithSamples, examplePrice, type PreviewPrice } from "@/lib/add-a-stop-preview";
import { quickSelectToPlace, type SelectedPlace } from "@/lib/selected-place";
import { useMobileDesign2 } from "@/lib/use-mobile-design2";
import { useMobileDesign3 } from "@/lib/use-mobile-design3";
import { hostnameIsPricingPreview } from "../../shared/pricing-preview-isolation";

const money = (gbp: number) => `£${gbp.toFixed(gbp % 1 ? 2 : 0)}`;
type End = { text: string; place: SelectedPlace | null };
const EMPTY: End = { text: "", place: null };
const chosen = (place: SelectedPlace): End => ({ text: place.displayAddress || place.formattedAddress, place });
const places = (stops: StopDraft[]) => stops.flatMap((stop) => (stop.place ? [stop.place] : []));

export default function AddAStopPreviewClient() {
  const [allowed, setAllowed] = useState<boolean | null>(null);
  useEffect(() => {
    const preview = hostnameIsPricingPreview(window.location.hostname);
    setAllowed(preview);
    if (preview) return answerWithSamples();
  }, []);
  if (!allowed) {
    return <main className="min-h-screen bg-navy px-4 py-10 text-white"><p className="mx-auto max-w-xl">{allowed === false ? "This page is for previews only." : "Loading the preview…"}</p></main>;
  }
  return <Preview />;
}

function Preview() {
  const design2 = useMobileDesign2(), design3 = useMobileDesign3();
  const [pickup, setPickup] = useState<End>(EMPTY);
  const [dropoff, setDropoff] = useState<End>(EMPTY);
  const [mode, setMode] = useState<"one-way" | "return">("one-way");
  const [out, setOut] = useState<StopDraft[]>([]);
  const [back, setBack] = useState<StopDraft[]>([]);
  const [party, setParty] = useState<{ passengers: number | null; suitcases: number | null }>({ passengers: 2, suitcases: 2 });
  const [event, setEvent] = useState(false);
  const [problem, setProblem] = useState("");
  const [tried, setTried] = useState(false);
  const [price, setPrice] = useState<PreviewPrice | null>(null);
  const answer = useRef<HTMLDivElement>(null);
  useEffect(() => { if (price) answer.current?.scrollIntoView({ block: "center", behavior: "smooth" }); }, [price]);

  /** A change makes the price on screen out of date. */
  const edit = <T,>(set: (value: T) => void) => (value: T) => { set(value); setPrice(null); setProblem(""); };
  const returning = mode === "return";
  function getPrice() {
    setTried(true);
    if (!pickup.place || !dropoff.place) return;
    if (!stopsConfirmed(out) || (returning && !stopsConfirmed(back))) { setProblem("Choose each stop from the suggestions, or remove it."); return; }
    const result = examplePrice({ pickup: pickup.place, dropoff: dropoff.place, returning, outbound: places(out), back: places(back) });
    if (result.ok) { setProblem(""); setPrice(result); } else setProblem(result.message);
  }
  const extraFare = price?.legs.reduce((sum, leg) => sum + leg.extraMilesFareGbp, 0) ?? 0;
  const extraMiles = price ? Math.round(price.legs.reduce((sum, leg) => sum + leg.extraMiles, 0) * 10) / 10 : 0;
  const rows: [string, string][] = price ? [
    [returning ? "Journey, both ways" : "Journey", money(price.fareGbp)],
    ...(price.stops ? [[`Extra miles (${extraMiles})`, money(extraFare)], [`${price.stops} ${price.stops === 1 ? "stop" : "stops"} at ${money(price.chargeGbp)}`, money(price.stops * price.chargeGbp)]] as [string, string][] : []),
    ...(price.discountGbp ? [["5% return discount", `−${money(price.discountGbp)}`]] as [string, string][] : []),
  ] : [];

  return (
    <main className="overflow-x-clip pb-16" data-white-quote="" data-add-a-stop-preview="">
      <section data-desktop-roomy="" data-desktop-split="" className="homepage-hero relative max-w-full overflow-x-clip bg-navy" style={{ paddingTop: "1rem" }}>
        <div className="w-full !max-w-none">
        <div className="mx-auto w-full max-w-[35rem] px-4">
          <p role="note" className="mb-3 rounded-xl border border-[#e0b44c] bg-[#fff4d6] px-3 py-3 text-sm font-semibold text-[#5c3d00]">
            Preview only. Made-up addresses, with example mileage and prices, not your real fares. Nothing can be booked.
          </p>
          <p className="mb-3 text-sm text-[#071c38]">Type any letter in an address box and choose from the list.</p>
          <div id="quote">
            <div data-quote-presentation="homepage" {...(design3 ? { "data-d3-render": "" } : {})} {...(design2 ? { "data-d2": "journey" } : {})} className="quote-flow glass-card min-w-0 rounded-[1.1rem] px-3 py-2.5 sm:rounded-[1.35rem] sm:p-7 lg:p-6 xl:p-7">
              <form id="quoteForm" className="relative space-y-2.5 overflow-visible sm:space-y-4 lg:space-y-3.5" onSubmit={(submit) => submit.preventDefault()}>
                <div id="step1-journey-details" className="space-y-0 sm:space-y-4">
                  <HomepageQuoteFields
                    design2={design2} design3={design3} homepagePolish quickPicks
                    onQuickPickAirport={(code) => {
                      const place = quickSelectToPlace(code);
                      if (place) edit(!pickup.place && dropoff.place ? setPickup : setDropoff)(chosen(place));
                    }}
                    journeyMode={mode} onJourneyModeChange={edit(setMode)}
                    pickupAddress={pickup.text} dropoffAddress={dropoff.text}
                    onPickupChange={(text) => edit(setPickup)({ text, place: null })}
                    onDropoffChange={(text) => edit(setDropoff)({ text, place: null })}
                    onPickupPlaceSelect={(place) => edit(setPickup)(chosen(place))}
                    onDropoffPlaceSelect={(place) => edit(setDropoff)(chosen(place))}
                    pickupPlaceError="" dropoffPlaceError=""
                    pickupConfirmedPlace={pickup.place} dropoffConfirmedPlace={dropoff.place}
                    onClearPickup={() => edit(setPickup)(EMPTY)} onClearDropoff={() => edit(setDropoff)(EMPTY)}
                    addressLookupCode=""
                    onSwap={() => { setPickup(dropoff); edit(setDropoff)(pickup); }}
                    passengers={party.passengers} suitcases={party.suitcases}
                    onPassengersChange={(passengers) => edit(setParty)({ ...party, passengers })}
                    onSuitcasesChange={(suitcases) => edit(setParty)({ ...party, suitcases })}
                    passengersError="" suitcasesError="" publicMinibusEnabled
                    eventTransfer={event} onEventTransferChange={setEvent}
                    onRequestPrice={getPrice}
                    quoteReady={Boolean(pickup.place && dropoff.place && party.passengers && party.suitcases != null)}
                    scheduleComplete capacityConfirmationRequired={false} capacityConfirmed onCapacityConfirmedChange={() => {}}
                    formResetKey={0}
                    outboundStops={<JourneyStops tone="dark" direction="outbound" stops={out} onChange={edit(setOut)} showErrors={tried} />}
                    returnStops={
                      <>
                        <JourneyStops tone="dark" direction="return" stops={back} onChange={edit(setBack)} showErrors={tried} />
                        {out.length && !back.length ? <p className="text-sm text-white/85">Your return goes straight back unless you add a stop.</p> : null}
                      </>
                    }
                  />
                </div>
              </form>
            </div>
          </div>
          {problem ? <p role="alert" className="mt-3 rounded-xl bg-[#fde8e8] px-3 py-3 text-sm font-semibold text-[#9f1c1c]">{problem}</p> : null}
          {price ? (
            <div ref={answer} data-preview-price role="status" className="mt-4 space-y-3 md:max-[1199px]:mt-12 rounded-2xl border border-[#071c38]/15 bg-white p-4 text-[#071c38] shadow-sm sm:p-5">
              <div>
                <p className="text-sm font-semibold">Example price</p>
                <p className="text-4xl font-bold">{money(price.amount)}</p>
              </div>
              {price.legs.map((leg) => {
                const ends = [pickup.text, dropoff.text];
                const [from, to] = leg.direction === "outbound" ? ends : [...ends].reverse();
                return (
                  <div key={leg.direction} data-preview-leg={leg.direction} className="text-sm">
                    {returning ? <p className="font-bold">{leg.direction === "outbound" ? "Outbound" : "Return"}</p> : null}
                    <ol className="mt-1 space-y-1 border-l-2 border-[#16803C] pl-3">
                      <li>{from}</li>
                      {leg.via.map((stop, i) => <li key={i}><span className="font-semibold">Stop {i + 1}:</span> {stop}</li>)}
                      <li>{to}</li>
                    </ol>
                  </div>
                );
              })}
              {price.stops ? <p className="text-sm">{price.minutes} minutes included at each stop.</p> : null}
              <details className="border-t border-[#071c38]/15 pt-1 text-sm" open>
                <summary className="min-h-11 cursor-pointer py-3 font-semibold">How this example adds up</summary>
                <dl className="space-y-1">
                  {rows.map(([label, value]) => <div key={label} className="flex justify-between gap-3"><dt>{label}</dt><dd className="whitespace-nowrap font-semibold">{value}</dd></div>)}
                  <div className="flex justify-between gap-3 border-t border-[#071c38]/15 pt-1 font-bold"><dt>Total</dt><dd>{money(price.amount)}</dd></div>
                </dl>
              </details>
            </div>
          ) : null}
        </div>
        </div>
      </section>
    </main>
  );
}
