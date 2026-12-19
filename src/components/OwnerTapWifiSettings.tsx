"use client";

import { useEffect, useState } from "react";
import {
  DEFAULT_TAP_WIFI_OWNER,
  TAP_WIFI_INVITE_BODY,
  TAP_WIFI_INVITE_BUTTON,
  TAP_WIFI_INVITE_HEADER,
  TAP_WIFI_MAX_DELAY_MINUTES,
  TAP_WIFI_MIN_DELAY_MINUTES,
  parseTapWifiOwnerSettings,
  type TapWifiOwnerSettings,
} from "../../shared/tap-wifi";
import { GUEST_WIFI_EMAIL_CHARGING_TEXT, GUEST_WIFI_EMAIL_CHARGING_TITLE } from "../../shared/tap-wifi-email";
import { fetchOwnerTapWifi, saveOwnerTapWifi, sendOwnerTapWifiTestEmail, submitOwnerTapWifiTemplate, type TapWifiInviteReportRow } from "@/lib/tap-api";
import { fetchDriverVehicleProfiles } from "@/lib/tracking-api";

type Profile = { profileKey: string; displayName: string };

const TEMPLATE_LABELS: Record<string, string> = {
  approved: "Approved by Meta",
  pending: "Waiting for Meta approval",
  rejected: "Rejected by Meta",
  not_submitted: "Not submitted to Meta yet (needs your approval)",
  whatsapp_not_configured: "Business WhatsApp not connected",
};

const STATUS_LABELS: Record<TapWifiInviteReportRow["status"], string> = {
  scheduled: "Scheduled",
  sending: "Sending — check before resending",
  queued: "Queued in the Email Centre",
  sent: "Sent",
  skipped: "Not sent",
  failed: "Failed",
};

function timeLabel(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
}

export default function OwnerTapWifiSettings({ ownerKey }: { ownerKey: string }) {
  const [settings, setSettings] = useState<TapWifiOwnerSettings>(structuredClone(DEFAULT_TAP_WIFI_OWNER));
  const [invites, setInvites] = useState<TapWifiInviteReportRow[]>([]);
  const [templateStatus, setTemplateStatus] = useState("");
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setReady(false);
    setStatus("");
    void fetchOwnerTapWifi(ownerKey).then((value) => {
      if (cancelled) return;
      setSettings(value.wifi);
      setInvites(value.invites);
      setTemplateStatus(value.templateStatus);
      setReady(true);
    }).catch(() => { if (!cancelled) setStatus("Could not load guest Wi-Fi settings. Reopen this panel to retry."); });
    void fetchDriverVehicleProfiles(ownerKey).then((list) => { if (!cancelled) setProfiles(list); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [ownerKey]);

  const eligibleKey = settings.invite.eligibleDrivers[0]?.profileKey ?? "";
  const eligibleChoices = profiles.some((p) => p.profileKey === eligibleKey) || !eligibleKey
    ? profiles
    : [...profiles, { profileKey: eligibleKey, displayName: settings.invite.eligibleDrivers[0]?.label ?? eligibleKey }];

  function setInvite(patch: Partial<TapWifiOwnerSettings["invite"]>) {
    setSettings((current) => ({ ...current, invite: { ...current.invite, ...patch } }));
  }

  async function save() {
    if (!ready || saving) return;
    if (!parseTapWifiOwnerSettings(settings)) {
      setStatus(
        settings.invite.enabled && !eligibleKey
          ? "Choose the eligible driver before switching the WhatsApp invitation on."
          : `Enter a network name of up to 32 bytes, an 8–63 character hotspot password and a delay of ${TAP_WIFI_MIN_DELAY_MINUTES}–${TAP_WIFI_MAX_DELAY_MINUTES} minutes.`,
      );
      return;
    }
    setSaving(true);
    setStatus("");
    try {
      const saved = await saveOwnerTapWifi(ownerKey, settings);
      setSettings(saved.wifi);
      setInvites(saved.invites);
      setTemplateStatus(saved.templateStatus);
      setStatus("Guest Wi-Fi settings saved. These do not change your phone’s hotspot settings.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not save guest Wi-Fi settings. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  async function sendTestEmail() {
    if (submitting) return;
    setSubmitting(true);
    try {
      const result = await sendOwnerTapWifiTestEmail(ownerKey);
      setStatus(
        result.ok
          ? `Test email sent to ${result.to} (${result.status}). It is marked Test in the Email Centre. No customer was emailed.`
          : `Test email not sent (${result.status}${result.error ? `: ${result.error}` : ""}).`,
      );
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not send the test email.");
    } finally {
      setSubmitting(false);
    }
  }

  async function submitTemplate() {
    if (submitting) return;
    setSubmitting(true);
    try {
      const result = await submitOwnerTapWifiTemplate(ownerKey);
      setTemplateStatus(result.status);
      setStatus(result.ok ? "Template sent to Meta for review. This does not switch the invitation on." : result.detail);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not submit the template.");
    } finally {
      setSubmitting(false);
    }
  }

  const inputClass = "min-h-11 w-full rounded-lg border border-white/20 bg-[#071c38] px-3 text-base text-white";
  const sectionClass = "space-y-3 border-t border-white/10 pt-4";

  return (
    <form data-owner-tap-wifi className="mt-4 space-y-4 rounded-xl border border-white/15 p-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="space-y-1">
        <p className="text-sm font-bold text-white">Complimentary Guest Wi-Fi</p>
        <p className="text-xs text-white/65">Everything here starts switched off. Nothing changes your phone’s hotspot itself.</p>
      </div>
      <fieldset disabled={!ready || saving} className="space-y-4 disabled:opacity-60">
        <div className="space-y-3" data-owner-tap-wifi-public>
          <label className="flex items-start gap-2 text-sm text-white">
            <input type="checkbox" className="mt-1" checked={settings.enabled} onChange={(event) => setSettings({ ...settings, enabled: event.target.checked })} />
            <span>Show guest Wi-Fi on the TAP page</span>
          </label>
          <p data-tap-wifi-public-warning className="rounded-lg border border-[#e0b44c] bg-[#fff4d6] px-3 py-2 text-xs font-semibold text-[#5c3d00]">
            When this is on, the network name and password are public: anyone who opens the TAP page can see them. Use a guest-only password, never one you use elsewhere.
          </p>
          <label className="block space-y-1 text-sm text-white">
            <span>Network name</span>
            <input type="text" autoComplete="off" value={settings.ssid} onChange={(event) => setSettings({ ...settings, ssid: event.target.value })} className={inputClass} />
          </label>
          <label className="block space-y-1 text-sm text-white">
            <span>Hotspot password</span>
            <input type="password" autoComplete="new-password" value={settings.password} onChange={(event) => setSettings({ ...settings, password: event.target.value })} className={inputClass} />
          </label>
        </div>

        <div className={sectionClass} data-owner-tap-wifi-invite>
          <p className="text-sm font-bold text-white">Automatic Wi-Fi invitation</p>
          <label className="flex items-start gap-2 text-sm text-white">
            <input type="checkbox" className="mt-1" checked={settings.invite.enabled} onChange={(event) => setInvite({ enabled: event.target.checked })} />
            <span>Send the Wi-Fi invitation after Customer collected</span>
          </label>
          {settings.invite.enabled && !settings.enabled ? (
            <p data-tap-wifi-master-off className="rounded-lg border border-[#e0b44c] bg-[#fff4d6] px-3 py-2 text-xs font-semibold text-[#5c3d00]">
              Guest Wi-Fi is switched off above, so no invitations will be scheduled or sent.
            </p>
          ) : null}
          <fieldset className="space-y-2" data-tap-wifi-channel>
            <legend className="text-sm text-white">Send it by</legend>
            <label className="flex items-start gap-2 text-sm text-white">
              <input type="radio" name="tap-wifi-channel" className="mt-1" checked={settings.invite.channel === "email"} onChange={() => setInvite({ channel: "email" })} />
              <span>Email (recommended) — a service email about their current journey, through the Email Centre</span>
            </label>
            <label className="flex items-start gap-2 text-sm text-white">
              <input type="radio" name="tap-wifi-channel" className="mt-1" checked={settings.invite.channel === "whatsapp"} onChange={() => setInvite({ channel: "whatsapp" })} />
              <span>WhatsApp — only once customers’ WhatsApp opt-in is recorded</span>
            </label>
          </fieldset>
          <label className="block space-y-1 text-sm text-white">
            <span>Eligible driver (you only, for now)</span>
            <select
              value={eligibleKey}
              onChange={(event) => {
                const picked = eligibleChoices.find((p) => p.profileKey === event.target.value);
                setInvite({ eligibleDrivers: picked ? [{ profileKey: picked.profileKey, label: picked.displayName }] : [] });
              }}
              className={inputClass}
            >
              <option value="">No driver</option>
              {eligibleChoices.map((p) => <option key={p.profileKey} value={p.profileKey}>{p.displayName}</option>)}
            </select>
          </label>
          <p className="text-xs text-white/60">Choose the driver profile you assign your own jobs to. Matched by its permanent profile ID, not the name. Other drivers never get the invitation or the Customer collected button. Customers who have sent STOP, unsubscribe or opt out to our WhatsApp are never sent a WhatsApp invitation.</p>
          <label className="block space-y-1 text-sm text-white">
            <span>Send after (minutes)</span>
            <input
              type="number"
              inputMode="numeric"
              min={TAP_WIFI_MIN_DELAY_MINUTES}
              max={TAP_WIFI_MAX_DELAY_MINUTES}
              value={settings.invite.delayMinutes}
              onChange={(event) => setInvite({ delayMinutes: Math.round(Number(event.target.value)) })}
              className={inputClass}
            />
          </label>
          <p className="text-xs text-white/60">Sent by the 5-minute schedule, so it arrives up to 5 minutes after this. It is checked again just before sending and skipped if the job was completed, cancelled or given to another driver.</p>
          {settings.invite.channel === "whatsapp" ? (<>
          <p className="text-xs text-white/80">
            WhatsApp template: <span className="font-semibold">{TEMPLATE_LABELS[templateStatus] ?? (templateStatus || "Unknown")}</span>
          </p>
          {templateStatus === "not_submitted" ? (
            <button
              type="button"
              data-tap-wifi-submit-template
              disabled={submitting}
              onClick={() => void submitTemplate()}
              className="min-h-11 w-full rounded-xl border border-white/25 px-3 text-sm font-semibold text-white disabled:opacity-60"
            >
              {submitting ? "Submitting…" : "Submit template to Meta for approval"}
            </button>
          ) : null}
          </>) : (
            <>
              <p className="text-xs text-white/60">Email: needs the customer’s email address on the booking, and goes through the Email Centre like every other customer email.</p>
              <button
                type="button"
                data-tap-wifi-test-email
                disabled={submitting}
                onClick={() => void sendTestEmail()}
                className="min-h-11 w-full rounded-xl border border-white/25 px-3 text-sm font-semibold text-white disabled:opacity-60"
              >
                {submitting ? "Sending…" : "Send a test email to bookings@myairporttaxini.co.uk"}
              </button>
            </>
          )}
          <details className="rounded-lg border border-white/10 px-3 py-2 text-xs text-white/75">
            <summary className="cursor-pointer font-semibold text-white">{settings.invite.channel === "email" ? "Email the customer receives" : "Message the customer receives"}</summary>
            <p className="mt-2 font-semibold">{TAP_WIFI_INVITE_HEADER}</p>
            <p className="mt-2 whitespace-pre-line">{TAP_WIFI_INVITE_BODY}</p>
            <p className="mt-2">[Button: {TAP_WIFI_INVITE_BUTTON}]</p>
            {settings.invite.channel === "email" && (
              <>
                <p className="mt-2 font-semibold">{GUEST_WIFI_EMAIL_CHARGING_TITLE}</p>
                <p className="mt-1">{GUEST_WIFI_EMAIL_CHARGING_TEXT}</p>
              </>
            )}
          </details>
        </div>

        <div className={sectionClass} data-owner-tap-wifi-shortcut>
          <p className="text-sm font-bold text-white">iPhone hotspot shortcut (optional)</p>
          <label className="flex items-start gap-2 text-sm text-white">
            <input type="checkbox" className="mt-1" checked={settings.shortcut.enabled} onChange={(event) => setSettings({ ...settings, shortcut: { ...settings.shortcut, enabled: event.target.checked } })} />
            <span>After Customer collected is saved on my iPhone, run my Shortcut</span>
          </label>
          <label className="block space-y-1 text-sm text-white">
            <span>Shortcut name</span>
            <input type="text" autoComplete="off" value={settings.shortcut.name} onChange={(event) => setSettings({ ...settings, shortcut: { ...settings.shortcut, name: event.target.value } })} className={inputClass} />
          </label>
          <p className="text-xs text-white/60">Only on your own jobs. iOS may ask to open Shortcuts each time. The website cannot switch the hotspot or keep it visible.</p>
        </div>

        <button type="submit" className="min-h-11 w-full rounded-xl bg-[#2fbf4a] px-3 font-bold text-[#071c38]">{saving ? "Saving…" : "Save Wi-Fi settings"}</button>
      </fieldset>
      <p className="text-xs text-white/70" role="status">{status || (!ready ? "Loading Wi-Fi settings…" : "")}</p>

      <div className={sectionClass} data-owner-tap-wifi-report>
        <p className="text-sm font-bold text-white">Recent invitations</p>
        {invites.length === 0 ? (
          <p className="text-xs text-white/60">None yet.</p>
        ) : (
          <ul className="space-y-2">
            {invites.map((row) => (
              <li key={`${row.reference}-${row.leg}-${row.updatedAt}`} className="rounded-lg border border-white/10 px-3 py-2 text-xs text-white/80">
                <p className="font-semibold text-white">
                  {row.reference} · {row.leg === "return" ? "Return" : "Outbound"} · {row.channel === "email" ? "Email" : "WhatsApp"} — {STATUS_LABELS[row.status] ?? row.status}
                </p>
                <p>Collected {timeLabel(row.collectedAt)} · {row.status === "scheduled" ? `due ${timeLabel(row.dueAt)}` : `updated ${timeLabel(row.updatedAt)}`}</p>
                {row.reasonLabel ? <p>{row.reasonLabel}</p> : null}
                {row.error ? <p className="mt-1 inline-block rounded bg-[#fff4d6] px-2 py-0.5 text-[#5c3d00]">{row.error}</p> : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </form>
  );
}
