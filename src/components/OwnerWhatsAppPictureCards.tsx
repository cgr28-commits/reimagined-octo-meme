"use client";

/**
 * WhatsApp Message Centre → Personalised picture cards (owner, 20 Dec 2026).
 * Off by default. "Owner only" sends cards solely to the verified owner mobile. Turning them on
 * for customers takes a second tap. Saving never sends a message.
 */
import { useEffect, useState } from "react";
import type { PictureCardKind, PictureCardMode } from "../../shared/whatsapp-picture-cards";
import {
  OWNER_PANEL_BEHIND,
  OWNER_PANEL_CHECKING,
  OWNER_PANEL_SAVED_ON_CHECK,
  OWNER_PANEL_SAVE_NOT_SHOWN,
  OWNER_PANEL_SAVE_UNKNOWN,
  ownerPanelReadingIsBehind,
  type OwnerPanelSave,
} from "@/lib/owner-panel-fetch";
import {
  fetchPictureCardPreview,
  fetchPictureCards,
  samePictureCardChoices,
  savePictureCards,
  type PictureCardChoices,
  type PictureCardsReport,
} from "@/lib/whatsapp-picture-cards-api";

const MODES: { mode: PictureCardMode; label: string; help: string }[] = [
  { mode: "off", label: "Off", help: "Every message keeps the logo banner (as now)." },
  { mode: "owner", label: "Owner only", help: "Cards only on messages to your verified owner mobile." },
  { mode: "on", label: "On for customers", help: "Cards on every switched-on message below." },
];

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
}

export function OwnerWhatsAppPictureCards({ ownerKey }: { ownerKey: string }) {
  const [report, setReport] = useState<PictureCardsReport | null>(null);
  const [draft, setDraft] = useState<PictureCardChoices>({ mode: "off", kinds: {} });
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
  const [unconfirmed, setUnconfirmed] = useState<{ sent: PictureCardChoices; seenAt: string | null } | null>(null);
  const [preview, setPreview] = useState<{ kind: PictureCardKind; url: string } | null>(null);

  function showSaved(next: PictureCardsReport) {
    setReport(next);
    setDraft({ mode: next.settings.mode, kinds: next.settings.kinds });
  }
  async function load() {
    setReading(true);
    setProblem("");
    try {
      const next = await fetchPictureCards(ownerKey);
      // Never unlock on a reading older than one this page has already seen.
      if (unconfirmed && ownerPanelReadingIsBehind(next.settings.updatedAt, unconfirmed.seenAt)) {
        setProblem(OWNER_PANEL_BEHIND);
        return;
      }
      showSaved(next);
      if (unconfirmed) {
        setStatus(samePictureCardChoices(next.settings, unconfirmed.sent) ? OWNER_PANEL_SAVED_ON_CHECK : OWNER_PANEL_SAVE_NOT_SHOWN);
        setUnconfirmed(null);
      }
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Could not load picture cards.");
    } finally {
      setReading(false);
    }
  }
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey]);
  useEffect(() => () => (preview ? URL.revokeObjectURL(preview.url) : undefined), [preview]);

  const dirty = report ? !samePictureCardChoices(report.settings, draft) : false;

  async function save() {
    if (!report) return;
    if (draft.mode === "on" && report.settings.mode !== "on" && !confirmOn) {
      setConfirmOn(true);
      return;
    }
    setConfirmOn(false);
    setBusy(true);
    setStatus("Saving…");
    const sent = draft;
    let result: OwnerPanelSave<PictureCardsReport>;
    try {
      result = await savePictureCards(ownerKey, report.settings, sent, () => setStatus(OWNER_PANEL_CHECKING));
    } catch {
      result = { outcome: "unknown", message: OWNER_PANEL_SAVE_UNKNOWN };
    }
    // The switches only ever show what the server holds. A change it did not confirm is never left
    // on screen as a draft that one more tap would send again.
    if (result.outcome === "unknown") {
      setReport(null);
      setUnconfirmed({ sent, seenAt: report.settings.updatedAt });
    } else if (result.outcome === "saved" || result.outcome === "showing_saved") {
      showSaved(result.report);
    }
    setStatus(result.message);
    setBusy(false);
  }

  async function show(kind: PictureCardKind) {
    setBusy(true);
    try {
      setPreview({ kind, url: await fetchPictureCardPreview(ownerKey, kind) });
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Preview not available.");
    } finally {
      setBusy(false);
    }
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
    <section data-picture-cards className="space-y-4 rounded-xl border border-white/15 p-4">
      <div>
        <p className="text-base font-bold text-white">Personalised picture cards</p>
        <p className="text-xs text-white/65">
          Replaces the logo banner above your approved booking messages with a picture of that booking: date, time, towns, passengers, vehicle. Same wording and buttons. If a picture can’t be made in time, the banner goes as usual.
        </p>
      </div>

      {/* At the top: at the foot of the panel the owner saw only locked buttons (29 Dec 2026). */}
      {!report && reading ? <p role="status" data-panel-loading className="text-sm text-white/80">Loading your settings…</p> : null}
      {!report && !reading ? locked(false) : null}

      {/* Buttons, not radio inputs inside a disabled fieldset: on iPhone Safari a fieldset that starts
          disabled (while loading) can leave its radios untappable after it is enabled (owner, 20 Dec 2026). */}
      <div role="radiogroup" aria-label="Picture cards" className="grid gap-2 sm:grid-cols-3">
        {MODES.map((m) => {
          const selected = draft.mode === m.mode;
          return (
            <button
              key={m.mode}
              type="button"
              role="radio"
              aria-checked={selected}
              data-picture-card-mode={m.mode}
              disabled={!report || busy}
              onClick={() => {
                setConfirmOn(false);
                setDraft({ ...draft, mode: m.mode });
              }}
              className={`flex min-h-11 flex-col rounded-lg border p-3 text-left text-sm text-white disabled:opacity-60 ${selected ? "border-2 border-[#2FBF4A] bg-[#2FBF4A]/15" : "border-white/20"}`}
            >
              <span className="flex items-center gap-2 font-bold">
                <span
                  aria-hidden
                  className="inline-flex h-5 w-5 flex-none items-center justify-center rounded-full border-2"
                  style={{ borderColor: selected ? "#2FBF4A" : "#94A3B8", backgroundColor: selected ? "#2FBF4A" : "transparent" }}
                >
                  {selected ? <span className="h-2 w-2 rounded-full" style={{ backgroundColor: "#FFFFFF" }} /> : null}
                </span>
                {m.label}
              </span>
              <span className="mt-1 text-xs text-white/65">{m.help}</span>
            </button>
          );
        })}
      </div>
      {report && !report.ownerReady ? (
        <p className="rounded-lg border border-[#e0b44c] bg-[#fff4d6] px-3 py-2 text-xs font-semibold text-[#5c3d00]">
          Your verified owner mobile isn’t set on the server yet, so “Owner only” would reach nobody. Add it as the GitHub secret OWNER_APPROVAL_WHATSAPP; the next Worker deploy sets it.
        </p>
      ) : null}

      <ul className="divide-y divide-white/10">
        {(report?.kinds ?? []).map((k) => (
          <li key={k.kind} className="flex flex-wrap items-center gap-3 py-2 text-sm text-white">
            <label className="flex min-h-11 flex-1 items-center gap-2">
              <input
                type="checkbox"
                className="h-5 w-5 accent-[#2FBF4A]"
                disabled={busy}
                checked={draft.kinds[k.kind] !== false}
                onChange={(event) => setDraft({ ...draft, kinds: { ...draft.kinds, [k.kind]: event.target.checked } })}
              />
              <span>
                {k.label}
                {k.urgent ? <span className="block text-xs text-white/55">Driver update: banner after 3 seconds rather than wait</span> : null}
              </span>
            </label>
            <button type="button" disabled={busy} onClick={() => void show(k.kind)} className="min-h-11 rounded-lg border border-white/25 px-3 text-xs font-semibold text-white disabled:opacity-50">
              Preview
            </button>
          </li>
        ))}
      </ul>

      {preview ? (
        <figure className="space-y-1">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={preview.url} alt={`Picture card preview: ${report?.kinds.find((k) => k.kind === preview.kind)?.label ?? ""} (made-up booking)`} className="w-full max-w-[520px] rounded-lg" />
          <figcaption className="text-xs text-white/55">Made-up booking, for preview only.</figcaption>
        </figure>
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
