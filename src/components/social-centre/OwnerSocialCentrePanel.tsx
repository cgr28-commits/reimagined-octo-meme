"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addDays, calendarMoment, displayState, linkUsage, londonLocal, longDate, monthGrid, reviewPost, SOCIAL_DISPLAY, SOCIAL_TOPIC_LABEL, trackedLink, weekDays,
  type SocialDisplayState, type SocialPost, type SocialSettings,
} from "../../../shared/social-centre";
import { suggestIdeas } from "../../../shared/social-drafts";
import { CONNECTION_LABEL, FACEBOOK_ALLOWED_PERMISSIONS, FACEBOOK_LOGIN_BASE_PERMISSION, HEALTH_ENDING_DAYS, daysLeft, ukMoment as niceWhen, type ChannelStatus, type ConnectionWatchSummary } from "../../../shared/social-channels";
import { SocialApiError, socialApi, socialConnectionApi, type FacebookPosts, type OnFacebook, type SavedPost, type SocialApi, type SocialState } from "@/lib/social-centre-api";
import Composer, { type ComposerSeed } from "./Composer";
import { ConfirmButton, FacebookPreview, fullCaption, Issues, niceMoment, PostCard, StateBadge } from "./parts";
import styles from "./SocialCentre.module.css";

type Section = "overview" | "create" | "drafts" | "awaiting" | "calendar" | "scheduled" | "history" | "settings";
const SECTIONS: Array<[Section, string]> = [
  ["overview", "Overview"], ["create", "Create Post"], ["drafts", "Drafts"], ["awaiting", "Awaiting Approval"],
  ["calendar", "Content Calendar"], ["scheduled", "Scheduled Posts"], ["history", "Published History"], ["settings", "Settings"],
];
type Screen = { section: Section; view?: string; edit?: string; seed?: ComposerSeed; add?: boolean };

const byDate = (a: SocialPost, b: SocialPost) => ((calendarMoment(a) ?? "9999") < (calendarMoment(b) ?? "9999") ? -1 : 1);

export default function OwnerSocialCentrePanel({ ownerKey }: { ownerKey: string }) {
  const api = useMemo(() => socialApi(ownerKey), [ownerKey]);
  const [state, setState] = useState<SocialState | null>(null);
  const [failure, setFailure] = useState<{ off: boolean; message: string } | null>(null);
  const [screen, setScreen] = useState<Screen>({ section: "overview" });
  const [flash, setFlash] = useState<{ tone: "good" | "bad"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const nav = useRef<HTMLElement>(null);

  const reload = useCallback(async () => {
    try {
      setState(await api.load());
      setFailure(null);
    } catch (e) {
      setFailure({ off: e instanceof SocialApiError && e.status === 404, message: e instanceof Error ? e.message : "Couldn’t load." });
    }
  }, [api]);
  useEffect(() => void reload(), [reload]);

  const go = useCallback((next: Screen) => {
    setScreen(next);
    setFlash(null);
    root.current?.scrollIntoView({ block: "start" });
  }, []);
  useEffect(() => {
    // Keep the chosen section visible in the sideways-scrolling menu on a phone.
    const el = nav.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (el && nav.current) nav.current.scrollLeft = el.offsetLeft - nav.current.offsetLeft - 60;
  }, [screen.section, state]);

  const act = async (work: () => Promise<unknown>, done: string, next?: Screen) => {
    setBusy(true);
    setFlash(null);
    try {
      await work();
      await reload();
      if (next) go(next);
      setFlash({ tone: "good", text: done });
    } catch (e) {
      await reload();
      setFlash({ tone: "bad", text: e instanceof Error ? e.message : "Something went wrong. Nothing changed." });
    } finally {
      setBusy(false);
    }
  };

  if (failure && !state)
    return (
      <div className={styles.root} style={{ display: "block" }} data-social-centre="unavailable">
        <div className={`${styles.card} ${styles.stack}`}>
          <h2 className={styles.h3}>{failure.off ? "The Social Media Centre isn’t switched on yet" : "The Social Media Centre couldn’t load"}</h2>
          <p className={styles.text}>{failure.off ? "It stays off until you approve it." : failure.message}</p>
          {failure.off ? null : <button type="button" className={styles.primary} onClick={() => void reload()}>Try again</button>}
        </div>
      </div>
    );
  if (!state) return <div className={styles.root} style={{ display: "block" }}><p className={styles.card} role="status">Loading the Social Media Centre…</p></div>;

  const now = new Date();
  const live = state.posts.filter((p) => p.status !== "archived").sort(byDate);
  const where = (...s: SocialDisplayState[]) => live.filter((p) => s.includes(displayState(p, now)));
  const drafts = where("draft", "planned");
  const awaiting = where("awaiting");
  const approved = where("approved");
  const onFacebook = where("facebook-scheduled");
  const published = where("published").reverse();
  const counts: Partial<Record<Section, number>> = { drafts: drafts.length, awaiting: awaiting.length, scheduled: onFacebook.length + approved.length };
  const open = (p: SocialPost) => go({ section: screen.section, view: p.id });
  const viewing = screen.view ? state.posts.find((p) => p.id === screen.view) : undefined;
  const editing = screen.edit ? state.posts.find((p) => p.id === screen.edit) : undefined;

  const saved = (s: SavedPost, message: string) => {
    void reload().then(() => {
      go({ section: s.post.status === "awaiting_approval" ? "awaiting" : "drafts" });
      setFlash({ tone: message.startsWith("Saved as a draft.") ? "bad" : "good", text: message });
    });
  };

  return (
    <div className={styles.root} ref={root} data-social-centre={screen.section}>
      <nav className={styles.nav} ref={nav} aria-label="Social Media Centre">
        {SECTIONS.map(([id, label]) => (
          <button key={id} type="button" className={styles.navItem} aria-current={screen.section === id ? "page" : undefined} onClick={() => go({ section: id })} data-social-nav={id}>
            {label}
            {counts[id] ? <span className={`${styles.count} ${id === "awaiting" ? styles.countAlert : ""}`}>{counts[id]}</span> : null}
          </button>
        ))}
      </nav>

      <div className={styles.stack}>
        {flash ? <p className={`${styles.notice} ${styles[flash.tone]}`} role={flash.tone === "bad" ? "alert" : "status"} data-social-flash>{flash.text}</p> : null}
        {failure ? <p className={`${styles.notice} ${styles.warn}`}>Showing the last copy loaded. {failure.message}</p> : null}

        {editing || screen.section === "create" ? (
          <Composer key={editing?.id ?? JSON.stringify(screen.seed ?? "new")} api={api} state={state} post={editing ?? null} seed={screen.seed ?? {}} reload={reload} onSaved={saved} onClose={() => go({ section: editing ? screen.section : "overview" })} />
        ) : viewing ? (
          <PostView post={viewing} state={state} api={api} now={now} busy={busy} act={act} onBack={() => go({ section: screen.section })} onEdit={() => go({ section: screen.section, edit: viewing.id })} section={screen.section} />
        ) : screen.section === "overview" ? (
          <Overview state={state} now={now} counts={{ drafts: drafts.length, awaiting: awaiting.length, approved: approved.length, onFacebook: onFacebook.length }} next={onFacebook[0]} go={go} />
        ) : screen.section === "drafts" ? (
          <List title="Drafts" empty="No drafts. Create a post or start from one of the ideas on the Overview." posts={drafts} now={now} api={api} open={open}
            actions={(p) => <>
              <button type="button" className={styles.secondary} onClick={() => go({ section: "drafts", edit: p.id })}>Edit</button>
              <button type="button" className={styles.secondary} disabled={busy} onClick={() => void act(() => api.duplicate(p.id), "Copied to a new draft.")}>Duplicate</button>
              <ConfirmButton className={styles.danger} label="Remove" confirm="Tap again to remove" disabled={busy} onConfirm={() => void act(() => api.step(p, "remove"), "Draft removed.")} />
            </>} />
        ) : screen.section === "awaiting" ? (
          <List title="Awaiting approval" note="Nothing here is on Facebook. Open a post to check it properly before you approve it." empty="Nothing is waiting for you." posts={awaiting} now={now} api={api} open={open}
            actions={(p) => <button type="button" className={`${styles.primary} ${styles.wide}`} onClick={() => open(p)}>Review and decide</button>} />
        ) : screen.section === "calendar" ? (
          <CalendarView posts={live} now={now} api={api} busy={busy} act={act} go={go} defaultTime={state.settings.defaultTime} />
        ) : screen.section === "scheduled" ? (
          <>
            <List title="Scheduled on Facebook" note="Facebook will publish these. Change or cancel them on Facebook itself." empty="No posts are recorded as scheduled on Facebook." posts={onFacebook} now={now} api={api} open={open} actions={(p) => <button type="button" className={styles.secondary} onClick={() => open(p)}>Open</button>} />
            <AddExisting open={Boolean(screen.add)} toggle={() => go({ section: "scheduled", add: !screen.add })} busy={busy} act={act} api={api} />
            <List title="Approved, not on Facebook" note="These are ready, but nothing will send them. Schedule them on Facebook yourself, then mark them here." empty="No approved posts are waiting to be scheduled." posts={approved} now={now} api={api} open={open} actions={(p) => <button type="button" className={styles.primary} onClick={() => open(p)}>Schedule it yourself</button>} />
          </>
        ) : screen.section === "history" ? (
          <>
            <List title="Published history" note="Reach, clicks and bookings aren’t connected yet." empty="Nothing published has been recorded yet." posts={published} now={now} api={api} open={open} />
            <AddExisting open={Boolean(screen.add)} toggle={() => go({ section: "history", add: !screen.add })} busy={busy} act={act} api={api} />
          </>
        ) : (
          <Settings key={state.settings.updatedAt ?? ""} state={state} api={api} busy={busy} act={act} ownerKey={ownerKey} />
        )}
      </div>
    </div>
  );
}

type Act = (work: () => Promise<unknown>, done: string, next?: Screen) => Promise<void>;

/* ------------------------------------------------------------------ overview */

function Overview({ state, now, counts, next, go }: { state: SocialState; now: Date; counts: { drafts: number; awaiting: number; approved: number; onFacebook: number }; next?: SocialPost; go: (s: Screen) => void }) {
  const usage = linkUsage(state.posts, londonLocal(now).slice(0, 7), state.settings, now);
  const ideas = suggestIdeas(state.posts, state.settings, now);
  const monthName = new Intl.DateTimeFormat("en-GB", { month: "long", timeZone: "Europe/London" }).format(now);
  const tiles: Array<[Section, number, string]> = [["awaiting", counts.awaiting, "Awaiting your approval"], ["drafts", counts.drafts, "Drafts"], ["scheduled", counts.onFacebook, "Scheduled on Facebook"], ["scheduled", counts.approved, "Approved, not on Facebook"]];
  return (
    <>
      <section className={styles.hero}>
        <h2 className={styles.heroTitle}>{counts.awaiting ? `${counts.awaiting} ${counts.awaiting === 1 ? "post needs" : "posts need"} your decision` : "Nothing needs your decision"}</h2>
        <p className={styles.heroNote}>{next ? `Next on Facebook: ${next.title}, ${niceMoment(calendarMoment(next)!)}.` : "No posts are recorded as scheduled on Facebook."}</p>
        <div className={styles.row} style={{ marginTop: 14 }}>
          <button type="button" className={styles.primary} onClick={() => go({ section: counts.awaiting ? "awaiting" : "create" })}>{counts.awaiting ? "Review now" : "Create a post"}</button>
          {counts.awaiting ? <button type="button" className={styles.secondary} onClick={() => go({ section: "create" })}>Create a post</button> : null}
        </div>
      </section>
      {state.connection ? (
        <div className={`${styles.notice} ${styles.warn}`} role="status" data-social-connection-notice>
          <strong>{state.connection.state === "posts-unreadable" ? "The Facebook connection can no longer read your posts." : state.connection.state === "posts-empty" ? "Facebook returned no posts for your Page." : "The Facebook connection has stopped working."}</strong> {CONNECTION_LABEL[state.connection.state]}{state.connection.since ? `, since ${niceWhen(state.connection.since)}` : ""}. Your drafts and calendar are unaffected.
          <div className={styles.row} style={{ marginTop: 10 }}><button type="button" className={styles.secondary} onClick={() => go({ section: "settings" })}>Open Settings</button></div>
        </div>
      ) : null}
      <p className={`${styles.notice} ${styles.info}`}><strong>Automatic publishing is off.</strong> This Centre can’t post to Facebook, so nothing here can go out by itself.</p>
      <div className={styles.tiles}>
        {tiles.map(([s, n, label]) => <button key={label} type="button" className={styles.tile} onClick={() => go({ section: s })}><span className={styles.tileNumber}>{n}</span><span className={styles.tileLabel}>{label}</span></button>)}
      </div>
      <section className={styles.card}>
        <h3 className={styles.h3}>Web links in {monthName}</h3>
        <p className={styles.muted}>{usage.left} of {usage.limit} left. {usage.published + usage.scheduled} on Facebook, {usage.planned} planned here.</p>
        {usage.limit > 0 && usage.limit <= 12 ? <div className={styles.meter} aria-hidden="true">{Array.from({ length: usage.limit }, (_, i) => <span key={i} className={i < usage.published + usage.scheduled ? styles.mDone : i < usage.used ? styles.mPlan : undefined} />)}</div> : null}
      </section>
      <section className={styles.card}>
        <h3 className={styles.h3}>Ideas for your next posts</h3>
        <p className={styles.muted}>Based on what you haven’t posted about lately, on days that are free.</p>
        {ideas.map((i) => (
          <div key={i.topic} className={styles.idea}>
            <div><strong>{SOCIAL_TOPIC_LABEL[i.topic]}</strong><p className={styles.muted}>{i.why} Suggested for {niceMoment(i.suggestedFor)}.</p></div>
            <button type="button" className={styles.secondary} style={{ justifySelf: "start" }} onClick={() => go({ section: "create", seed: { topic: i.topic, season: i.season, plannedFor: i.suggestedFor, link: i.link, origin: "idea" } })}>Start this draft</button>
          </div>
        ))}
      </section>
    </>
  );
}

/* ------------------------------------------------------------------ lists */

function List({ title, note, empty, posts, now, api, open, actions }: { title: string; note?: string; empty: string; posts: SocialPost[]; now: Date; api: SocialApi; open: (p: SocialPost) => void; actions?: (p: SocialPost) => React.ReactNode }) {
  return (
    <section className={styles.stack}>
      <div><h2 className={styles.h3} style={{ fontSize: 22 }}>{title}</h2>{note ? <p className={styles.muted}>{note}</p> : null}</div>
      {posts.length ? posts.map((p) => <PostCard key={p.id} post={p} now={now} api={api} onOpen={() => open(p)}>{actions?.(p)}</PostCard>) : <p className={`${styles.card} ${styles.muted}`}>{empty}</p>}
    </section>
  );
}

/** Posts that were made on Facebook directly, so the calendar, link count and duplicate check include them. */
function AddExisting({ open, toggle, busy, act, api }: { open: boolean; toggle: () => void; busy: boolean; act: Act; api: SocialApi }) {
  const [title, setTitle] = useState("");
  const [caption, setCaption] = useState("");
  const [at, setAt] = useState("");
  const [link, setLink] = useState(false);
  if (!open) return <button type="button" className={styles.secondary} onClick={toggle}>Add a post that’s already on Facebook</button>;
  const state: OnFacebook["state"] = at && at <= londonLocal(new Date()) ? "published" : "scheduled";
  return (
    <section className={`${styles.card} ${styles.stack}`}>
      <div className={styles.spread}><h3 className={styles.h3}>Already on Facebook</h3><button type="button" className={styles.linkBtn} onClick={toggle}>Close</button></div>
      <p className={styles.muted}>For your records only. This doesn’t change anything on Facebook.</p>
      <label className={styles.field}><span className={styles.label}>Name for your list</span><input className={styles.input} maxLength={80} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
      <label className={styles.field}><span className={styles.label}>Wording, copied from Facebook</span><textarea className={styles.input} rows={5} value={caption} onChange={(e) => setCaption(e.target.value)} /></label>
      <label className={styles.field}><span className={styles.label}>Date and time shown on Facebook</span><input className={styles.input} type="datetime-local" value={at} onChange={(e) => setAt(e.target.value.slice(0, 16))} /></label>
      <label className={styles.checkRow}><input type="checkbox" checked={link} onChange={(e) => setLink(e.target.checked)} /><span>It includes a web link</span></label>
      <button type="button" className={styles.primary} disabled={busy || !caption.trim() || !at} onClick={() => void act(() => api.importPost({ topic: "brand", title: title || "Facebook post", caption, hashtags: [], link: link ? { mode: "external", url: "https://www.myairporttaxini.co.uk/" } : { mode: "page-button" }, graphic: { kicker: "On Facebook", heading: title || "Facebook post", rows: [], footnote: "", photo: "" }, platforms: ["facebook"], plannedFor: null, fare: null, review: null }, { state, at }), "Added to your records.", { section: state === "published" ? "history" : "scheduled" })}>{state === "published" ? "Add to published history" : "Add to scheduled posts"}</button>
    </section>
  );
}

/* ------------------------------------------------------------------ one post */

function PostView({ post, state, api, now, busy, act, onBack, onEdit, section }: { post: SocialPost; state: SocialState; api: SocialApi; now: Date; busy: boolean; act: Act; onBack: () => void; onEdit: () => void; section: Section }) {
  const [copied, setCopied] = useState("");
  const [at, setAt] = useState(post.plannedFor ?? "");
  const [url, setUrl] = useState("");
  const s = displayState(post, now);
  const issues = reviewPost(post, state.posts, state.settings, now, state.listed);
  const stops = issues.filter((i) => i.level === "stop").length;
  const held = post.onPlatform.facebook;
  const words = fullCaption(post, post.link.mode === "external" ? trackedLink(post.link.url, post) : undefined);
  const recordState: OnFacebook["state"] = at && at <= londonLocal(now) ? "published" : "scheduled";

  async function savePicture() {
    const canvas = document.querySelector<HTMLCanvasElement>("[data-social-preview] canvas");
    const blob = await new Promise<Blob | null>((r) => (canvas ? canvas.toBlob(r, "image/jpeg", 0.93) : r(null)));
    if (!blob) return setCopied("The picture isn’t ready yet. Try again.");
    const picture = new File([blob], `my-airport-taxi-ni-${post.id}.jpg`, { type: "image/jpeg" });
    if (navigator.canShare?.({ files: [picture] })) return void navigator.share({ files: [picture] }).catch(() => undefined);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = picture.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    setCopied("Picture saved.");
  }

  return (
    <div className={styles.stack} data-social-view={post.id}>
      <button type="button" className={styles.linkBtn} onClick={onBack}>‹ Back to list</button>
      <div className={styles.view}>
        <div className={`${styles.stack} ${styles.viewStatus}`}>
          <section className={`${styles.card} ${styles.stack}`}>
            <div className={styles.row}><StateBadge post={post} now={now} /></div>
            <h2 className={styles.h3} style={{ fontSize: 22 }}>{post.title}</h2>
            <p className={styles.text}>{SOCIAL_DISPLAY[s].detail} {calendarMoment(post) ? `${held ? "Facebook date" : "Your plan"}: ${niceMoment(calendarMoment(post)!)}.` : ""}</p>
            {post.fare ? <p className={styles.muted}>Fare last checked with the website {new Date(post.fare.checkedAt).getFullYear() < 2000 ? "before it was copied, so check it again" : new Date(post.fare.checkedAt).toLocaleString("en-GB", { timeZone: "Europe/London", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" })}.</p> : null}
          </section>
          {s === "published" || s === "facebook-scheduled" ? null : <Issues issues={issues} />}
        </div>
        <div className={styles.viewPreview}><FacebookPreview full content={post} api={api} when={calendarMoment(post) ? niceMoment(calendarMoment(post)!) : "Not dated"} /></div>
        <div className={`${styles.stack} ${styles.viewDecide}`}>

          {s === "awaiting" ? (
            <section className={`${styles.card} ${styles.stack}`}>
              <h3 className={styles.h3}>Your decision</h3>
              <p className={styles.muted}>You’re approving exactly what’s shown{post.fare ? ". The fare is checked again when you approve" : ""}. Approving doesn’t publish it.</p>
              <button type="button" className={`${styles.primary} ${styles.wide}`} disabled={busy || stops > 0} data-social="approve" onClick={() => void act(() => api.step(post, "approve"), "Approved. It’s ready for you to schedule on Facebook.", { section: "scheduled" })}>{busy ? "Working…" : "Approve"}</button>
              <div className={styles.two}><button type="button" className={styles.secondary} onClick={onEdit}>Edit</button><button type="button" className={styles.secondary} disabled={busy} onClick={() => void act(() => api.step(post, "send-back"), "Moved back to drafts.", { section: "drafts" })}>Back to drafts</button></div>
            </section>
          ) : null}

          {s === "draft" || s === "planned" ? (
            <section className={`${styles.card} ${styles.stack}`}>
              <button type="button" className={`${styles.primary} ${styles.wide}`} disabled={busy || stops > 0} onClick={() => void act(() => api.step(post, "submit"), "Sent to Awaiting approval.", { section: "awaiting" })}>Send for approval</button>
              <button type="button" className={styles.secondary} onClick={onEdit}>Edit</button>
            </section>
          ) : null}

          {s === "approved" ? (
            <section className={`${styles.card} ${styles.stack}`}>
              <h3 className={styles.h3}>Schedule it on Facebook yourself</h3>
              <div className={styles.two}><button type="button" className={styles.secondary} onClick={() => void savePicture()}>Save picture</button><button type="button" className={styles.secondary} onClick={() => void navigator.clipboard.writeText(words).then(() => setCopied("Caption copied."), () => setCopied("Couldn’t copy. Press and hold the caption instead."))}>Copy caption</button></div>
              {copied ? <p className={styles.muted} role="status">{copied}</p> : null}
              <p className={styles.muted}>After scheduling it on Facebook, record it here.</p>
              <label className={styles.field}><span className={styles.label}>Date and time on Facebook</span><input className={styles.input} type="datetime-local" value={at} onChange={(e) => setAt(e.target.value.slice(0, 16))} /></label>
              <label className={styles.field}><span className={styles.label}>Post address (optional)</span><input className={styles.input} type="url" value={url} onChange={(e) => setUrl(e.target.value)} /></label>
              <button type="button" className={styles.primary} disabled={busy || !at} onClick={() => void act(() => api.record(post.id, { state: recordState, at, ...(url ? { url } : {}) }), "Recorded. The calendar now shows it as on Facebook.", { section: recordState === "published" ? "history" : "scheduled" })}>{recordState === "published" ? "I’ve published this on Facebook" : "I’ve scheduled this on Facebook"}</button>
              <div className={styles.two}><button type="button" className={styles.secondary} onClick={onEdit}>Edit</button><button type="button" className={styles.secondary} disabled={busy} onClick={() => void act(() => api.step(post, "send-back"), "Moved back to drafts.", { section: "drafts" })}>Back to drafts</button></div>
            </section>
          ) : null}

          {held ? (
            <section className={`${styles.card} ${styles.stack}`}>
              {held.url ? <a href={held.url} target="_blank" rel="noopener noreferrer" className={styles.linkBtn} style={{ display: "inline-flex", alignItems: "center" }}>Open on Facebook</a> : null}
              <button type="button" className={styles.secondary} disabled={busy} onClick={() => void act(() => api.duplicate(post.id), "Copied to a new draft.", { section: "drafts" })}>Duplicate as a new draft</button>
              <ConfirmButton className={styles.danger} disabled={busy} label="Clear this Facebook record" confirm="Tap again. Facebook itself won’t change" onConfirm={() => void act(() => api.record(post.id, null), "Record cleared. The post is a draft here. Facebook wasn’t changed.", { section: "drafts" })} />
            </section>
          ) : (
            <section className={`${styles.card} ${styles.row}`}>
              {post.fare ? <button type="button" className={styles.secondary} disabled={busy} onClick={() => void act(async () => { const r = await api.recheck(post); if (r.post.fare?.state !== "current") throw new Error(r.post.fare?.state === "changed" ? "The website fare has changed, so this post is back in drafts." : r.post.fare?.note || "The fare couldn’t be confirmed."); }, "Fare checked. The price is still right.")}>Check the fare now</button> : null}
              <button type="button" className={styles.secondary} disabled={busy} onClick={() => void act(() => api.duplicate(post.id), "Copied to a new draft.", { section: "drafts" })}>Duplicate</button>
              <ConfirmButton className={styles.danger} disabled={busy} label="Remove" confirm="Tap again to remove" onConfirm={() => void act(() => api.step(post, "remove"), "Draft removed.", { section })} />
            </section>
          )}
          <details className={`${styles.card} ${styles.details}`}><summary>What’s happened to this post</summary><ul className={styles.issues}>{[...post.log].reverse().map((l, i) => <li key={i} className={styles.muted}>{new Date(l.at).toLocaleString("en-GB", { timeZone: "Europe/London", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}: {l.event}</li>)}</ul></details>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ calendar */

function CalendarView({ posts, now, api, busy, act, go, defaultTime }: { posts: SocialPost[]; now: Date; api: SocialApi; busy: boolean; act: Act; go: (s: Screen) => void; defaultTime: string }) {
  const today = londonLocal(now).slice(0, 10);
  const [mode, setMode] = useState<"month" | "week">("month");
  const [day, setDay] = useState(today);
  const on = (d: string) => posts.filter((p) => calendarMoment(p)?.slice(0, 10) === d);
  const move = (n: number) => {
    if (mode === "week") return setDay(addDays(day, 7 * n));
    const [y, m] = day.split("-").map(Number);
    const first = new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 10);
    setDay(first.slice(0, 7) === today.slice(0, 7) ? today : first);
  };
  const week = weekDays(day);
  const title = mode === "month" ? new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`)) : `Week of ${longDate(week[0]).replace(/^\w+ /, "")}`;
  const slim = (p: SocialPost) => <button key={p.id} type="button" className={styles.slim} onClick={() => go({ section: "calendar", view: p.id })}><span className={styles.row}><strong>{calendarMoment(p)!.slice(11, 16)}</strong><StateBadge post={p} now={now} /></span><span className={styles.text}>{p.title}</span></button>;
  return (
    <section className={styles.stack}>
      <div className={styles.spread}>
        <h2 className={styles.h3} style={{ fontSize: 22 }} aria-live="polite">{title}</h2>
        <div className={styles.row}>
          <button type="button" className={styles.secondary} aria-label={mode === "month" ? "Previous month" : "Previous week"} onClick={() => move(-1)}>‹</button>
          <button type="button" className={styles.secondary} onClick={() => setDay(today)}>Today</button>
          <button type="button" className={styles.secondary} aria-label={mode === "month" ? "Next month" : "Next week"} onClick={() => move(1)}>›</button>
        </div>
      </div>
      <div className={styles.choices} role="group" aria-label="Calendar view">{(["month", "week"] as const).map((m) => <button key={m} type="button" className={styles.choice} aria-pressed={mode === m} onClick={() => setMode(m)}>{m === "month" ? "Month" : "Week"}</button>)}</div>

      {mode === "month" ? (
        <>
          <div className={styles.card} style={{ padding: 8 }}>
            <div className={styles.month}>
              {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => <span key={d} className={styles.dow}>{d}</span>)}
              {monthGrid(day).flat().map((d) => {
                const list = on(d);
                return (
                  <button key={d} type="button" aria-pressed={d === day} aria-label={`${longDate(d)}${list.length ? `, ${list.map((p) => `${p.title}: ${SOCIAL_DISPLAY[displayState(p, now)].label}`).join("; ")}` : ", nothing planned"}`}
                    className={`${styles.day} ${d.slice(0, 7) !== day.slice(0, 7) ? styles.dayOut : ""} ${d === today ? styles.dayToday : ""}`} onClick={() => setDay(d)} data-social-day={d}>
                    {Number(d.slice(8))}
                    <span className={styles.dots}>{list.slice(0, 4).map((p) => <span key={p.id} className={`${styles.dot} ${styles[`dot-${displayState(p, now)}`] ?? ""}`} />)}</span>
                    <span className={styles.dayPosts}>{list.slice(0, 2).map((p) => <span key={p.id} className={`${styles.dayPost} ${styles[`s-${displayState(p, now)}`]}`}>{p.title}</span>)}{list.length > 2 ? <span className={styles.muted}>{list.length - 2} more</span> : null}</span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className={`${styles.card} ${styles.legend}`}>
            <span><i className={`${styles.dot} ${styles["dot-facebook-scheduled"]}`} /><span><strong>Solid blue:</strong> scheduled on Facebook</span></span>
            <span><i className={`${styles.dot} ${styles["dot-published"]}`} /><span><strong>Solid navy:</strong> published</span></span>
            <span><i className={styles.dot} /><span><strong>Outline:</strong> planned here only, not on Facebook</span></span>
            <span><i className={`${styles.dot} ${styles["dot-awaiting"]}`} /><span><strong>Amber outline:</strong> awaiting your approval</span></span>
            <span><i className={`${styles.dot} ${styles["dot-approved"]}`} /><span><strong>Green outline:</strong> approved, not on Facebook</span></span>
          </div>
          <div className={styles.stack}>
            <div className={styles.spread}><h3 className={styles.h3}>{longDate(day)}</h3>{day >= today ? <button type="button" className={styles.primary} data-social="add-on-day" onClick={() => go({ section: "create", seed: { plannedFor: `${day}T${defaultTime}` } })}>Add a post</button> : null}</div>
            {on(day).length ? on(day).map((p) => <DayPost key={p.id + p.version} post={p} now={now} api={api} busy={busy} act={act} go={go} />) : <p className={`${styles.card} ${styles.muted}`}>Nothing planned.</p>}
          </div>
        </>
      ) : (
        <div className={styles.card}>
          {week.map((d) => (
            <div key={d} className={styles.weekDay}>
              <span className={styles.weekDate}>{longDate(d).slice(0, 3)}<strong>{Number(d.slice(8))}</strong></span>
              <div className={styles.stack} style={{ gap: 8 }}>
                {on(d).map(slim)}
                {d >= today ? <button type="button" className={styles.linkBtn} aria-label={`Add a post on ${longDate(d)}`} onClick={() => go({ section: "create", seed: { plannedFor: `${d}T${defaultTime}` } })}>Add a post</button> : on(d).length ? null : <span className={styles.muted} style={{ paddingTop: 8 }}>Nothing</span>}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function DayPost({ post, now, api, busy, act, go }: { post: SocialPost; now: Date; api: SocialApi; busy: boolean; act: Act; go: (s: Screen) => void }) {
  const [moving, setMoving] = useState(false);
  const [at, setAt] = useState(post.plannedFor ?? "");
  const held = Boolean(post.onPlatform.facebook);
  return (
    <PostCard post={post} now={now} api={api} onOpen={() => go({ section: "calendar", view: post.id })}>
      {held ? <><button type="button" className={styles.secondary} onClick={() => go({ section: "calendar", view: post.id })}>Open</button><button type="button" className={styles.secondary} disabled={busy} onClick={() => void act(() => api.duplicate(post.id), "Copied to a new draft.")}>Duplicate</button></> : moving ? (
        <div className={styles.stack} style={{ width: "100%" }}>
          {post.status === "draft" ? null : <p className={`${styles.notice} ${styles.warn}`}>Moving this post cancels its {post.status === "approved" ? "approval" : "place in the approval queue"}.</p>}
          <label className={styles.field}><span className={styles.label}>New date and time</span><input className={styles.input} type="datetime-local" value={at} onChange={(e) => setAt(e.target.value.slice(0, 16))} /></label>
          <div className={styles.two}><button type="button" className={styles.secondary} onClick={() => setMoving(false)}>Keep as it is</button><button type="button" className={styles.primary} disabled={busy || !at || at === post.plannedFor} onClick={() => void act(() => api.edit(post, { ...post, plannedFor: at }), `Moved to ${niceMoment(at)}.`)}>Move</button></div>
        </div>
      ) : (
        <>
          <button type="button" className={styles.secondary} onClick={() => go({ section: "calendar", edit: post.id })}>Edit</button>
          <button type="button" className={styles.secondary} onClick={() => setMoving(true)}>Reschedule</button>
          <button type="button" className={styles.secondary} disabled={busy} onClick={() => void act(() => api.duplicate(post.id), "Copied to a new draft with no date.")}>Duplicate</button>
          <ConfirmButton className={styles.danger} disabled={busy} label="Remove" confirm="Tap again to remove" onConfirm={() => void act(() => api.step(post, "remove"), "Draft removed.")} />
        </>
      )}
    </PostCard>
  );
}

/* ------------------------------------------------------------------ settings */

function Settings({ state, api, busy, act, ownerKey }: { state: SocialState; api: SocialApi; busy: boolean; act: Act; ownerKey: string }) {
  const [s, setS] = useState<SocialSettings>(state.settings);
  const [tags, setTags] = useState(state.settings.defaultHashtags.join(" "));
  const number = (key: "monthlyLinkLimit" | "duplicateWindowDays" | "fareRecheckMinutes", label: string, hint: string) => (
    <label className={styles.field}><span className={styles.label}>{label}</span><input className={styles.input} type="number" inputMode="numeric" min={0} value={Number.isNaN(s[key]) ? "" : s[key]} onChange={(e) => setS({ ...s, [key]: e.target.valueAsNumber })} data-social-setting={key} /><span className={styles.muted}>{hint}</span></label>
  );
  return (
    <div className={styles.stack}>
      <h2 className={styles.h3} style={{ fontSize: 22 }}>Settings</h2>
      <section className={`${styles.card} ${styles.stack}`}>
        <h3 className={styles.h3}>Publishing</h3>
        <div className={styles.spread}><span className={styles.text}>Automatic publishing</span><span className={`${styles.state} ${styles["s-archived"]}`}>Off</span></div>
        <p className={styles.muted}>There is no switch here on purpose. Publishing needs a later stage that you approve separately.</p>
      </section>
      <Connections ownerKey={ownerKey} />
      <section className={`${styles.card} ${styles.stack}`}>
        {number("monthlyLinkLimit", "Web links allowed each month", "Facebook limits how many link posts a Page can make. Change this if your Page’s limit changes.")}
        {number("duplicateWindowDays", "Look back for repeated wording (days)", "New posts are compared with everything from this period.")}
        {number("fareRecheckMinutes", "Fare must be checked within (minutes)", "Used by later stages immediately before a post goes out.")}
        <label className={styles.field}><span className={styles.label}>Usual posting time</span><input className={styles.input} type="time" value={s.defaultTime} onChange={(e) => setS({ ...s, defaultTime: e.target.value })} /></label>
        <label className={styles.field}><span className={styles.label}>Usual hashtags</span><input className={styles.input} autoCapitalize="none" value={tags} onChange={(e) => setTags(e.target.value)} /></label>
        <button type="button" className={styles.primary} disabled={busy} onClick={() => void act(() => api.settings({ ...s, defaultHashtags: tags.split(/[\s,]+/).filter(Boolean) }), "Settings saved.")}>Save settings</button>
      </section>
      <section className={`${styles.card} ${styles.stack}`}>
        <h3 className={styles.h3}>Permanent rules</h3>
        <p className={styles.muted}>Checked on every post. They can’t be switched off here.</p>
        <ul className={styles.text} style={{ margin: 0, paddingLeft: 20, display: "grid", gap: 6, listStyle: "disc" }}>
          {["No personal names, phone numbers, postcodes or booking references", "Guest Wi-Fi is never advertised", "Always “we” and “our team”", "British English", "Prices only from the website’s own quotation", "Concerts and events by personalised quote only", "No repeated wording", "Genuine photographs are marked, with the photographer credited"].map((r) => <li key={r}>{r}</li>)}
        </ul>
      </section>
      {state.photos.length ? (
        <section className={`${styles.card} ${styles.stack}`}>
          <h3 className={styles.h3}>Your photos</h3>
          {state.photos.map((p) => <div key={p.id} className={styles.spread}><span className={styles.text}>{p.label}</span><ConfirmButton className={styles.danger} disabled={busy} label="Delete" confirm="Tap again to delete" onConfirm={() => void act(() => api.removePhoto(p.id), "Photo deleted.")} /></div>)}
        </section>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ connections (Stage 3 Step 1, read-only) */

function Connections({ ownerKey }: { ownerKey: string }) {
  const api = useMemo(() => socialConnectionApi(ownerKey), [ownerKey]);
  const [channels, setChannels] = useState<ChannelStatus[] | null>(null);
  const [watch, setWatch] = useState<ConnectionWatchSummary | null>(null);
  const [posts, setPosts] = useState<FacebookPosts | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t check. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const fb = channels?.find((c) => c.channel === "facebook");
  const ig = channels?.find((c) => c.channel === "instagram");
  const now = new Date();
  const when = (isoDate: string | null | undefined) => (isoDate ? new Date(isoDate).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }) : "");
  const tone = (c?: ChannelStatus) => (c?.state === "connected" ? styles["s-approved"] : c && ["too-broad", "invalid", "wrong-page", "missing-permission", "posts-unreadable", "posts-empty", "error"].includes(c.state) ? styles["s-awaiting"] : styles["s-draft"]);
  const ends = fb?.key?.expiresAt ? daysLeft(fb.key.expiresAt, now) : null;
  const dataEnds = fb?.key?.dataAccessExpiresAt ? daysLeft(fb.key.dataAccessExpiresAt, now) : null;
  const h = watch?.health ?? null;
  const told = (a: { push: boolean; email: boolean }) => (a.push && a.email ? "by phone notification and email" : a.email ? "by email" : "by phone notification");
  const ALERT_WORDS = { down: "it had stopped working", ending: "the key’s end date was coming up", restored: "it was working again" } as const;
  return (
    <section className={`${styles.card} ${styles.stack}`} data-social-connections>
      <h3 className={styles.h3}>Connections</h3>
      <p className={styles.muted}>Read-only. The dashboard can look at your Facebook Page but can’t post, edit or delete anything there.</p>
      <div className={styles.spread}><span className={styles.text}>Facebook</span><span className={`${styles.state} ${tone(fb)}`} data-social-connection="facebook">{fb ? CONNECTION_LABEL[fb.state] : "Not checked"}</span></div>
      {fb ? <p className={styles.text}>{fb.page ? `${fb.page.name}. ` : ""}{fb.message}</p> : null}
      {fb?.key ? (
        <ul className={styles.muted} style={{ margin: 0, paddingLeft: 20, display: "grid", gap: 4, listStyle: "disc" }}>
          <li>Key: {fb.key.expiresAt ? `ends ${when(fb.key.expiresAt)} (${ends !== null && ends <= 0 ? "today" : `${ends} days`})` : "no end date"}</li>
          <li>On this key: {fb.key.scopes.length ? fb.key.scopes.join(", ") : "nothing"}</li>
          {fb.key.dataAccessExpiresAt && dataEnds !== null ? (
            <li data-social-data-access>
              {dataEnds < 0
                ? `Meta’s data-access deadline passed on ${when(fb.key.dataAccessExpiresAt)}.${fb.state === "connected" ? " The connection is still working." : ""}`
                : `Meta’s data-access deadline: ${when(fb.key.dataAccessExpiresAt)} (${dataEnds === 0 ? "today" : `${dataEnds} days`}). You’re warned ${HEALTH_ENDING_DAYS} days before it.`}
            </li>
          ) : null}
        </ul>
      ) : null}
      {fb?.state === "connected" && fb.key?.expiresAt ? <p className={`${styles.notice} ${styles.warn}`} data-social-key-ending>This key has an end date. A key made by following the whole guide has none, so the “extend” step was probably missed. Make a new key before {when(fb.key.expiresAt)}.</p> : null}
      {fb?.state === "connected" && fb.key?.dataAccessExpiresAt && dataEnds !== null && dataEnds >= 0 && dataEnds <= HEALTH_ENDING_DAYS ? <p className={`${styles.notice} ${styles.warn}`} data-social-data-access-ending>Meta’s data-access deadline is close. After {when(fb.key.dataAccessExpiresAt)} Meta may stop this key reading your Page until you log in again. To be certain, make a new key before then.</p> : null}
      <p className={styles.muted} data-social-approved-list>Approved for this connection: {FACEBOOK_ALLOWED_PERMISSIONS.join(", ")}. A key carrying anything else is refused.</p>
      {fb?.key?.scopes.includes(FACEBOOK_LOGIN_BASE_PERMISSION) ? <p className={styles.muted} data-social-profile-note>{FACEBOOK_LOGIN_BASE_PERMISSION} is on every key made by logging in to Facebook. The dashboard never asks for, keeps or shows your name or picture.</p> : null}
      {watch ? (
        <div className={styles.stack} style={{ gap: 4 }} data-social-watch>
          <h4 className={styles.label}>Automatic check</h4>
          {watch.on ? (
            <>
              <p className={styles.muted}>It checks the key, the Page and that a published post can be read. The post isn’t kept.</p>
              <p className={styles.muted}>
                {h ? `Last ran ${niceWhen(h.checkedAt)}: ${CONNECTION_LABEL[h.state]}.` : "The first check runs within the hour."}{" "}
                {h && h.state !== "connected" ? `${h.failingSince ? `Not working since ${niceWhen(h.failingSince)}. ` : ""}Checked every hour until it works.` : `Checked every ${watch.everyHours} hours.`}
              </p>
              <p className={styles.muted}>
                {h && h.state !== "connected" && h.everConnected
                  ? `You’ll get a phone notification and an email to ${watch.alertsTo} when it is working again.`
                  : `If it stops working you get a phone notification and an email to ${watch.alertsTo}.${h && !h.everConnected ? " Alerts start once the connection has worked for the first time." : ""}`}
              </p>
              {h?.pending ? <p className={styles.muted} data-social-watch-pending>An alert is on its way to you{h.pending.tries ? ` (tried ${h.pending.tries} ${h.pending.tries === 1 ? "time" : "times"}; it is tried again every hour)` : ""}.</p> : null}
              {h?.lastAlert ? <p className={styles.muted} data-social-watch-last>Last alert: on {niceWhen(h.lastAlert.at)} you were told {told(h.lastAlert)} that {ALERT_WORDS[h.lastAlert.kind]}.</p> : null}
            </>
          ) : <p className={styles.muted}>Starts when the connection is switched on. You’ll then be told by phone notification and email if it ever stops working.</p>}
        </div>
      ) : null}
      <div className={styles.spread}><span className={styles.text}>Instagram{ig?.account ? ` · @${ig.account}` : ""}</span><span className={`${styles.state} ${styles["s-draft"]}`} data-social-connection="instagram">Later</span></div>
      {ig ? <p className={styles.muted}>{ig.message}</p> : null}
      {error ? <p className={styles.text} role="alert">{error}</p> : null}
      <div className={styles.row}>
        <button type="button" className={styles.secondary} disabled={busy} onClick={() => void run(async () => { setPosts(null); const r = await api.status(); setChannels(r.channels); setWatch(r.watch ?? null); })} data-social="check-connection">Check connection</button>
        {fb?.state === "connected" ? <button type="button" className={styles.secondary} disabled={busy} onClick={() => void run(async () => setPosts(await api.facebookPosts()))} data-social="read-facebook">Show recent Facebook posts</button> : null}
      </div>
      {posts && posts.status.state !== "connected" ? (
        // The read did not come back healthy: say what happened, never an empty list as if all were well.
        <div className={`${styles.notice} ${styles.warn}`} role="status" data-social-facebook-posts-problem>
          <strong>{CONNECTION_LABEL[posts.status.state]}.</strong> {posts.status.message}
        </div>
      ) : posts ? (
        <div className={styles.stack} data-social-facebook-posts>
          <h4 className={styles.label}>On your Page now</h4>
          {posts.published.map((p) => (
            <div key={p.id} className={styles.stack} style={{ gap: 2 }}>
              <span className={styles.muted}>{when(p.at)}{p.url ? <> · <a href={p.url} target="_blank" rel="noreferrer">Open on Facebook</a></> : null}</span>
              <span className={styles.text}>{p.message ? (p.message.length > 160 ? `${p.message.slice(0, 160)}…` : p.message) : "(picture or link only)"}</span>
            </div>
          ))}
          <h4 className={styles.label}>Scheduled on Facebook</h4>
          {posts.scheduled ? (posts.scheduled.length ? posts.scheduled.map((p) => <span key={p.id} className={styles.text}>{when(p.at)}: {p.message.slice(0, 120)}</span>) : <p className={styles.muted}>Nothing scheduled.</p>) : <p className={styles.muted}>{posts.scheduledNote}</p>}
        </div>
      ) : null}
    </section>
  );
}
