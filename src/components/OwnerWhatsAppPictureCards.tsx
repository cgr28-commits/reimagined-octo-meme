"use client";

/**
 * WhatsApp Message Centre → Personalised picture cards (owner, 20 Dec 2026).
 * Off by default. "Owner only" sends cards solely to the verified owner mobile. Turning them on
 * for customers takes a second tap. Saving never sends a message.
 */
import { useEffect, useState } from "react";
import type { PictureCardKind, PictureCardMode, PictureCardSettings } from "../../shared/whatsapp-picture-cards";
import { fetchPictureCardPreview, fetchPictureCards, savePictureCards, type PictureCardsReport } from "@/lib/whatsapp-picture-cards-api";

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
  const [draft, setDraft] = useState<Pick<PictureCardSettings, "mode" | "kinds">>({ mode: "off", kinds: {} });
  const [confirmOn, setConfirmOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [preview, setPreview] = useState<{ kind: PictureCardKind; url: string } | null>(null);

  async function load() {
    const next = await fetchPictureCards(ownerKey);
    setReport(next);
    setDraft({ mode: next.settings.mode, kinds: next.settings.kinds });
  }
  useEffect(() => {
    load().catch((error) => setStatus(error instanceof Error ? error.message : "Could not load picture cards."));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey]);
  useEffect(() => () => (preview ? URL.revokeObjectURL(preview.url) : undefined), [preview]);

  const dirty = report ? report.settings.mode !== draft.mode || JSON.stringify(report.settings.kinds) !== JSON.stringify(draft.kinds) : false;

  async function save() {
    if (draft.mode === "on" && report?.settings.mode !== "on" && !confirmOn) {
      setConfirmOn(true);
      return;
    }
    setConfirmOn(false);
    setBusy(true);
    try {
      setStatus(await savePictureCards(ownerKey, draft));
      await load();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not save.");
    } finally {
      setBusy(false);
    }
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

  return (
    <section data-picture-cards className="space-y-4 rounded-xl border border-white/15 p-4">
      <div>
        <p className="text-base font-bold text-white">Personalised picture cards</p>
        <p className="text-xs text-white/65">
          Replaces the logo banner above your approved booking messages with a picture of that booking: date, time, towns, passengers, vehicle. Same wording and buttons. If a picture can’t be made in time, the banner goes as usual.
        </p>
      </div>

      <fieldset className="grid gap-2 sm:grid-cols-3" disabled={!report || busy}>
        <legend className="sr-only">Picture cards</legend>
        {MODES.map((m) => (
          <label key={m.mode} className={`flex min-h-11 cursor-pointer flex-col rounded-lg border p-3 text-sm text-white ${draft.mode === m.mode ? "border-[#2FBF4A] bg-[#2FBF4A]/15" : "border-white/20"}`}>
            <span className="flex items-center gap-2 font-bold">
              <input type="radio" name="picture-card-mode" className="h-5 w-5 accent-[#2FBF4A]" checked={draft.mode === m.mode} onChange={() => { setConfirmOn(false); setDraft({ ...draft, mode: m.mode }); }} />
              {m.label}
            </span>
            <span className="mt-1 text-xs text-white/65">{m.help}</span>
          </label>
        ))}
      </fieldset>
      {report && !report.ownerReady ? <p className="rounded-lg border border-[#e0b44c] bg-[#fff4d6] px-3 py-2 text-xs font-semibold text-[#5c3d00]">Your verified owner mobile isn’t set on the server, so “Owner only” reaches nobody.</p> : null}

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

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={!report || busy || !dirty} onClick={() => void save()} className="min-h-11 rounded-lg bg-[#2FBF4A] px-4 text-sm font-bold text-[#071C38] disabled:opacity-50">
          {confirmOn ? "Tap again to turn on for customers" : "Save"}
        </button>
        {dirty ? <span className="text-xs text-white/65">Not saved yet</span> : null}
      </div>
      {status ? <p role="status" className="rounded-lg bg-white/10 px-3 py-2 text-sm text-white">{status}</p> : null}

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
