"use client";

/**
 * Owner Dashboard → Accommodation Partners.
 * Review applications, confirm the property's address, check the partner's website for our link, switch each guest link
 * on or off, and see the quotations, bookings, discounts and revenue that came through it.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ownerPartnersApi, type OwnerPartner, type OwnerPartnerState } from "@/lib/accommodation-partners-api";
import { ACCOMMODATION_TYPES, PARTNER_SITE, type PartnerStatus } from "../../shared/accommodation-partners";
import { formatUkDate } from "../../shared/uk-time";

const STATUS: Record<PartnerStatus, { label: string; style: string }> = {
  applied: { label: "New application", style: "bg-[#fcd34d] !text-[#071c38]" },
  approved: { label: "Approved, link off", style: "bg-[#7dd3fc] !text-[#071c38]" },
  active: { label: "Link active", style: "bg-[#2fbf4a] !text-[#071c38]" },
  suspended: { label: "Link suspended", style: "bg-[#fdba74] !text-[#071c38]" },
  revoked: { label: "Link revoked", style: "bg-[#fca5a5] !text-[#071c38]" },
  declined: { label: "Declined", style: "bg-[#cbd5e1] !text-[#071c38]" },
};
const money = (n: number) => `£${n.toLocaleString("en-GB", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
const day = (iso: string) => formatUkDate(iso.slice(0, 10));
const CARD = "rounded-2xl border border-white/10 bg-white/5 p-4 sm:p-5";
const BTN = "inline-flex min-h-11 items-center justify-center rounded-xl border border-white/20 px-4 text-sm font-semibold text-white disabled:opacity-50";
const GO = "btn-primary inline-flex min-h-11 items-center justify-center rounded-xl px-5 text-sm disabled:opacity-50";
const STOP = "inline-flex min-h-11 items-center justify-center rounded-xl border border-[#f87171] px-4 text-sm font-semibold text-white disabled:opacity-50";
const INPUT = "mt-1 block w-full rounded-lg border border-white/15 bg-white px-3 py-2.5 text-base font-semibold text-[#071c38] focus:outline-none focus:ring-2 focus:ring-emerald";

function Tile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl border border-white/10 bg-white/5 px-3 py-2.5">
      <p className="text-xs font-semibold text-white/60">{label}</p>
      <p className="mt-0.5 text-xl font-bold tabular-nums text-white">{value}</p>
      {hint ? <p className="text-xs text-white/60">{hint}</p> : null}
    </div>
  );
}

/** What to send an approved partner. The owner copies it into his own email; nothing is sent from here. */
function partnerMessage(p: OwnerPartner): string {
  return `Hello ${p.contactName},

Thank you for joining the My Airport Taxi NI Accommodation Partner Programme. Please add these two links to your website, somewhere your guests will see them:

1. Our website: ${PARTNER_SITE}
2. Your guest booking link: ${p.link}

Suggested wording: "Save 10% on private airport transfers to or from ${p.businessName}. Book with our partner, My Airport Taxi NI."

If you manage your own web pages, you can paste this in:

<p>Save 10% on private airport transfers to or from ${p.businessName} with our partner, <a href="${PARTNER_SITE}/" rel="nofollow">My Airport Taxi NI</a>. <a href="${p.link}" rel="nofollow">Book your guest transfer</a></p>

The guest link will show your guests the discount once we've checked your website and switched it on. Reply to this email when the links are in place.

Kind regards,
My Airport Taxi NI`;
}

function Step({ done, title, children }: { done: boolean; title: string; children: ReactNode }) {
  return (
    <li className="border-t border-white/10 pt-4">
      <p className="flex items-center gap-2 font-semibold text-white">
        <span aria-hidden="true" className={`inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold ${done ? "bg-[#2fbf4a] !text-[#071c38]" : "border border-white/40 text-white"}`}>{done ? "✓" : ""}</span>
        {title}<span className="sr-only">{done ? " (done)" : " (to do)"}</span>
      </p>
      <div className="mt-2 text-sm text-white/80">{children}</div>
    </li>
  );
}

export default function OwnerAccommodationPartnersPanel({ ownerKey }: { ownerKey: string }) {
  const api = useMemo(() => ownerPartnersApi(ownerKey), [ownerKey]);
  const [data, setData] = useState<OwnerPartnerState | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api.load());
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the partners.");
    }
  }, [api]);
  useEffect(() => { void load(); }, [load]);

  async function run(work: () => Promise<unknown>, done: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await work();
      setNotice(done);
    } catch (e) {
      setError(e instanceof Error ? e.message : "That didn’t work. Nothing was changed.");
    }
    await load();
    setBusy(false);
  }

  const open = data?.partners.find((p) => p.id === openId) ?? null;
  const all = Object.values(data?.totals ?? {}).reduce((t, x) => ({ quotations: t.quotations + x.quotations, bookings: t.bookings + x.bookings, discountsGbp: t.discountsGbp + x.discountsGbp, revenueGbp: t.revenueGbp + x.revenueGbp }), { quotations: 0, bookings: 0, discountsGbp: 0, revenueGbp: 0 });
  const messages = (
    <div aria-live="polite">
      {error ? <p role="alert" className="mt-3 rounded-xl bg-[#fef3f2] px-3 py-2 text-sm font-semibold !text-[#b42318]">{error}</p> : null}
      {notice ? <p className="mt-3 rounded-xl bg-[#e7f6ea] px-3 py-2 text-sm font-semibold !text-[#18700a]">{notice}</p> : null}
    </div>
  );

  if (!data) return <div className={CARD} data-owner-partners="loading"><p className="text-white">{error || "Loading partners…"}</p>{error ? <button type="button" className={`${BTN} mt-3`} onClick={() => void load()}>Try again</button> : null}</div>;
  if (open) return <PartnerDetail key={open.id} partner={open} data={data} api={api} busy={busy} run={run} messages={messages} onBack={() => { setOpenId(null); setNotice(""); setError(""); }} />;

  return (
    <div className="space-y-5" data-owner-partners="list">
      <section className={CARD}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold text-white">Accommodation Partners</h2>
          <button type="button" className={BTN} onClick={() => void load()}>Refresh</button>
        </div>
        {messages}
        <div className="mt-4 rounded-xl border border-white/15 p-4">
          <label className="flex cursor-pointer items-start gap-3">
            <input type="checkbox" className="mt-1 h-5 w-5 accent-[#2fbf4a]" checked={data.settings.discountsLive} disabled={busy} data-partner-master
              onChange={(e) => {
                const on = e.target.checked;
                if (on && !window.confirm("Switch guest discounts on? Every partner link marked active will start giving guests 10% off.")) return;
                void run(() => api.settings({ discountsLive: on }), on ? "Guest discounts are on." : "Guest discounts are off for every partner.");
              }} />
            <span><span className="block font-semibold text-white">Guest discounts {data.settings.discountsLive ? "are on" : "are off"}</span><span className="text-sm text-white/70">Master switch. While it’s off, no partner link gives a discount, whatever its own status.</span></span>
          </label>
          <label className="mt-4 flex cursor-pointer items-start gap-3">
            <input type="checkbox" className="mt-1 h-5 w-5 accent-[#2fbf4a]" checked={data.settings.useExcludedDates} disabled={busy}
              onChange={(e) => { const on = e.target.checked; void run(() => api.settings({ useExcludedDates: on }), on ? "Excluded dates apply to guest discounts." : "Guest discounts now work on every date."); }} />
            <span><span className="block font-semibold text-white">Use your promo code excluded dates</span><span className="text-sm text-white/70">No guest discount on the dates set in Promo Codes, such as Christmas and big concerts.</span></span>
          </label>
        </div>
        <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Tile label="Quotations" value={String(all.quotations)} />
          <Tile label="Confirmed bookings" value={String(all.bookings)} />
          <Tile label="Discounts given" value={money(all.discountsGbp)} />
          <Tile label="Booking revenue" value={money(all.revenueGbp)} hint="before any refunds" />
        </div>
      </section>
      <section className={CARD}>
        <h3 className="font-semibold text-white">Partners and applications ({data.partners.length})</h3>
        {data.partners.length === 0 ? <p className="mt-2 text-sm text-white/70">No applications yet. They’ll appear here, and in the bookings inbox, as soon as someone applies.</p> : null}
        <ul className="mt-3 space-y-2">
          {data.partners.map((p) => (
            <li key={p.id}>
              <button type="button" onClick={() => { setOpenId(p.id); setNotice(""); setError(""); }} data-partner-row={p.status}
                className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border border-white/10 bg-white/5 p-3 text-left">
                <span className="min-w-0"><span className="block font-semibold text-white">{p.businessName}</span><span className="text-sm text-white/70">{p.accommodationType}, applied {day(p.createdAt)}</span></span>
                <span className="flex items-center gap-3"><span className="text-sm tabular-nums text-white/70">{data.totals[p.id]?.bookings ?? 0} bookings</span><span className={`rounded-full px-2.5 py-1 text-xs font-bold ${STATUS[p.status].style}`}>{STATUS[p.status].label}</span></span>
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function PartnerDetail({ partner: p, data, api, busy, run, messages, onBack }: {
  partner: OwnerPartner;
  data: OwnerPartnerState;
  api: ReturnType<typeof ownerPartnersApi>;
  busy: boolean;
  run: (work: () => Promise<unknown>, done: string) => Promise<void>;
  messages: ReactNode;
  onBack: () => void;
}) {
  const [address, setAddress] = useState(`${p.businessName}, ${p.address}`);
  const [page, setPage] = useState(p.websiteCheck?.page || p.website);
  const [photo, setPhoto] = useState("");
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ businessName: p.businessName, accommodationType: p.accommodationType as string, address: p.address, website: p.website, contactName: p.contactName, email: p.email, phone: p.phone, description: p.description });
  const [copied, setCopied] = useState("");
  useEffect(() => {
    if (!p.photoId) return;
    let url = "";
    let on = true;
    void api.photo(p.photoId).then((u) => { url = u; if (on) setPhoto(u); else URL.revokeObjectURL(u); }).catch(() => undefined);
    return () => { on = false; if (url) URL.revokeObjectURL(url); };
  }, [api, p.photoId]);

  const act = (action: string, done: string, body?: unknown, ask?: string) => {
    if (ask && !window.confirm(ask)) return;
    void run(() => api.act(p.id, action, body), done);
  };
  const copy = async (what: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
    } catch {
      window.prompt("Copy this:", text);
    }
  };
  const t = data.totals[p.id] ?? { quotations: 0, bookings: 0, discountsGbp: 0, revenueGbp: 0 };
  const quotes = data.quotes.filter((q) => q.partnerId === p.id);
  const bookings = data.bookings.filter((b) => b.partnerId === p.id);
  const approved = ["approved", "active", "suspended"].includes(p.status);
  const check = p.websiteCheck;

  return (
    <div className="space-y-5" data-owner-partners="detail">
      <button type="button" className={BTN} onClick={onBack}>Back to all partners</button>
      <section className={CARD}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h2 className="text-lg font-semibold text-white">{p.businessName}</h2>
          <span className={`rounded-full px-2.5 py-1 text-xs font-bold ${STATUS[p.status].style}`} data-partner-status={p.status}>{STATUS[p.status].label}</span>
        </div>
        {messages}
        {p.status === "active" && !data.settings.discountsLive ? <p className="mt-3 text-sm font-semibold text-white">The master switch is off, so this link isn’t giving a discount yet.</p> : null}
        {editing ? (
          <form className="mt-4 grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); setEditing(false); act("edit", "Details saved.", form); }}>
            {([["businessName", "Business name"], ["address", "Address"], ["website", "Website"], ["contactName", "Contact name"], ["email", "Email"], ["phone", "Telephone"]] as const).map(([k, label]) => (
              <label key={k} className="text-sm font-semibold text-white">{label}<input className={INPUT} value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} /></label>
            ))}
            <label className="text-sm font-semibold text-white">Accommodation type<select className={INPUT} value={form.accommodationType} onChange={(e) => setForm({ ...form, accommodationType: e.target.value })}>{ACCOMMODATION_TYPES.map((x) => <option key={x}>{x}</option>)}</select></label>
            <label className="text-sm font-semibold text-white sm:col-span-2">Description<textarea rows={4} className={INPUT} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
            <p className="text-sm text-white/70 sm:col-span-2">Changing the name, address or website suspends an active link until you’ve checked it again.</p>
            <div className="flex gap-2 sm:col-span-2"><button type="submit" className={GO} disabled={busy}>Save details</button><button type="button" className={BTN} onClick={() => setEditing(false)}>Cancel</button></div>
          </form>
        ) : (
          <div className="mt-4 grid gap-4 sm:grid-cols-[1fr_auto]">
            <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
              {[["Type", p.accommodationType], ["Address", p.address], ["Contact", p.contactName], ["Telephone", p.phone]].map(([a, b]) => <div key={a}><dt className="text-white/60">{a}</dt><dd className="font-semibold text-white">{b}</dd></div>)}
              <div><dt className="text-white/60">Email</dt><dd><a className="break-all font-semibold text-white underline" href={`mailto:${p.email}`}>{p.email}</a></dd></div>
              <div><dt className="text-white/60">Website</dt><dd><a className="break-all font-semibold text-white underline" href={p.website} target="_blank" rel="noopener noreferrer">{p.website}</a></dd></div>
              <div className="sm:col-span-2"><dt className="text-white/60">Description</dt><dd className="text-white">{p.description}</dd></div>
            </dl>
            {/* eslint-disable-next-line @next/next/no-img-element -- the applicant's photograph, loaded with the owner key */}
            {photo ? <img src={photo} alt={`Photograph supplied by ${p.businessName}`} className="max-h-44 w-full rounded-xl object-cover sm:w-56" /> : <p className="text-sm text-white/60">No photograph supplied</p>}
            <div><button type="button" className={BTN} onClick={() => setEditing(true)}>Edit details</button></div>
          </div>
        )}
      </section>

      <section className={CARD}>
        <h3 className="font-semibold text-white">Setting up the guest link</h3>
        <ol className="mt-4 space-y-4">
          <Step done={approved} title="Approve the application">
            {approved ? "Approved." : p.status === "revoked" ? "This link was revoked and can never work again. Approving again makes a new one." : "Approving creates this partner’s own link. It gives no discount until every step here is done."}
            {!approved ? (
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" className={GO} disabled={busy} onClick={() => act("approve", "Approved. Their link has been created and is still off.")}>Approve</button>
                {p.status === "applied" ? <button type="button" className={STOP} disabled={busy} onClick={() => act("decline", "Application declined. No email was sent.", {}, `Decline ${p.businessName}?`)}>Decline</button> : null}
              </div>
            ) : null}
          </Step>
          <Step done={p.addressConfirmed} title="Confirm the property’s address">
            {p.location ? <p>Found: <strong className="text-white">{p.location.label}</strong>. <a className="underline" target="_blank" rel="noopener noreferrer" href={`https://www.google.com/maps/search/?api=1&query=${p.location.lat},${p.location.lng}`}>See it on the map</a></p> : <p>The discount only works for journeys to or from this address, so it must be exactly right.</p>}
            <label className="mt-2 block font-semibold text-white">Address to look for<input className={INPUT} value={address} onChange={(e) => setAddress(e.target.value)} /></label>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" className={BTN} disabled={busy} onClick={() => act("find-address", "Address found. Check it on the map, then confirm it.", { address }, p.status === "active" ? "Looking up a new address suspends this link until you confirm it and switch it back on. Continue?" : undefined)}>{p.location ? "Find again" : "Find address"}</button>
              {p.location && !p.addressConfirmed ? <button type="button" className={GO} disabled={busy} onClick={() => act("confirm-address", "Address confirmed.")}>This is the right place</button> : null}
            </div>
          </Step>
          <Step done={Boolean(check?.siteLinkFound)} title="Check their website links to ours">
            {p.link ? (
              <>
                <p>Send them their links first. Nothing is emailed from here.</p>
                <p className="mt-2 break-all rounded-lg bg-black/20 p-3 font-mono text-xs text-white" data-partner-link>{p.link}</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" className={BTN} onClick={() => void copy("link", p.link!)}>{copied === "link" ? "Copied" : "Copy link"}</button>
                  <button type="button" className={BTN} onClick={() => void copy("message", partnerMessage(p))}>{copied === "message" ? "Copied" : "Copy message for partner"}</button>
                </div>
                <label className="mt-3 block font-semibold text-white">Web page to check<input className={INPUT} inputMode="url" autoCapitalize="none" value={page} onChange={(e) => setPage(e.target.value)} /></label>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button type="button" className={GO} disabled={busy} onClick={() => act("check-website", "Website checked. See the result below.", { page })}>Check website</button>
                  <button type="button" className={BTN} disabled={busy} onClick={() => act("confirm-website", "Website link confirmed by you.", { page }, `Have you looked at ${page} and seen a link to myairporttaxini.co.uk?`)}>I’ve seen it myself</button>
                </div>
              </>
            ) : <p>Approve the application first.</p>}
            {check ? <p className="mt-3 text-white" data-partner-check={check.siteLinkFound ? "found" : "missing"}><strong>{check.siteLinkFound ? "Link found" : "Link not found"}</strong> ({day(check.at)}). {check.note}{check.siteLinkFound && !check.bookingLinkFound && check.method === "automatic" ? " They agreed to show both." : ""}</p> : null}
          </Step>
          <Step done={p.status === "active"} title="Switch the link on">
            {p.status === "active" ? "This link is active." : p.blockers.length ? `Still to do: ${p.blockers.join(" ")}` : "Everything is checked. Guests get the discount as soon as you switch this on."}
            <div className="mt-3 flex flex-wrap gap-2">
              {p.status !== "active" ? <button type="button" className={GO} disabled={busy || p.blockers.length > 0} onClick={() => act("activate", "Link active.")}>{p.status === "suspended" ? "Switch back on" : "Activate link"}</button> : null}
              {p.status === "active" ? <button type="button" className={BTN} disabled={busy} onClick={() => act("suspend", "Link suspended. It stopped working straight away.")}>Suspend link</button> : null}
              {p.link ? <button type="button" className={BTN} disabled={busy} onClick={() => act("new-link", "New link made. Send it to the partner, then check their website again.", {}, "Make a new link? The old one stops working straight away.")}>Replace link</button> : null}
              {p.link ? <button type="button" className={STOP} disabled={busy} onClick={() => act("revoke", "Link revoked and listing hidden.", {}, `Revoke ${p.businessName}’s link for good? It stops working straight away.`)}>Revoke link</button> : null}
            </div>
          </Step>
        </ol>
      </section>

      <section className={CARD}>
        <h3 className="font-semibold text-white">Listing on Places to stay</h3>
        <p className="mt-1 text-sm text-white/75">{p.listed ? "Shown on your website. The button goes to their own website, never to the guest link." : "Hidden. You can show it once the application is approved."}</p>
        <button type="button" className={`${BTN} mt-3`} disabled={busy || (!p.listed && !approved)} onClick={() => act(p.listed ? "unlist" : "list", p.listed ? "Listing hidden." : "Listing shown on the website.")}>{p.listed ? "Hide listing" : "Show listing"}</button>
      </section>

      <section className={CARD}>
        <h3 className="font-semibold text-white">Results</h3>
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Tile label="Quotations" value={String(t.quotations)} /><Tile label="Confirmed bookings" value={String(t.bookings)} /><Tile label="Discounts given" value={money(t.discountsGbp)} /><Tile label="Booking revenue" value={money(t.revenueGbp)} hint="before any refunds" />
        </div>
        <h4 className="mt-5 text-sm font-semibold text-white">Confirmed bookings</h4>
        {bookings.length ? (
          <div className="mt-2 overflow-x-auto"><table className="w-full min-w-[34rem] text-left text-sm text-white"><thead className="text-white/60"><tr>{["Reference", "Booked", "Journey", "Discount", "Total", "Now"].map((h) => <th key={h} className="py-1 pr-3 font-semibold">{h}</th>)}</tr></thead>
            <tbody>{bookings.map((b) => <tr key={b.paymentReference} className="border-t border-white/10"><td className="py-2 pr-3 font-semibold">{b.bookingReference}</td><td className="pr-3">{day(b.at)}</td><td className="pr-3">{b.tripDate ? day(b.tripDate) : ""}</td><td className="pr-3 tabular-nums">{money(b.discountGbp)}</td><td className="pr-3 tabular-nums">{money(b.totalGbp)}</td><td>{b.status ? `${b.status}${b.keptGbp != null && b.keptGbp < b.totalGbp ? `, ${money(b.keptGbp)} kept` : ""}` : "confirmed"}</td></tr>)}</tbody></table></div>
        ) : <p className="mt-1 text-sm text-white/70">None yet.</p>}
        <h4 className="mt-5 text-sm font-semibold text-white">Latest quotations</h4>
        <p className="text-xs text-white/60">Before any airport access charge. Guests’ own addresses aren’t kept.</p>
        {quotes.length ? (
          <div className="mt-2 overflow-x-auto"><table className="w-full min-w-[34rem] text-left text-sm text-white"><thead className="text-white/60"><tr>{["Quoted", "Journey", "Date", "Vehicle", "Standard", "Guest price"].map((h) => <th key={h} className="py-1 pr-3 font-semibold">{h}</th>)}</tr></thead>
            <tbody>{quotes.slice(0, 50).map((q) => <tr key={q.key} className="border-t border-white/10"><td className="py-2 pr-3">{day(q.at)}</td><td className="pr-3">{q.route}{q.returnJourney ? " (return)" : ""}</td><td className="pr-3">{q.tripDate ? day(q.tripDate) : "Not chosen"}</td><td className="pr-3">{q.vehicle}</td><td className="pr-3 tabular-nums">{money(q.standardGbp)}</td><td className="tabular-nums">{money(q.totalGbp)}</td></tr>)}</tbody></table></div>
        ) : <p className="mt-1 text-sm text-white/70">None yet.</p>}
      </section>

      <details className={CARD}><summary className="min-h-11 cursor-pointer font-semibold text-white">History</summary><ul className="mt-2 space-y-1 text-sm text-white/80">{[...p.log].reverse().map((l, i) => <li key={i}>{day(l.at)}: {l.what}</li>)}</ul></details>
    </div>
  );
}
