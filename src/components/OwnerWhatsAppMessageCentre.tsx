"use client";

/**
 * WhatsApp Message Centre (owner dashboard). First section: "Save our details" (owner, 20 Dec 2026).
 * Everything starts switched off. The customer's full number never reaches this page.
 */
import { useEffect, useState } from "react";
import {
  DEFAULT_SAVE_OUR_DETAILS_SETTINGS,
  SAVE_OUR_DETAILS_DEFAULT_TEXT,
  SAVE_OUR_DETAILS_BUTTON,
  SAVE_OUR_DETAILS_HEADING,
  SAVE_OUR_DETAILS_TEXT_MAX,
  ukDisplayNumber,
  type SaveOurDetailsSettings,
} from "../../shared/save-our-details";
import {
  fetchSaveOurDetails,
  resendSaveOurDetails,
  saveSaveOurDetails,
  sendSaveOurDetailsTest,
  type SaveOurDetailsHistoryRow,
  type SaveOurDetailsReport,
} from "@/lib/whatsapp-centre-api";
import { CentreCosts, CentreHistory, CentreMessages, CentreSafety } from "@/components/OwnerWhatsAppCentreSections";
import { fetchCentreOverview, type CentreOverview } from "@/lib/whatsapp-message-centre-api";

type CentreTab = "messages" | "history" | "costs" | "safety";
const TABS: { id: CentreTab; label: string }[] = [
  { id: "messages", label: "Messages" },
  { id: "history", label: "History" },
  { id: "costs", label: "Costs" },
  { id: "safety", label: "Safety" },
];
import { OwnerFareExplanation } from "@/components/OwnerFareExplanation";
import { OwnerPriceOffer } from "@/components/OwnerPriceOffer";
import { OwnerWhatsAppPictureCards } from "@/components/OwnerWhatsAppPictureCards";


const STATUS: Record<SaveOurDetailsHistoryRow["status"], { label: string; tone: string }> = {
  waiting: { label: "Waiting for 24-hour window", tone: "bg-white/10 text-white/80" },
  sent: { label: "Sent", tone: "bg-[#2FBF4A] text-[#071C38]" },
  sent_button: { label: "Sent (button)", tone: "bg-[#2FBF4A] text-[#071C38]" },
  failed: { label: "Failed", tone: "bg-[#ffd9d6] text-[#7a1410]" },
  not_sent: { label: "Not sent", tone: "bg-white/10 text-white/70" },
};

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
}

/** WhatsApp-style text: *bold* only. */
function WhatsAppText({ text }: { text: string }) {
  return (
    <>
      {text.split("\n").map((line, i) => (
        <span key={i} className="block min-h-[1em]">
          {line.split(/(\*[^*]+\*)/g).map((part, j) => (part.startsWith("*") && part.endsWith("*") && part.length > 2 ? <b key={j}>{part.slice(1, -1)}</b> : <span key={j}>{part}</span>))}
        </span>
      ))}
    </>
  );
}

function Preview({ settings, contact }: { settings: SaveOurDetailsSettings; contact: SaveOurDetailsReport["contact"] }) {
  return (
    <div data-save-details-preview className="rounded-2xl bg-[#efe7de] p-3 text-[#111b21]">
      <div className="max-w-[340px] rounded-lg rounded-tl-none bg-white p-1 shadow">
        {/* The same navy-and-emerald brand banner as the WhatsApp quotation's fallback header. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/whatsapp/header.jpg" alt="My Airport Taxi NI banner" className="block w-full rounded-md" />
        <div className="px-2 pb-1 pt-2 text-[15px] leading-snug">
          <WhatsAppText text={`*${SAVE_OUR_DETAILS_HEADING}*\n\n${settings.text}`} />
        </div>
      </div>
      <div className="mt-2 max-w-[340px] rounded-lg bg-white shadow">
        <div className="flex items-center gap-3 p-3">
          <span className="flex h-11 w-11 flex-none items-center justify-center rounded-full bg-[#071C38] text-sm font-bold text-[#2FBF4A]">MAT</span>
          <div className="min-w-0">
            <p className="truncate text-[15px] font-semibold">{contact?.name || "My Airport Taxi NI"}</p>
            <p className="truncate text-xs text-[#667781]">{contact?.title}</p>
          </div>
        </div>
        <div className="grid grid-cols-2 border-t border-[#e9edef] text-center text-[15px] font-semibold text-[#027eb5]">
          <span className="py-2.5">Message</span>
          <span className="border-l border-[#e9edef] py-2.5">Save contact</span>
        </div>
      </div>
      {contact ? (
        <dl data-save-details-card-fields className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs text-[#3b4a54]">
          <dt className="font-semibold">Business line</dt><dd>{ukDisplayNumber(contact.businessLine)}</dd>
          <dt className="font-semibold">WhatsApp</dt><dd>{ukDisplayNumber(contact.whatsApp)}</dd>
          <dt className="font-semibold">Email</dt><dd className="break-all">{contact.email}</dd>
          <dt className="font-semibold">Website</dt><dd className="break-all">{contact.website.replace(/^https?:\/\//, "")}</dd>
        </dl>
      ) : null}
      <p className="mt-2 text-xs text-[#3b4a54]">
        Card details come from your TAP contact card. WhatsApp contact cards can’t carry a logo: once saved, customers see your WhatsApp profile picture. If WhatsApp refuses the card, a “{SAVE_OUR_DETAILS_BUTTON}” button opens your TAP contact card (logo included) instead.
      </p>
    </div>
  );
}

export default function OwnerWhatsAppMessageCentre({ ownerKey }: { ownerKey: string }) {
  const [report, setReport] = useState<SaveOurDetailsReport | null>(null);
  const [settings, setSettings] = useState<SaveOurDetailsSettings>({ ...DEFAULT_SAVE_OUR_DETAILS_SETTINGS });
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  /** A resend messages a real customer: the first tap asks, the second sends. */
  const [confirmId, setConfirmId] = useState("");
  const [tab, setTab] = useState<CentreTab>("messages");
  const [overview, setOverview] = useState<CentreOverview | null>(null);
  const [overviewError, setOverviewError] = useState("");

  async function loadOverview() {
    try {
      setOverview(await fetchCentreOverview(ownerKey));
      setOverviewError("");
    } catch (error) {
      setOverviewError(error instanceof Error ? error.message : "Could not load the message list.");
    }
  }
  useEffect(() => {
    void loadOverview();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey]);
  const labels = Object.fromEntries((overview?.messages ?? []).map((m) => [m.name, m.label]));

  async function load() {
    try {
      const next = await fetchSaveOurDetails(ownerKey);
      setReport(next);
      setSettings(next.settings);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not load.");
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey]);

  async function run(action: () => Promise<string>) {
    if (busy) return;
    setBusy(true);
    setStatus("");
    try {
      setStatus(await action());
      await load();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  }

  const tooLong = settings.text.length > SAVE_OUR_DETAILS_TEXT_MAX;
  const dirty = report ? report.settings.enabled !== settings.enabled || report.settings.text !== settings.text : false;

  return (
    <section data-owner-whatsapp-centre className="space-y-4">
      <header className="space-y-1">
        <h2 className="text-lg font-bold text-white">WhatsApp Message Centre</h2>
        <p className="text-sm text-white/65">Every automatic WhatsApp message: its switch, its wording, how it’s doing and what it costs.</p>
        {overview ? (
          <p>
            <span
              className="inline-block rounded-full px-3 py-1 text-xs font-bold"
              style={overview.settings.emergencyStop.on ? { backgroundColor: "#B91C1C", color: "#FFFFFF", WebkitTextFillColor: "#FFFFFF" } : { backgroundColor: "#2FBF4A", color: "#071C38", WebkitTextFillColor: "#071C38" }}
            >
              {overview.settings.emergencyStop.on ? "Emergency stop ON: automatic messages are not being sent" : "Automatic messages running"}
            </span>
          </p>
        ) : null}
      </header>

      <div role="tablist" aria-label="WhatsApp Message Centre" className="flex gap-1 overflow-x-auto rounded-xl bg-white/5 p-1">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            type="button"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`min-h-11 flex-1 whitespace-nowrap rounded-lg px-3 text-sm font-bold ${tab === t.id ? "bg-[#2FBF4A] text-[#071C38]" : "text-white"}`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {overviewError ? <p role="alert" className="rounded-xl bg-[#B91C1C] px-3 py-2 text-sm font-semibold text-white">{overviewError}</p> : null}
      {tab === "messages" && overview ? <CentreMessages ownerKey={ownerKey} overview={overview} reload={loadOverview} /> : null}
      {tab === "history" ? <CentreHistory ownerKey={ownerKey} labels={labels} /> : null}
      {tab === "costs" && overview ? <CentreCosts ownerKey={ownerKey} overview={overview} labels={labels} reload={loadOverview} /> : null}
      {tab === "safety" && overview ? <CentreSafety ownerKey={ownerKey} overview={overview} reload={loadOverview} /> : null}
      {tab !== "messages" ? null : (
      <>
      <OwnerWhatsAppPictureCards ownerKey={ownerKey} />
      <OwnerFareExplanation ownerKey={ownerKey} />
      <OwnerPriceOffer ownerKey={ownerKey} />

      <form
        data-save-details
        className="space-y-4 rounded-xl border border-white/15 p-4"
        onSubmit={(event) => {
          event.preventDefault();
          void run(async () => {
            await saveSaveOurDetails(ownerKey, settings);
            return settings.enabled ? "Saved. Save our details is ON." : "Saved. Save our details is OFF.";
          });
        }}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-base font-bold text-white">Save our details</p>
            <p className="text-xs text-white/65">
              Once per customer, after their first confirmed booking. Sent only inside WhatsApp’s 24-hour window, a few minutes after the booking confirmation.
            </p>
          </div>
          <label className="flex min-h-11 flex-none items-center gap-2 text-sm font-semibold text-white">
            <input
              id="save-details-enabled"
              type="checkbox"
              className="h-5 w-5 accent-[#2FBF4A]"
              checked={settings.enabled}
              disabled={!report}
              onChange={(event) => setSettings({ ...settings, enabled: event.target.checked })}
            />
            {settings.enabled ? "ON" : "OFF"}
          </label>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <label className="block space-y-1 text-sm text-white">
            <span>Introductory wording (under “{SAVE_OUR_DETAILS_HEADING}”)</span>
            <textarea
              id="save-details-text"
              rows={5}
              value={settings.text}
              onChange={(event) => setSettings({ ...settings, text: event.target.value })}
              className="w-full rounded-lg border border-white/20 bg-[#071c38] p-3 text-base text-white"
            />
            <span className={`text-xs ${tooLong ? "text-[#ffb4ad]" : "text-white/55"}`}>
              {settings.text.length} / {SAVE_OUR_DETAILS_TEXT_MAX}
            </span>
          </label>
          <div className="space-y-1">
            <p className="text-sm text-white">Preview (as on the customer’s phone)</p>
            <Preview settings={settings} contact={report?.contact ?? null} />
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={!report || busy || !dirty || tooLong || !settings.text.trim()} className="min-h-11 rounded-lg bg-[#2FBF4A] px-4 text-sm font-bold text-[#071C38] disabled:opacity-50">
            Save
          </button>
          <button
            type="button"
            disabled={!report || busy || settings.text === SAVE_OUR_DETAILS_DEFAULT_TEXT}
            onClick={() => setSettings({ ...settings, text: SAVE_OUR_DETAILS_DEFAULT_TEXT })}
            className="min-h-11 rounded-lg border border-white/25 px-4 text-sm font-semibold text-white disabled:opacity-50"
          >
            Restore default wording
          </button>
          {dirty ? <span className="self-center text-xs text-white/65">Preview shows the change; not saved yet</span> : null}
        </div>

        <div className="space-y-2 border-t border-white/10 pt-4">
          <p className="text-sm font-bold text-white">Send test to owner</p>
          <p className="text-xs text-white/65">
            Goes only to your verified owner mobile{report?.ownerTest.phone ? ` (${report.ownerTest.phone})` : ""}, never to a typed number. Message @belfasttaxi from that phone first (WhatsApp only allows it inside the 24-hour window). Uses the wording saved above, even while switched off.
          </p>
          {report && !report.ownerTest.ready ? (
            <p className="rounded-lg border border-[#e0b44c] bg-[#fff4d6] px-3 py-2 text-xs font-semibold text-[#5c3d00]">Your verified owner mobile isn’t set on the server, so tests are unavailable.</p>
          ) : null}
          <button
            type="button"
            disabled={busy || !report?.whatsAppConnected || !report?.ownerTest.ready}
            onClick={() => void run(() => sendSaveOurDetailsTest(ownerKey))}
            className="min-h-11 rounded-lg border border-[#2FBF4A] px-4 text-sm font-bold text-white disabled:opacity-50"
          >
            Send test to my phone
          </button>
        </div>

        {status ? <p role="status" className="rounded-lg bg-white/10 px-3 py-2 text-sm text-white">{status}</p> : null}
      </form>

      <div data-save-details-history className="space-y-3 rounded-xl border border-white/15 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <p className="mr-auto text-base font-bold text-white">Delivery history</p>
          <span className="rounded-full bg-[#2FBF4A] px-3 py-1 text-xs font-bold text-[#071C38]">Sent {report?.totals.sent ?? 0}</span>
          <span className="rounded-full bg-[#ffd9d6] px-3 py-1 text-xs font-bold text-[#7a1410]">Failed {report?.totals.failed ?? 0}</span>
          <span className="rounded-full bg-white/10 px-3 py-1 text-xs font-bold text-white">Waiting {report?.waiting ?? 0}</span>
        </div>
        {!report?.history.length ? (
          <p className="text-sm text-white/65">Nothing sent yet.</p>
        ) : (
          <ul className="divide-y divide-white/10">
            {report.history.map((row) => (
              <li key={row.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-3 text-sm text-white">
                <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${STATUS[row.status]?.tone ?? ""}`}>{STATUS[row.status]?.label ?? row.status}</span>
                <span className="font-semibold">{row.test ? "Test" : row.firstName || "Customer"} {row.phone}</span>
                {row.reference ? <span className="text-white/65">{row.reference}</span> : null}
                {row.manual ? <span className="text-white/65">Manual resend</span> : null}
                <span className="ml-auto text-xs text-white/55">{when(row.at)}</span>
                {row.detail ? <p className="w-full text-xs text-white/60">{row.detail}</p> : null}
                {!row.test && row.status !== "waiting" ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (confirmId !== row.id) {
                        setConfirmId(row.id);
                        return;
                      }
                      setConfirmId("");
                      void run(() => resendSaveOurDetails(ownerKey, row.id));
                    }}
                    className="min-h-11 rounded-lg border border-white/25 px-3 text-xs font-semibold text-white disabled:opacity-50"
                  >
                    {confirmId === row.id ? "Tap again to resend to this customer" : "Resend"}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>
      </>
      )}
    </section>
  );
}
