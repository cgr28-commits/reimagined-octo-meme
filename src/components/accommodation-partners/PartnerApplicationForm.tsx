"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { sendPartnerApplication } from "@/lib/accommodation-partners-api";
import { ACCOMMODATION_TYPES, cleanApplication, type ApplicationErrors, type PartnerApplication } from "../../../shared/accommodation-partners";

type Field = keyof PartnerApplication;
const EMPTY = { businessName: "", accommodationType: "", address: "", website: "", contactName: "", email: "", phone: "", description: "" };
const ORDER: Field[] = ["businessName", "accommodationType", "address", "website", "contactName", "email", "phone", "description", "agreedToFeature"];

/** Re-draws the photograph smaller as a JPEG. That also removes the location and camera details phones store in photos. */
async function preparePhoto(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    for (const [side, quality] of [[1600, 0.82], [1200, 0.72], [900, 0.65]] as const) {
      const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) break;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL("image/jpeg", quality).split(",")[1] ?? "";
      if (data && data.length * 0.75 < 1_100_000) return data;
    }
    throw new Error("size");
  } finally {
    URL.revokeObjectURL(url);
  }
}

export default function PartnerApplicationForm() {
  const [values, setValues] = useState(EMPTY);
  const [agreed, setAgreed] = useState(false);
  const [trap, setTrap] = useState("");
  const [photo, setPhoto] = useState<{ name: string; data: string } | null>(null);
  const [photoNote, setPhotoNote] = useState("");
  const [errors, setErrors] = useState<ApplicationErrors>({});
  const [failure, setFailure] = useState("");
  const [state, setState] = useState<"form" | "sending" | "sent">("form");
  const form = useRef<HTMLFormElement>(null);
  const busy = useRef(false);
  const thanks = useRef<HTMLDivElement>(null);
  // The form is much taller than the message that replaces it, so bring the message into view.
  useEffect(() => {
    if (state !== "sent") return;
    thanks.current?.focus({ preventScroll: true });
    thanks.current?.scrollIntoView({ block: "center" });
  }, [state]);

  const set = (k: keyof typeof EMPTY) => (e: ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    setValues((v) => ({ ...v, [k]: e.target.value }));
    setErrors((x) => ({ ...x, [k]: undefined }));
  };

  async function choosePhoto(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setPhotoNote("Preparing your photograph…");
    try {
      setPhoto({ name: file.name, data: await preparePhoto(file) });
      setPhotoNote("");
    } catch {
      setPhoto(null);
      setPhotoNote("That photograph couldn’t be read. Please try a JPEG or PNG, or apply without one.");
    }
  }

  function showErrors(next: ApplicationErrors) {
    setErrors(next);
    const first = ORDER.find((k) => next[k]);
    if (first) form.current?.querySelector<HTMLElement>(`[name="${first}"]`)?.focus();
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy.current) return;
    setFailure("");
    const body = { ...values, agreedToFeature: agreed };
    const checked = cleanApplication(body);
    if (!checked.ok) return showErrors(checked.errors);
    busy.current = true;
    setState("sending");
    const r = await sendPartnerApplication({ ...body, photo: photo?.data ?? "", company_fax: trap });
    busy.current = false;
    if (r.ok) {
      setState("sent");
      return;
    }
    setState("form");
    setFailure(r.error);
    if (r.errors) showErrors(r.errors);
  }

  if (state === "sent") {
    return (
      <div ref={thanks} tabIndex={-1} role="status" data-partner-application-sent className="outline-none rounded-[20px] border border-[#bfe5c7] bg-[#eefaf0] p-6 sm:p-8">
        <h3 className="text-2xl font-extrabold text-[#071c38]">Thank you. We’ve received your application.</h3>
        <p className="mt-3 leading-relaxed text-[#33445a]">We’ll look at it personally and reply by email. If it’s approved, we’ll send your booking link and the links to add to your website.</p>
      </div>
    );
  }

  const label = "block font-bold text-[#071c38]";
  const wrong = (k: Field) => (errors[k] ? { "aria-invalid": true as const, "aria-describedby": `partner-${k}-error` } : {});
  const problem = (k: Field) => (errors[k] ? <p id={`partner-${k}-error`} className="mt-1.5 text-sm font-semibold text-[#b42318]">{errors[k]}</p> : null);
  const input = (k: keyof typeof EMPTY, text: string, props: Record<string, unknown> = {}, wide = false) => (
    <div className={wide ? "sm:col-span-2" : undefined}>
      <label className={label} htmlFor={`partner-${k}`}>{text}</label>
      <input id={`partner-${k}`} name={k} className="partner-field" value={values[k]} onChange={set(k)} {...props} {...wrong(k)} />
      {problem(k)}
    </div>
  );

  return (
    <form ref={form} onSubmit={submit} noValidate data-partner-application className="rounded-[20px] border border-[#dce3ec] bg-white p-5 sm:p-8">
      <div className="grid gap-5 sm:grid-cols-2">
        {input("businessName", "Business name", { autoComplete: "organization", maxLength: 90 })}
        <div>
          <label className={label} htmlFor="partner-accommodationType">Accommodation type</label>
          <select id="partner-accommodationType" name="accommodationType" className="partner-field" value={values.accommodationType} onChange={set("accommodationType")} {...wrong("accommodationType")}>
            <option value="">Choose one</option>
            {ACCOMMODATION_TYPES.map((t) => <option key={t}>{t}</option>)}
          </select>
          {problem("accommodationType")}
        </div>
        {input("address", "Address, including postcode", { autoComplete: "street-address", maxLength: 220 }, true)}
        {input("website", "Website address", { type: "url", inputMode: "url", autoComplete: "url", autoCapitalize: "none", placeholder: "www.example.co.uk", maxLength: 300 }, true)}
        {input("contactName", "Contact name", { autoComplete: "name", maxLength: 80 })}
        {input("phone", "Telephone number", { type: "tel", autoComplete: "tel", maxLength: 30 })}
        {input("email", "Email address", { type: "email", autoComplete: "email", autoCapitalize: "none", maxLength: 160 }, true)}
        <div className="sm:col-span-2">
          <label className={label} htmlFor="partner-description">Short description of your accommodation</label>
          <textarea id="partner-description" name="description" rows={4} maxLength={600} className="partner-field" value={values.description} onChange={set("description")} {...wrong("description")} />
          <p className="mt-1.5 text-sm text-[#4a5a70]">We’ll use this for your listing if you’re approved.</p>
          {problem("description")}
        </div>
        <div className="sm:col-span-2">
          <p className={label}>Property photograph <span className="font-normal text-[#4a5a70]">(optional)</span></p>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <label className="inline-flex min-h-12 cursor-pointer items-center rounded-full border-[1.5px] border-[#071c38] bg-white px-5 font-extrabold text-[#071c38] focus-within:outline focus-within:outline-[3px] focus-within:outline-offset-2 focus-within:outline-[#2fbf4a]">
              {photo ? "Change photograph" : "Choose photograph"}
              <input type="file" accept="image/*" className="sr-only" onChange={choosePhoto} />
            </label>
            {photo ? (
              <span className="flex min-w-0 items-center gap-3 text-sm text-[#33445a]">
                {/* eslint-disable-next-line @next/next/no-img-element -- the applicant's own photograph, held in this page only */}
                <img src={`data:image/jpeg;base64,${photo.data}`} alt="Your chosen photograph" className="h-12 w-16 rounded-lg object-cover" />
                <span className="max-w-[10rem] truncate">{photo.name}</span>
                <button type="button" onClick={() => setPhoto(null)} className="min-h-11 font-bold underline underline-offset-4">Remove</button>
              </span>
            ) : null}
          </div>
          <p role="status" className="mt-1.5 text-sm text-[#4a5a70]">{photoNote || "Please only send a photograph you have permission to use."}</p>
        </div>
        <div className="sm:col-span-2">
          <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-[#dce3ec] bg-[#f7f9fc] p-4 leading-relaxed text-[#071c38]">
            <input type="checkbox" name="agreedToFeature" checked={agreed} onChange={(e) => { setAgreed(e.target.checked); setErrors((x) => ({ ...x, agreedToFeature: undefined })); }} className="mt-1 h-5 w-5 shrink-0 accent-[#2fbf4a]" {...wrong("agreedToFeature")} />
            <span>I agree to feature My Airport Taxi NI on our website, with a link to www.myairporttaxini.co.uk and our dedicated guest booking link.</span>
          </label>
          {problem("agreedToFeature")}
        </div>
        <div className="absolute -left-[9999px] h-px w-px overflow-hidden" aria-hidden="true">
          <label>Company fax<input tabIndex={-1} autoComplete="off" value={trap} onChange={(e) => setTrap(e.target.value)} /></label>
        </div>
      </div>
      {failure ? <p role="alert" className="mt-5 rounded-xl border border-[#fda29b] bg-[#fef3f2] p-4 font-semibold text-[#b42318]">{failure}</p> : null}
      <button type="submit" disabled={state === "sending"} className="mt-6 inline-flex min-h-[3.25rem] w-full items-center justify-center rounded-full bg-[#2fbf4a] px-8 text-lg font-extrabold text-[#071c38] [-webkit-text-fill-color:#071c38] hover:bg-[#28a83f] focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[#071c38] disabled:opacity-70 sm:w-auto">
        {state === "sending" ? "Sending your application…" : "Send application"}
      </button>
      <p className="mt-4 text-sm leading-relaxed text-[#4a5a70]">
        We use these details to consider your application and run the partnership. See our <Link href="/privacy/" className="font-bold text-[#071c38] underline underline-offset-4">privacy notice</Link>.
      </p>
    </form>
  );
}
