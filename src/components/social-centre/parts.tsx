"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  displayState, SOCIAL_DISPLAY, SOCIAL_SITE, SOCIAL_TOPIC_LABEL, calendarMoment, longDate,
  type SocialContent, type SocialGraphic, type SocialIssue, type SocialPost,
} from "../../../shared/social-centre";
import { socialPhoto } from "../../../shared/social-photos";
import { drawGraphic } from "@/lib/social-graphic";
import type { SocialApi } from "@/lib/social-centre-api";
import styles from "./SocialCentre.module.css";

export const niceMoment = (at: string) => `${longDate(at).replace(/ \d{4}$/, "")}, ${at.slice(11, 16)}`;

/** The owner's uploaded photos are private, so they are fetched with the owner key and kept in memory. */
const uploads = new Map<string, Promise<string>>();
export function uploadSrc(api: SocialApi, id: string): Promise<string> {
  let p = uploads.get(id);
  if (!p) {
    p = api.getPhoto(id).then((r) => `data:image/jpeg;base64,${r.base64}`);
    p.catch(() => uploads.delete(id));
    uploads.set(id, p);
  }
  return p;
}

export function GraphicCanvas({ graphic, api, className, label }: { graphic: SocialGraphic; api: SocialApi; className: string; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  const key = JSON.stringify(graphic);
  useEffect(() => {
    let live = true;
    const t = setTimeout(async () => {
      try {
        const g = JSON.parse(key) as SocialGraphic;
        const lib = socialPhoto(g.photo);
        const photo = g.photo.startsWith("upload:") ? { src: await uploadSrc(api, g.photo.slice(7)) } : lib ? { src: lib.file, credit: lib.credit, focusY: lib.focusY } : null;
        const work = document.createElement("canvas");
        await drawGraphic(work, g, photo);
        if (!live || !ref.current) return;
        ref.current.width = work.width;
        ref.current.height = work.height;
        ref.current.getContext("2d")!.drawImage(work, 0, 0);
        setFailed(false);
      } catch {
        if (live) setFailed(true);
      }
    }, 120);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [key, api]);
  return failed ? <div className={`${className} ${styles.photoBlank}`} role="img" aria-label="The picture couldn’t be drawn">Picture unavailable</div> : <canvas ref={ref} className={className} role="img" aria-label={label} />;
}

export function StateBadge({ post, now }: { post: SocialPost; now: Date }) {
  const s = displayState(post, now);
  return <span className={`${styles.state} ${styles[`s-${s}`]}`} data-social-state={s}>{SOCIAL_DISPLAY[s].label}</span>;
}

export function Issues({ issues }: { issues: SocialIssue[] }) {
  if (!issues.length) return <p className={`${styles.notice} ${styles.good}`}>All checks passed.</p>;
  return (
    <ul className={styles.issues}>
      {[...issues].sort((a, b) => (a.level === b.level ? 0 : a.level === "stop" ? -1 : 1)).map((i) => (
        <li key={i.code + i.message} className={`${styles.notice} ${i.level === "stop" ? styles.bad : styles.warn}`}>
          <strong>{i.level === "stop" ? "Fix before approval: " : "Worth a look: "}</strong>
          {i.message}
        </li>
      ))}
    </ul>
  );
}

/** Roughly how the post will look. Facebook shortens long captions behind “See more”. */
export function FacebookPreview({ content, api, when, full = false }: { full?: boolean; content: Pick<SocialContent, "caption" | "hashtags" | "link" | "graphic">; api: SocialApi; when: string }) {
  // The approval screen starts with every word showing, because that is what is being approved.
  const [open, setOpen] = useState(full);
  const { caption } = content;
  const long = caption.length > 240 || caption.split("\n").length > 6;
  const cut = long && !open ? `${caption.split("\n").slice(0, 5).join("\n").slice(0, 220).replace(/\s+\S*$/, "")}…` : caption;
  return (
    <div className={styles.fb} data-social-preview>
      <div className={styles.fbHead}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className={styles.fbAvatar} src="/facebook-profile-logo-400.png" alt="" width={40} height={40} />
        <div>
          <p className={styles.fbName}>My Airport Taxi NI</p>
          <p className={styles.fbWhen}>{when}</p>
        </div>
      </div>
      <div className={styles.fbText}>
        {cut || "Your caption will appear here."}
        {long ? <> <button type="button" className={styles.fbMore} onClick={() => setOpen((v) => !v)}>{open ? "See less" : "See more"}</button></> : null}
        {!long || open ? (
          <>
            {content.link.mode === "external" ? <>{"\n\n"}<span className={styles.fbTags}>{content.link.url.replace(/^https:\/\//, "").replace(/\/$/, "")}</span></> : null}
            {content.hashtags.length ? <>{"\n\n"}<span className={styles.fbTags}>{content.hashtags.join(" ")}</span></> : null}
          </>
        ) : null}
      </div>
      <GraphicCanvas graphic={content.graphic} api={api} className={styles.fbCanvas} label={[content.graphic.kicker, content.graphic.heading, ...content.graphic.rows].filter(Boolean).join(". ")} />
      <div className={styles.fbActions} aria-hidden="true"><span>Like</span><span>Comment</span><span>Share</span></div>
    </div>
  );
}

export function PostCard({ post, now, api, onOpen, children }: { post: SocialPost; now: Date; api: SocialApi; onOpen: () => void; children?: ReactNode }) {
  const at = calendarMoment(post);
  return (
    <article className={`${styles.card} ${styles.post}`} data-social-post={post.id}>
      <button type="button" onClick={onOpen} aria-label={`Open ${post.title}`} style={{ padding: 0, border: 0, background: "none", cursor: "pointer", alignSelf: "start" }}>
        <GraphicCanvas graphic={post.graphic} api={api} className={styles.thumb} label="" />
      </button>
      <div className={styles.stack} style={{ gap: 6, alignContent: "start" }}>
        <div className={styles.row}><StateBadge post={post} now={now} /></div>
        <h3 className={styles.h3}>{post.title}</h3>
        <p className={styles.muted}>{at ? niceMoment(at) : "No date yet"} · {SOCIAL_TOPIC_LABEL[post.topic]}{post.link.mode === "external" ? " · uses a web link" : ""}</p>
        <p className={`${styles.text} ${styles.clamp}`}>{post.caption}</p>
      </div>
      {children ? <div className={styles.postActions}>{children}</div> : null}
    </article>
  );
}

/** Two taps for anything that removes or undoes something. */
export function ConfirmButton({ label, confirm, className, disabled, onConfirm }: { label: string; confirm: string; className: string; disabled?: boolean; onConfirm: () => void }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 5000);
    return () => clearTimeout(t);
  }, [armed]);
  return (
    <button type="button" className={className} disabled={disabled} onClick={() => { if (armed) { setArmed(false); onConfirm(); } else setArmed(true); }}>
      {armed ? confirm : label}
    </button>
  );
}

/** The words exactly as they should be pasted into Facebook. */
export function fullCaption(post: Pick<SocialPost, "caption" | "hashtags" | "link">, link?: string): string {
  return [post.caption, post.link.mode === "external" ? (link ?? (post.link.url || SOCIAL_SITE)) : "", post.hashtags.join(" ")].filter(Boolean).join("\n\n");
}
