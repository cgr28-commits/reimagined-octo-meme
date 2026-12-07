"use client";

/**
 * Owner Dashboard → More → Tour pages (artist / tour SEO landing pages).
 *
 * Completely separate from "Belfast events" listing approval: choosing events here, creating,
 * publishing or unpublishing a page never changes an event's listing status, and approving an
 * event listing never creates or publishes a page. Nothing is public until you press Publish.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  EVENT_TOUR_STATUS_LABELS,
  GARTH_BROOKS_TEMPLATE,
  publishBlockers,
  slugify,
  tourPath,
  type EventTourRecord,
  type TourFaq,
  type TourPerformance,
  type TourVenue,
} from "../../shared/event-tours";
import type { BelfastEventRecord } from "../../shared/belfast-events";
import { fetchOwnerBelfastEvents } from "@/lib/belfast-events-api";
import {
  EventToursApiError,
  fetchOwnerEventTours,
  postOwnerEventTourAction,
  postOwnerEventTourHero,
  prepareHeroImage,
  requestSiteRebuild,
} from "@/lib/event-tours-api";
import { formatUkDate } from "../../shared/uk-time";

type Props = { ownerKey: string };

const fieldClass =
  "box-border mt-1 block min-h-11 w-full min-w-0 max-w-full rounded-xl border border-white/15 bg-navy/60 px-3 py-2.5 text-base text-white outline-none focus:border-emerald [color-scheme:dark]";
const labelClass = "block text-sm font-semibold text-white/80";
const primary = "min-h-11 w-full min-w-0 rounded-xl bg-emerald px-4 py-2.5 text-sm font-semibold text-navy disabled:opacity-60 sm:w-auto";
const secondary = "min-h-11 w-full min-w-0 rounded-xl border border-white/20 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-60 sm:w-auto";
const danger = "min-h-11 w-full min-w-0 rounded-xl border border-red-300/40 bg-red-500/10 px-4 py-2.5 text-sm font-semibold text-red-100 disabled:opacity-60 sm:w-auto";
const card = "w-full min-w-0 rounded-2xl border border-white/10 bg-white/[0.03] p-4";

type Draft = {
  artist: string;
  tourName: string;
  slug: string;
  seo: { title: string; description: string; h1: string; intro: string };
  venues: TourVenue[];
  performances: TourPerformance[];
  faqs: TourFaq[];
  ownWordsConfirmed: boolean;
  ownerNotes: string;
};

function toDraft(r: EventTourRecord): Draft {
  return {
    artist: r.artist,
    tourName: r.tourName,
    slug: r.id,
    seo: { ...r.seo },
    venues: r.venues.map((v) => ({ ...v })),
    performances: r.performances.map((p) => ({ ...p })),
    faqs: r.faqs.map((f) => ({ ...f })),
    ownWordsConfirmed: r.ownWordsConfirmed,
    ownerNotes: r.ownerNotes,
  };
}

function fieldsOf(d: Draft) {
  const { slug: _slug, ...rest } = d;
  void _slug;
  return rest;
}

const Count = ({ n, min, max }: { n: number; min: number; max: number }) => (
  <span className={`text-xs ${n >= min && n <= max ? "text-emerald" : "text-amber-200"}`}>
    {n} characters (aim for {min}–{max})
  </span>
);

export default function OwnerEventToursPanel({ ownerKey }: Props) {
  const [tours, setTours] = useState<EventTourRecord[]>([]);
  const [events, setEvents] = useState<BelfastEventRecord[]>([]);
  const [meta, setMeta] = useState({ publicEnabled: false, rebuildConfigured: false });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [newArtist, setNewArtist] = useState("");
  const [newTour, setNewTour] = useState("");
  const [heroFile, setHeroFile] = useState<File | null>(null);
  const [heroAlt, setHeroAlt] = useState("");
  const [heroLicence, setHeroLicence] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const current = useMemo(() => tours.find((t) => t.id === selectedId) ?? null, [tours, selectedId]);
  const dirty = useMemo(() => Boolean(current && draft && JSON.stringify(fieldsOf(draft)) !== JSON.stringify(fieldsOf(toDraft(current)))), [current, draft]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [t, e] = await Promise.all([fetchOwnerEventTours(ownerKey), fetchOwnerBelfastEvents(ownerKey).catch(() => ({ events: [] as BelfastEventRecord[] }))]);
      setTours(t.tours);
      setMeta({ publicEnabled: t.publicEnabled, rebuildConfigured: t.rebuildConfigured });
      setEvents(e.events);
    } catch (error) {
      setNotice({ kind: "error", text: error instanceof Error ? error.message : "Could not load tour pages." });
    } finally {
      setLoading(false);
    }
  }, [ownerKey]);

  useEffect(() => {
    void load();
  }, [load]);

  function adopt(record: EventTourRecord) {
    setTours((list) => [...list.filter((t) => t.id !== record.id), record].sort((a, b) => a.tourName.localeCompare(b.tourName)));
    setSelectedId(record.id);
    setDraft(toDraft(record));
    setErrors({});
  }

  async function run<T>(fn: () => Promise<T>, okText: string | ((out: T) => string)): Promise<T | null> {
    setBusy(true);
    setNotice(null);
    try {
      const out = await fn();
      setNotice({ kind: "ok", text: typeof okText === "function" ? okText(out) : okText });
      return out;
    } catch (error) {
      if (error instanceof EventToursApiError) {
        setErrors(error.errors ?? {});
        if (error.record) adopt(error.record);
      }
      setNotice({ kind: "error", text: error instanceof Error ? error.message : "Something went wrong." });
      return null;
    } finally {
      setBusy(false);
    }
  }

  const createFromTemplate = () =>
    run(async () => adopt((await postOwnerEventTourAction(ownerKey, { action: "create", fields: GARTH_BROOKS_TEMPLATE })).record), "Draft created from the Garth Brooks template. Nothing is public.");

  const createFromEvents = () => {
    const chosen = events.filter((e) => picked.has(e.id));
    if (chosen.length === 0 || !newArtist.trim() || !newTour.trim()) {
      setNotice({ kind: "error", text: "Choose at least one event and enter the artist and page name." });
      return;
    }
    const venues = new Map<string, TourVenue>();
    for (const e of chosen) {
      const key = slugify(`${e.venueArea}-${e.venueName}`) || "venue";
      if (!venues.has(key)) venues.set(key, { key, city: e.venueArea || "Belfast", country: "Northern Ireland", venueName: e.venueName, venueArea: e.venueArea, about: "", getThere: "" });
    }
    const fields = {
      slug: slugify(newTour),
      artist: newArtist.trim(),
      tourName: newTour.trim(),
      seo: { title: "", description: "", h1: newTour.trim(), intro: "" },
      venues: [...venues.values()],
      performances: chosen.map((e) => ({ venueKey: slugify(`${e.venueArea}-${e.venueName}`) || "venue", date: e.date, startTime: e.startTime ?? "", listedEventId: e.id })),
      faqs: [],
      ownWordsConfirmed: false,
      ownerNotes: "",
    };
    void run(async () => {
      adopt((await postOwnerEventTourAction(ownerKey, { action: "create", fields })).record);
      setPicked(new Set());
    }, "Draft page created from the chosen events. Write the content, then publish when ready.");
  };

  const save = () =>
    current && draft
      ? run(async () => adopt((await postOwnerEventTourAction(ownerKey, { action: "save", id: current.id, expectedVersion: current.version, fields: fieldsOf(draft) })).record), "Saved.")
      : null;

  const act = (action: "publish" | "unpublish") =>
    current
      ? run(async () => {
          const { record } = await postOwnerEventTourAction(ownerKey, { action, id: current.id, expectedVersion: current.version });
          adopt(record);
          if (action === "unpublish") return "Unpublished. The page disappears from the site on the next deploy. Listing approval is unchanged.";
          const rebuild = await requestSiteRebuild(ownerKey).catch(() => null);
          return rebuild?.ok
            ? "Published. A site rebuild has been started; the page appears when it finishes (a few minutes)."
            : "Published. The public page appears on the next site deploy (automatic rebuild is not set up).";
        }, (message) => message)
      : null;

  function preview() {
    if (!current) return;
    const win = window.open(`/events/tour-preview/?id=${encodeURIComponent(current.id)}`, "_blank");
    if (!win) return setNotice({ kind: "error", text: "Allow pop-ups to open the preview." });
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.data?.type !== "tour-preview-ready") return;
      win.postMessage({ type: "tour-preview-key", ownerKey }, window.location.origin);
      window.removeEventListener("message", onMessage);
    };
    window.addEventListener("message", onMessage);
    window.setTimeout(() => window.removeEventListener("message", onMessage), 60_000);
  }

  async function uploadHero() {
    if (!current || !heroFile) return;
    await run(async () => {
      const img = await prepareHeroImage(heroFile);
      const { record } = await postOwnerEventTourHero(ownerKey, { id: current.id, expectedVersion: current.version, contentType: img.contentType, data: img.data, alt: heroAlt, licenceConfirmed: heroLicence });
      adopt(record);
      setHeroFile(null);
      setHeroAlt("");
      setHeroLicence(false);
      if (fileRef.current) fileRef.current.value = "";
    }, "Hero image saved.");
  }

  const upd = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const updSeo = (patch: Partial<Draft["seo"]>) => setDraft((d) => (d ? { ...d, seo: { ...d.seo, ...patch } } : d));
  const err = (k: string) => (errors[k] ? <p className="mt-1 text-xs text-red-200" role="alert">{errors[k]}</p> : null);
  const blockers = current ? publishBlockers(current) : {};
  const pageForEvent = (id: string) => tours.find((t) => t.performances.some((p) => p.listedEventId === id));

  if (loading) return <p className="p-4 text-sm text-white/70">Loading tour pages…</p>;

  return (
    <div className="space-y-6 p-1 text-white" data-event-tours-panel>
      <div className={card}>
        <h2 className="text-lg font-bold">Tour &amp; artist landing pages</h2>
        <p className="mt-1 text-sm text-white/70">
          These pages are managed separately from event listings. Approving an event for the listing never creates or publishes a page, and publishing a page never changes a listing.
          {meta.publicEnabled ? "" : " Public pages are switched off on this site for now, so published pages stay hidden until the pages feature is enabled."}
        </p>
        {notice ? (
          <p role="status" className={`mt-3 rounded-xl border px-3 py-2 text-sm ${notice.kind === "ok" ? "border-emerald/40 bg-emerald/10 text-emerald" : "border-red-300/40 bg-red-500/10 text-red-100"}`}>{notice.text}</p>
        ) : null}
      </div>

      <div className={card}>
        <h3 className="font-bold">Your pages</h3>
        {tours.length === 0 ? <p className="mt-2 text-sm text-white/70">No pages yet.</p> : null}
        <ul className="mt-3 space-y-2">
          {tours.map((t) => (
            <li key={t.id}>
              <button type="button" onClick={() => { adopt(t); }} aria-pressed={selectedId === t.id} className={`w-full rounded-xl border px-3 py-3 text-left ${selectedId === t.id ? "border-emerald bg-emerald/10" : "border-white/15"}`}>
                <span className="block font-semibold">{t.tourName}</span>
                <span className="block text-xs text-white/60">{EVENT_TOUR_STATUS_LABELS[t.status]} · {t.performances.length} dates · {t.venues.length} venues · {tourPath(t.id)}</span>
              </button>
            </li>
          ))}
        </ul>
        {!tours.some((t) => t.id === "garth-brooks-ireland-2027") ? (
          <button type="button" disabled={busy} onClick={createFromTemplate} className={`${secondary} mt-4`} data-create-garth>Create Garth Brooks Irish Tour 2027 draft</button>
        ) : null}
      </div>

      <div className={card} data-select-events>
        <h3 className="font-bold">Select events for a new page</h3>
        <p className="mt-1 text-sm text-white/70">Tick several performances to group them on one artist or tour page. This only creates a draft page; the listing status of each event is not touched.</p>
        {events.length === 0 ? <p className="mt-2 text-sm text-white/60">No Belfast event listings to choose from.</p> : (
          <ul className="mt-3 max-h-64 space-y-1 overflow-y-auto">
            {events.map((e) => {
              const page = pageForEvent(e.id);
              return (
                <li key={e.id}>
                  <label className="flex min-h-11 items-start gap-3 rounded-lg px-2 py-2 text-sm">
                    <input type="checkbox" className="mt-1 h-5 w-5" checked={picked.has(e.id)} onChange={(ev) => setPicked((s) => { const n = new Set(s); if (ev.target.checked) n.add(e.id); else n.delete(e.id); return n; })} />
                    <span>
                      <span className="block font-semibold">{e.title}</span>
                      <span className="block text-xs text-white/60">{e.venueName} · {formatUkDate(e.date)} · Listing: {e.status}{page ? ` · On page: ${page.tourName}` : " · No SEO page"}</span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className={labelClass}>Artist<input className={fieldClass} value={newArtist} onChange={(e) => setNewArtist(e.target.value)} /></label>
          <label className={labelClass}>Page name<input className={fieldClass} value={newTour} onChange={(e) => setNewTour(e.target.value)} placeholder="e.g. Artist Belfast 2027" /></label>
        </div>
        <button type="button" disabled={busy || picked.size === 0} onClick={createFromEvents} className={`${primary} mt-3`}>Create draft page from {picked.size || "selected"} event{picked.size === 1 ? "" : "s"}</button>
      </div>

      {current && draft ? (
        <div className="space-y-5" data-tour-editor>
          <div className={card}>
            <h3 className="font-bold">{current.tourName}</h3>
            <p className="mt-1 text-sm text-white/70">{EVENT_TOUR_STATUS_LABELS[current.status]} · address {tourPath(current.id)}{current.slugLocked ? " (fixed once published, to protect SEO)" : ""}</p>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
              <button type="button" disabled={busy || !dirty} onClick={save} className={primary} data-tour-save>Save changes</button>
              <button type="button" disabled={busy} onClick={preview} className={secondary} data-tour-preview>Preview page</button>
              {current.status === "published" ? (
                <button type="button" disabled={busy || dirty} onClick={() => act("unpublish")} className={danger} data-tour-unpublish>Unpublish</button>
              ) : (
                <button type="button" disabled={busy || dirty || Object.keys(blockers).length > 0} onClick={() => act("publish")} className={primary} data-tour-publish>Publish page</button>
              )}
            </div>
            {dirty ? <p className="mt-2 text-xs text-amber-200">You have unsaved changes. Save before previewing or publishing.</p> : null}
            {current.status !== "published" && Object.keys(blockers).length > 0 ? (
              <div className="mt-3 rounded-xl border border-amber-300/30 bg-amber-400/10 p-3 text-sm text-amber-100" data-publish-blockers>
                <p className="font-semibold">Before you can publish:</p>
                <ul className="mt-1 list-disc space-y-1 pl-5">{Object.values(blockers).map((b) => <li key={b}>{b}</li>)}</ul>
              </div>
            ) : null}
          </div>

          <div className={card}>
            <h3 className="font-bold">Page details</h3>
            <label className={`${labelClass} mt-3`}>Artist<input className={fieldClass} value={draft.artist} onChange={(e) => upd({ artist: e.target.value })} />{err("artist")}</label>
            <label className={`${labelClass} mt-3`}>Tour or page name<input className={fieldClass} value={draft.tourName} onChange={(e) => upd({ tourName: e.target.value })} />{err("tourName")}</label>
          </div>

          <div className={card} data-seo-editor>
            <h3 className="font-bold">SEO and content</h3>
            <label className={`${labelClass} mt-3`}>SEO title<input className={fieldClass} value={draft.seo.title} onChange={(e) => updSeo({ title: e.target.value })} /><Count n={draft.seo.title.length} min={20} max={70} /></label>
            <label className={`${labelClass} mt-3`}>Meta description<textarea className={fieldClass} rows={3} value={draft.seo.description} onChange={(e) => updSeo({ description: e.target.value })} /><Count n={draft.seo.description.length} min={70} max={170} /></label>
            <label className={`${labelClass} mt-3`}>Page heading (H1)<input className={fieldClass} value={draft.seo.h1} onChange={(e) => updSeo({ h1: e.target.value })} /></label>
            <label className={`${labelClass} mt-3`}>Introduction<textarea className={fieldClass} rows={4} value={draft.seo.intro} onChange={(e) => updSeo({ intro: e.target.value })} /></label>
            {err("seo.title")}{err("seo.description")}{err("seo.h1")}{err("seo.intro")}
          </div>

          <div className={card} data-venues-editor>
            <h3 className="font-bold">Venues</h3>
            {draft.venues.map((v, i) => (
              <div key={v.key} className="mt-3 rounded-xl border border-white/10 p-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className={labelClass}>City<input className={fieldClass} value={v.city} onChange={(e) => upd({ venues: draft.venues.map((x, j) => (j === i ? { ...x, city: e.target.value } : x)) })} /></label>
                  <label className={labelClass}>Venue<input className={fieldClass} value={v.venueName} onChange={(e) => upd({ venues: draft.venues.map((x, j) => (j === i ? { ...x, venueName: e.target.value } : x)) })} /></label>
                  <label className={labelClass}>Area<input className={fieldClass} value={v.venueArea} onChange={(e) => upd({ venues: draft.venues.map((x, j) => (j === i ? { ...x, venueArea: e.target.value } : x)) })} /></label>
                  <label className={labelClass}>Country<input className={fieldClass} value={v.country} onChange={(e) => upd({ venues: draft.venues.map((x, j) => (j === i ? { ...x, country: e.target.value } : x)) })} /></label>
                </div>
                <label className={`${labelClass} mt-3`}>About this venue<textarea className={fieldClass} rows={3} value={v.about} onChange={(e) => upd({ venues: draft.venues.map((x, j) => (j === i ? { ...x, about: e.target.value } : x)) })} /></label>
                <label className={`${labelClass} mt-3`}>Getting there<textarea className={fieldClass} rows={3} value={v.getThere} onChange={(e) => upd({ venues: draft.venues.map((x, j) => (j === i ? { ...x, getThere: e.target.value } : x)) })} /></label>
                <button type="button" className={`${danger} mt-3`} disabled={draft.performances.some((p) => p.venueKey === v.key)} onClick={() => upd({ venues: draft.venues.filter((_, j) => j !== i) })}>
                  Remove venue{draft.performances.some((p) => p.venueKey === v.key) ? " (remove its dates first)" : ""}
                </button>
              </div>
            ))}
            {err("venues")}
            <button type="button" className={`${secondary} mt-3`} onClick={() => upd({ venues: [...draft.venues, { key: `venue-${draft.venues.length + 1}-${Date.now() % 10000}`, city: "", country: "", venueName: "", venueArea: "", about: "", getThere: "" }] })}>Add venue</button>
          </div>

          <div className={card} data-performances-editor>
            <h3 className="font-bold">Performance dates</h3>
            <p className="mt-1 text-sm text-white/70">Every date here appears in the page text so search engines can read it.</p>
            {draft.performances.map((p, i) => (
              <div key={`${p.venueKey}-${p.date}-${i}`} className="mt-3 grid gap-3 rounded-xl border border-white/10 p-3 sm:grid-cols-[1fr_auto_auto_auto] sm:items-end">
                <label className={labelClass}>Venue
                  <select className={fieldClass} value={p.venueKey} onChange={(e) => upd({ performances: draft.performances.map((x, j) => (j === i ? { ...x, venueKey: e.target.value } : x)) })}>
                    {draft.venues.map((v) => <option key={v.key} value={v.key}>{v.city} – {v.venueName}</option>)}
                  </select>
                </label>
                <label className={labelClass}>Date<input type="date" className={fieldClass} value={p.date} onChange={(e) => upd({ performances: draft.performances.map((x, j) => (j === i ? { ...x, date: e.target.value } : x)) })} /></label>
                <label className={labelClass}>Start time<input type="time" className={fieldClass} value={p.startTime ?? ""} onChange={(e) => upd({ performances: draft.performances.map((x, j) => (j === i ? { ...x, startTime: e.target.value || undefined } : x)) })} /></label>
                <button type="button" className={danger} onClick={() => upd({ performances: draft.performances.filter((_, j) => j !== i) })}>Remove</button>
                {err(`performances.${i}.date`)}
              </div>
            ))}
            {err("performances")}
            <button type="button" className={`${secondary} mt-3`} disabled={draft.venues.length === 0} onClick={() => upd({ performances: [...draft.performances, { id: "", venueKey: draft.venues[0].key, date: "" }] })}>Add date</button>
          </div>

          <div className={card} data-faq-editor>
            <h3 className="font-bold">Questions and answers</h3>
            {draft.faqs.map((f, i) => (
              <div key={i} className="mt-3 rounded-xl border border-white/10 p-3">
                <label className={labelClass}>Question<input className={fieldClass} value={f.question} onChange={(e) => upd({ faqs: draft.faqs.map((x, j) => (j === i ? { ...x, question: e.target.value } : x)) })} /></label>
                <label className={`${labelClass} mt-3`}>Answer<textarea className={fieldClass} rows={3} value={f.answer} onChange={(e) => upd({ faqs: draft.faqs.map((x, j) => (j === i ? { ...x, answer: e.target.value } : x)) })} /></label>
                <button type="button" className={`${danger} mt-3`} onClick={() => upd({ faqs: draft.faqs.filter((_, j) => j !== i) })}>Remove</button>
              </div>
            ))}
            {err("faqs")}
            <button type="button" className={`${secondary} mt-3`} onClick={() => upd({ faqs: [...draft.faqs, { question: "", answer: "" }] })}>Add question</button>
          </div>

          <div className={card} data-hero-editor>
            <h3 className="font-bold">Hero image</h3>
            <p className="mt-1 text-sm text-white/70">
              {current.hero ? `Your uploaded image is in use (${Math.round(current.hero.bytes / 1024)} KB). Upload another to replace it.` : "The built-in country-concert illustration is in use. Upload an image to replace it."}
              {" "}Use an image you own or are licensed to use commercially. Do not use a real artist’s likeness or anything that implies an official partnership.
            </p>
            <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" className="mt-3 block w-full text-sm" onChange={(e) => setHeroFile(e.target.files?.[0] ?? null)} />
            <label className={`${labelClass} mt-3`}>Describe the image (for screen readers)<input className={fieldClass} value={heroAlt} onChange={(e) => setHeroAlt(e.target.value)} /></label>
            <label className="mt-3 flex items-start gap-3 text-sm"><input type="checkbox" className="mt-1 h-5 w-5" checked={heroLicence} onChange={(e) => setHeroLicence(e.target.checked)} />I own this image or have a licence to use it commercially, and it does not show a real person’s likeness without permission.</label>
            {err("alt")}{err("licenceConfirmed")}
            <div className="mt-3 flex flex-col gap-2 sm:flex-row">
              <button type="button" disabled={busy || !heroFile || dirty} onClick={uploadHero} className={primary} data-hero-upload>{current.hero ? "Replace hero image" : "Upload hero image"}</button>
              {current.hero ? <button type="button" disabled={busy || dirty} className={danger} onClick={() => run(async () => adopt((await postOwnerEventTourHero(ownerKey, { id: current.id, expectedVersion: current.version, remove: true })).record), "Hero image removed.")}>Remove hero image</button> : null}
            </div>
            {dirty ? <p className="mt-2 text-xs text-amber-200">Save your changes first.</p> : null}
          </div>

          <div className={card}>
            <h3 className="font-bold">Approval</h3>
            <label className="mt-2 flex items-start gap-3 text-sm"><input type="checkbox" className="mt-1 h-5 w-5" checked={draft.ownWordsConfirmed} onChange={(e) => upd({ ownWordsConfirmed: e.target.checked })} />All the text on this page is in my own words (not copied from another website, the artist, a promoter or a ticket seller).</label>
            {err("ownWordsConfirmed")}
            <label className={`${labelClass} mt-3`}>Private notes (never shown publicly)<textarea className={fieldClass} rows={2} value={draft.ownerNotes} onChange={(e) => upd({ ownerNotes: e.target.value })} /></label>
          </div>
        </div>
      ) : null}
    </div>
  );
}
