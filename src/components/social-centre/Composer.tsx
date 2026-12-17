"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  addDays, formatSocialGbp, linkUsage, londonLocal, longDate, PAGE_BUTTON_LINE, reviewPost, SOCIAL_SITE, SOCIAL_TOPIC_LABEL, SOCIAL_TOPICS, suggestLinkMode,
  type SocialContent, type SocialFare, type SocialFareRequest, type SocialPost, type SocialReview, type SocialTopic,
} from "../../../shared/social-centre";
import { fareConditions, seasonFor, TOPIC_PAGE, writeDraft, type SeasonId } from "../../../shared/social-drafts";
import { photoThumb, SOCIAL_PHOTOS } from "../../../shared/social-photos";
import type { BelfastEventPublic } from "../../../shared/belfast-events";
import { fetchPublicBelfastEvents } from "@/lib/belfast-events-api";
import { useGoogleReviewSummary } from "@/lib/google-review-summary";
import { preparePhoto } from "@/lib/social-graphic";
import { SOCIAL_PLACES } from "@/lib/social-places";
import type { SavedPost, SocialApi, SocialState } from "@/lib/social-centre-api";
import { FacebookPreview, Issues, niceMoment, uploadSrc } from "./parts";
import styles from "./SocialCentre.module.css";

export type ComposerSeed = { topic?: SocialTopic; season?: SeasonId; plannedFor?: string | null; link?: "page-button" | "external"; origin?: "owner" | "idea" };

const SEASON_LABEL: Record<SeasonId, string> = { christmas: "Christmas", "new-year": "New year", spring: "Spring", summer: "Summer", "half-term": "Half-term", autumn: "Autumn" };
const VEHICLES: Array<[SocialFareRequest["vehicle"], string, number]> = [["saloon", "Saloon", 4], ["estate", "Estate", 4], ["business", "Business Class", 3], ["minibus", "7-seater", 7]];

function blank(topic: SocialTopic, plannedFor: string | null, tags: string[]): SocialContent {
  return { topic, title: "", caption: "", hashtags: tags, link: { mode: "page-button" }, graphic: { kicker: "", heading: "", rows: [], footnote: "", photo: "" }, platforms: ["facebook"], plannedFor, fare: null, review: null };
}

function UploadThumb({ api, id, label }: { api: SocialApi; id: string; label: string }) {
  const [src, setSrc] = useState("");
  useEffect(() => {
    let live = true;
    uploadSrc(api, id).then((s) => live && setSrc(s)).catch(() => undefined);
    return () => { live = false; };
  }, [api, id]);
  // eslint-disable-next-line @next/next/no-img-element
  return src ? <img src={src} alt={label} /> : <span className={styles.photoBlank}>Loading…</span>;
}

export default function Composer({ api, state, post, seed, onSaved, onClose, reload }: {
  api: SocialApi; state: SocialState; post: SocialPost | null; seed: ComposerSeed;
  onSaved: (saved: SavedPost, message: string) => void; onClose: () => void; reload: () => Promise<void>;
}) {
  const { settings } = state;
  const today = londonLocal(new Date()).slice(0, 10);
  const [c, setC] = useState<SocialContent>(() => post ? { topic: post.topic, title: post.title, caption: post.caption, hashtags: post.hashtags, link: post.link, graphic: post.graphic, platforms: post.platforms, plannedFor: post.plannedFor, fare: post.fare, review: post.review } : blank(seed.topic ?? "fare", seed.plannedFor ?? null, settings.defaultHashtags));
  const [tags, setTags] = useState(c.hashtags.join(" "));
  const [written, setWritten] = useState(Boolean(post));
  const [variant, setVariant] = useState(0);
  const [fareId, setFareId] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [season, setSeason] = useState<SeasonId>(seed.season ?? seasonFor(today));
  const [review, setReview] = useState<SocialReview>(c.review ?? { author: "", text: "", confirmedGenuine: false });
  const [feature, setFeature] = useState({ name: "", benefit: "", live: false });
  const [events, setEvents] = useState<BelfastEventPublic[] | null>(null);
  const [eventsFailed, setEventsFailed] = useState(false);
  const [eventId, setEventId] = useState("");
  const google = useGoogleReviewSummary();
  const result = useRef<HTMLDivElement>(null);
  const file = useRef<HTMLInputElement>(null);

  const old = c.fare?.request;
  const placeId = (address: string | undefined, fallback: string) => SOCIAL_PLACES.find((p) => p.address === address)?.id ?? fallback;
  const [f, setF] = useState(() => ({
    from: placeId(old?.from.address, "belfast"), to: placeId(old?.to.address, "DUB"), date: old?.date ?? addDays(today, 35), time: old?.time ?? "10:00", returnJourney: old?.returnJourney ?? false,
    returnDate: old?.returnDate ?? addDays(today, 42), returnTime: old?.returnTime ?? "14:00", vehicle: old?.vehicle ?? ("saloon" as SocialFareRequest["vehicle"]), passengers: old?.passengers ?? 4, suitcases: old?.suitcases ?? 2,
  }));

  useEffect(() => {
    if (c.topic !== "events" || events || eventsFailed) return;
    const stop = new AbortController();
    fetchPublicBelfastEvents(stop.signal).then((list) => (list ? setEvents(list.filter((e) => e.date > today && e.status === "published").sort((a, b) => (a.date < b.date ? -1 : 1))) : setEventsFailed(true))).catch(() => { if (!stop.signal.aborted) setEventsFailed(true); });
    return () => stop.abort();
  }, [c.topic, events, eventsFailed, today]);

  const set = (patch: Partial<SocialContent>) => setC((v) => ({ ...v, ...patch }));
  const setG = (patch: Partial<SocialContent["graphic"]>) => setC((v) => ({ ...v, graphic: { ...v.graphic, ...patch } }));
  const now = new Date();
  const month = (c.plannedFor ?? today).slice(0, 7);
  const usage = linkUsage(state.posts, month, settings, now, post?.id);
  const suggestion = suggestLinkMode(c.topic, usage);
  const issues = useMemo(() => (written ? reviewPost({ ...c, id: post?.id }, state.posts, settings, new Date(), state.listed) : []), [written, c, post?.id, state.posts, settings, state.listed]);
  const stops = issues.filter((i) => i.level === "stop").length;

  async function run(name: string, work: () => Promise<void>) {
    setBusy(name);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong. Nothing was saved.");
    } finally {
      setBusy("");
    }
  }

  function write(nextVariant: number, fare: SocialFare | null = c.fare) {
    const event = events?.find((e) => e.id === eventId);
    if (c.topic === "feature" && !feature.live) return setError("Confirm the feature is live on the website first.");
    const link = written ? c.link.mode : (seed.link && usage.left > 0 ? seed.link : suggestion.mode);
    const d = writeDraft({ topic: c.topic, variant: nextVariant, season, fare, review, feature, link, hashtags: settings.defaultHashtags, event: event ? { title: event.title, venue: event.venueName, date: event.date } : null });
    if (!d.ok) return setError(d.error);
    setError("");
    setVariant(nextVariant);
    // Keep the owner's chosen date and photo when trying another version.
    setC((v) => ({ ...d.content, plannedFor: v.plannedFor, graphic: { ...d.content.graphic, photo: written && v.graphic.photo ? v.graphic.photo : d.content.graphic.photo } }));
    setTags(d.content.hashtags.join(" "));
    setWritten(true);
    requestAnimationFrame(() => result.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  }

  const getFare = () => run("fare", async () => {
    const from = SOCIAL_PLACES.find((p) => p.id === f.from)!;
    const to = SOCIAL_PLACES.find((p) => p.id === f.to)!;
    const code = from.airport ?? to.airport ?? null;
    const r = await api.fare({
      from: { label: from.label, address: from.address }, to: { label: to.label, address: to.address }, airportCode: code, fromAirport: Boolean(from.airport),
      date: f.date, time: f.time, returnJourney: f.returnJourney, ...(f.returnJourney ? { returnDate: f.returnDate, returnTime: f.returnTime } : {}), passengers: f.passengers, suitcases: f.suitcases, vehicle: f.vehicle,
    });
    setFareId(r.fareId);
    set({ fare: r.fare });
    write(variant, r.fare);
  });

  const save = (submit: boolean) => run(submit ? "submit" : "save", async () => {
    const content = { ...c, hashtags: tags.split(/[\s,]+/).filter(Boolean) };
    let saved = post ? await api.edit(post, content, fareId) : await api.create(content, fareId ?? null, seed.origin ?? "owner");
    if (submit) {
      // The draft is safe even if sending it for approval is refused.
      try {
        saved = await api.step(saved.post, "submit");
      } catch (e) {
        onSaved(saved, `Saved as a draft. ${e instanceof Error ? e.message : ""}`);
        return;
      }
    }
    onSaved(saved, submit ? "Sent to Awaiting approval." : "Draft saved.");
  });

  const upload = (picked: File | undefined) => picked && run("photo", async () => {
    const { photo } = await api.addPhoto(picked.name.replace(/\.\w+$/, ""), await preparePhoto(picked));
    await reload();
    setG({ photo: `upload:${photo.id}` });
  });

  const place = (which: "from" | "to", label: string) => (
    <label className={styles.field}>
      <span className={styles.label}>{label}</span>
      <select className={styles.input} value={f[which]} onChange={(e) => setF({ ...f, [which]: e.target.value })}>
        <optgroup label="Airports">{SOCIAL_PLACES.filter((p) => p.airport).map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</optgroup>
        <optgroup label="Places">{SOCIAL_PLACES.filter((p) => !p.airport).map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</optgroup>
      </select>
    </label>
  );
  const most = VEHICLES.find(([v]) => v === f.vehicle)![2];

  return (
    <div className={styles.stack} data-social-composer>
      <div className={styles.spread}>
        <h2 className={styles.h3} style={{ fontSize: 22 }}>{post ? "Edit post" : "Create a post"}</h2>
        <button type="button" className={styles.linkBtn} onClick={onClose}>Close</button>
      </div>
      {post && post.status !== "draft" ? <p className={`${styles.notice} ${styles.warn}`}>Changing this post cancels its {post.status === "approved" ? "approval" : "place in the approval queue"}. It will go back to drafts.</p> : null}

      <section className={`${styles.card} ${styles.stack}`}>
        {post ? <h3 className={styles.h3}>{SOCIAL_TOPIC_LABEL[c.topic]}</h3> : (
          <>
            <h3 className={styles.h3}>What is it about?</h3>
            <div className={styles.choices} role="group" aria-label="Topic">
              {SOCIAL_TOPICS.map((t) => <button key={t} type="button" className={styles.choice} aria-pressed={c.topic === t} onClick={() => { if (t === c.topic) return; setC(blank(t, c.plannedFor, settings.defaultHashtags)); setWritten(false); setFareId(undefined); setVariant(0); setError(""); }}>{SOCIAL_TOPIC_LABEL[t]}</button>)}
            </div>
          </>
        )}

        {c.topic === "fare" ? (
          <div className={styles.stack} data-social-fare>
            <div className={`${styles.two} ${styles.places}`}>{place("from", "From")}{place("to", "To")}</div>
            <div className={styles.two}>
              <label className={styles.field}><span className={styles.label}>Journey date</span><input className={styles.input} type="date" min={today} value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></label>
              <label className={styles.field}><span className={styles.label}>Pickup time</span><input className={styles.input} type="time" value={f.time} onChange={(e) => setF({ ...f, time: e.target.value })} /></label>
            </div>
            <div className={styles.choices} role="group" aria-label="One way or return">
              {[false, true].map((r) => <button key={String(r)} type="button" className={styles.choice} aria-pressed={f.returnJourney === r} onClick={() => setF({ ...f, returnJourney: r })}>{r ? "Return" : "One way"}</button>)}
            </div>
            {f.returnJourney ? (
              <div className={styles.two}>
                <label className={styles.field}><span className={styles.label}>Return date</span><input className={styles.input} type="date" min={f.date} value={f.returnDate} onChange={(e) => setF({ ...f, returnDate: e.target.value })} /></label>
                <label className={styles.field}><span className={styles.label}>Return time</span><input className={styles.input} type="time" value={f.returnTime} onChange={(e) => setF({ ...f, returnTime: e.target.value })} /></label>
              </div>
            ) : null}
            <div className={styles.choices} role="group" aria-label="Vehicle">
              {VEHICLES.map(([v, label, max]) => <button key={v} type="button" className={styles.choice} aria-pressed={f.vehicle === v} onClick={() => setF({ ...f, vehicle: v, passengers: v === "minibus" ? 7 : Math.min(f.passengers, max) })}>{label}</button>)}
            </div>
            <div className={styles.two}>
              <label className={styles.field}><span className={styles.label}>Passengers, up to</span><select className={styles.input} value={f.passengers} onChange={(e) => setF({ ...f, passengers: Number(e.target.value) })}>{Array.from({ length: most }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}</select></label>
              <label className={styles.field}><span className={styles.label}>Suitcases</span><select className={styles.input} value={f.suitcases} onChange={(e) => setF({ ...f, suitcases: Number(e.target.value) })}>{Array.from({ length: 9 }, (_, i) => <option key={i} value={i}>{i}</option>)}</select></label>
            </div>
            <button type="button" className={`${styles.primary} ${styles.wide}`} disabled={Boolean(busy)} onClick={getFare} data-social="get-fare">{busy === "fare" ? "Checking the website fare…" : c.fare ? "Check this fare again" : "Get the website fare"}</button>
            <p className={styles.muted}>Uses the website’s own quotation, with every charge that applies. It doesn’t create a booking or a saved quote.</p>
            {c.fare ? (
              <div className={`${styles.notice} ${c.fare.state === "current" ? styles.good : styles.bad}`} data-social-fare-result>
                <strong style={{ fontSize: 20 }}>{formatSocialGbp(c.fare.amountGbp)} {c.fare.request.returnJourney ? "return" : "one way"}</strong>
                <br />{c.fare.request.from.label} to {c.fare.request.to.label}. {fareConditions(c.fare)}.
                {c.fare.state === "changed" ? <><br />The website now quotes {formatSocialGbp(c.fare.latestGbp ?? 0)}. Check the fare again to update the post.</> : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {c.topic === "review" ? (
          <div className={styles.stack}>
            {google?.rating && google.count ? <p className={styles.muted}>Google currently shows {google.rating} from {google.count} reviews.</p> : null}
            <label className={styles.field}><span className={styles.label}>Review, exactly as written on Google</span><textarea className={styles.input} rows={4} value={review.text} onChange={(e) => { const r = { ...review, text: e.target.value, confirmedGenuine: false }; setReview(r); if (written) set({ review: r }); }} /></label>
            <label className={styles.field}><span className={styles.label}>Customer’s first name</span><input className={styles.input} value={review.author} onChange={(e) => { const r = { ...review, author: e.target.value }; setReview(r); if (written) set({ review: r }); }} /></label>
            <label className={styles.checkRow}><input type="checkbox" checked={review.confirmedGenuine} onChange={(e) => { const r = { ...review, confirmedGenuine: e.target.checked }; setReview(r); if (written) set({ review: r }); }} /><span>This is a genuine public Google review, copied without changes.</span></label>
          </div>
        ) : null}

        {c.topic === "events" ? (
          <div className={styles.stack}>
            {events?.length ? (
              <label className={styles.field}><span className={styles.label}>Event on your website</span>
                <select className={styles.input} value={eventId} onChange={(e) => setEventId(e.target.value)} data-social="event"><option value="">Choose an event</option>{events.map((e) => <option key={e.id} value={e.id}>{e.title}, {longDate(e.date)}</option>)}</select>
              </label>
            ) : <p className={styles.muted}>{eventsFailed ? "The events list couldn’t be loaded. Try again in a moment." : events ? "There are no upcoming events on the website." : "Loading your website’s events…"}</p>}
            <p className={styles.muted}>Event posts always offer a personalised quote, never a price.</p>
          </div>
        ) : null}

        {c.topic === "seasonal" ? (
          <div className={styles.choices} role="group" aria-label="Season">{(Object.keys(SEASON_LABEL) as SeasonId[]).map((s) => <button key={s} type="button" className={styles.choice} aria-pressed={season === s} onClick={() => setSeason(s)}>{SEASON_LABEL[s]}</button>)}</div>
        ) : null}

        {c.topic === "feature" ? (
          <div className={styles.stack}>
            <label className={styles.field}><span className={styles.label}>Feature</span><input className={styles.input} maxLength={60} value={feature.name} onChange={(e) => setFeature({ ...feature, name: e.target.value })} /></label>
            <label className={styles.field}><span className={styles.label}>How it helps customers</span><textarea className={styles.input} rows={2} maxLength={300} value={feature.benefit} onChange={(e) => setFeature({ ...feature, benefit: e.target.value })} /></label>
            <label className={styles.checkRow}><input type="checkbox" checked={feature.live} onChange={(e) => setFeature({ ...feature, live: e.target.checked })} /><span>Customers can use this on the website today.</span></label>
          </div>
        ) : null}

        {c.topic !== "fare" || c.fare ? (
          <div className={styles.row}>
            <button type="button" className={written ? styles.secondary : styles.primary} disabled={Boolean(busy)} onClick={() => write(written ? variant + 1 : variant)} data-social="write">{written ? "Try another version" : "Write a draft"}</button>
            {!written ? <button type="button" className={styles.secondary} onClick={() => { setWritten(true); setG({ photo: "titanic" }); }}>Start from blank</button> : null}
          </div>
        ) : null}
        {error ? <p className={`${styles.notice} ${styles.bad}`} role="alert">{error}</p> : null}
      </section>

      {written ? (
        <div className={styles.split} ref={result} style={{ scrollMarginTop: 84 }}>
          <div className={styles.stack}>
            <section className={`${styles.card} ${styles.stack}`}>
              <label className={styles.field}><span className={styles.spread}><span className={styles.label}>Caption</span><span className={styles.muted}>{c.caption.length} characters</span></span>
                <textarea className={styles.input} rows={10} maxLength={2200} value={c.caption} spellCheck lang="en-GB" onChange={(e) => set({ caption: e.target.value })} data-social="caption" />
              </label>
              <label className={styles.field}><span className={styles.label}>Hashtags</span><input className={styles.input} value={tags} autoCapitalize="none" onChange={(e) => { setTags(e.target.value); set({ hashtags: e.target.value.split(/[\s,]+/).filter(Boolean).map((t) => `#${t.replace(/^#+/, "")}`) }); }} /></label>
            </section>

            <section className={`${styles.card} ${styles.stack}`}>
              <div className={styles.spread}><h3 className={styles.h3}>Picture</h3><button type="button" className={styles.secondary} disabled={Boolean(busy)} onClick={() => file.current?.click()}>{busy === "photo" ? "Adding…" : "Add your own photo"}</button></div>
              <input ref={file} type="file" accept="image/*" hidden onChange={(e) => { void upload(e.target.files?.[0]); e.target.value = ""; }} />
              <div className={styles.photos} role="group" aria-label="Photo">
                {state.photos.map((p) => <button key={p.id} type="button" className={styles.photo} aria-pressed={c.graphic.photo === `upload:${p.id}`} onClick={() => setG({ photo: `upload:${p.id}` })}><UploadThumb api={api} id={p.id} label={p.label} />{p.label}<span className={styles.photoKind}>Your photo</span></button>)}
                {SOCIAL_PHOTOS.map((p) => (
                  <button key={p.id} type="button" className={styles.photo} aria-pressed={c.graphic.photo === p.id} onClick={() => setG({ photo: p.id })}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={photoThumb(p)} alt="" loading="lazy" />{p.label}<span className={styles.photoKind}>{p.kind === "photograph" ? "Real photo" : "Not a confirmed photo"}</span>
                  </button>
                ))}
                <button type="button" className={styles.photo} aria-pressed={!c.graphic.photo} onClick={() => setG({ photo: "" })}><span className={styles.photoBlank}>Navy</span>No photo</button>
              </div>
              <p className={styles.muted}>Your own photos of the team’s vehicles work best. Location details are removed when you add one.</p>
              <details className={styles.details}>
                <summary>Words on the picture</summary>
                <div className={styles.stack}>
                  <label className={styles.field}><span className={styles.label}>Small line</span><input className={styles.input} maxLength={40} value={c.graphic.kicker} onChange={(e) => setG({ kicker: e.target.value })} /></label>
                  <label className={styles.field}><span className={styles.label}>Heading</span><input className={styles.input} maxLength={60} value={c.graphic.heading} onChange={(e) => setG({ heading: e.target.value })} /></label>
                  <label className={styles.field}><span className={styles.label}>Points, one per line (up to four)</span><textarea className={styles.input} rows={4} value={c.graphic.rows.join("\n")} onChange={(e) => setG({ rows: e.target.value.split("\n").slice(0, 4).map((r) => r.slice(0, 70)) })} /></label>
                  <label className={styles.field}><span className={styles.label}>Small print</span><input className={styles.input} maxLength={90} value={c.graphic.footnote} onChange={(e) => setG({ footnote: e.target.value })} /></label>
                </div>
              </details>
            </section>

            <section className={`${styles.card} ${styles.stack}`}>
              <h3 className={styles.h3}>Web link</h3>
              <div className={styles.choices} role="group" aria-label="Web link">
                <button type="button" className={styles.choice} aria-pressed={c.link.mode === "page-button"} onClick={() => set({ link: { mode: "page-button" }, caption: /Learn more/.test(c.caption) ? c.caption : `${c.caption.trim()}\n\n${PAGE_BUTTON_LINE}`.trim() })}>Button on our Page</button>
                <button type="button" className={styles.choice} aria-pressed={c.link.mode === "external"} disabled={usage.left < 1 && c.link.mode !== "external"} onClick={() => set({ link: { mode: "external", url: SOCIAL_SITE + TOPIC_PAGE[c.topic] }, caption: c.caption.split("\n").filter((l) => !/Learn more/.test(l)).join("\n").trim() })}>Web link</button>
              </div>
              <p className={styles.muted}>{usage.left} of {usage.limit} web links left for {new Intl.DateTimeFormat("en-GB", { month: "long", timeZone: "UTC" }).format(new Date(`${month}-15T00:00:00Z`))}. {suggestion.reason}</p>
            </section>

            <section className={`${styles.card} ${styles.stack}`}>
              <h3 className={styles.h3}>Plan a date</h3>
              <div className={styles.two}>
                <label className={styles.field}><span className={styles.label}>Date</span><input className={styles.input} type="date" min={today} value={c.plannedFor?.slice(0, 10) ?? ""} onChange={(e) => set({ plannedFor: e.target.value ? `${e.target.value}T${c.plannedFor?.slice(11, 16) ?? settings.defaultTime}` : null })} data-social="plan-date" /></label>
                <label className={styles.field}><span className={styles.label}>Time</span><input className={styles.input} type="time" disabled={!c.plannedFor} value={c.plannedFor?.slice(11, 16) ?? settings.defaultTime} onChange={(e) => c.plannedFor && e.target.value && set({ plannedFor: `${c.plannedFor.slice(0, 10)}T${e.target.value}` })} /></label>
              </div>
              <p className={styles.muted}>This is your plan only. It doesn’t schedule anything on Facebook.</p>
            </section>
          </div>

          <div className={`${styles.stack} ${styles.splitSide}`}>
            <FacebookPreview content={c} api={api} when={c.plannedFor ? niceMoment(c.plannedFor) : "Not dated"} />
            <section className={styles.stack} aria-label="Checks" aria-live="polite"><Issues issues={issues} /></section>
            <div className={styles.finish}>
              <button type="button" className={styles.secondary} disabled={Boolean(busy)} onClick={() => void save(false)} data-social="save">{busy === "save" ? "Saving…" : "Save draft"}</button>
              <button type="button" className={styles.primary} disabled={Boolean(busy) || stops > 0} onClick={() => void save(true)} data-social="submit">{busy === "submit" ? "Sending…" : "Send for approval"}</button>
            </div>
            {error ? <p className={`${styles.notice} ${styles.bad}`} role="alert">{error}</p> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
