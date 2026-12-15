// STAGING ONLY (PR #1198 rehearsal: return journeys after a date change). Runs the changes on the two
// isolated staging Workers that share one staging store: PREV runs the live code, NEW runs PR #1198
// (on top of #1196 and main). Each "LIVE" booking is changed through PREV and its twin through NEW,
// then the stored records are read straight from the staging KV namespace (Cloudflare API) and the
// dashboard's own requests are sent to both Workers.
//
//   PREV_URL=... NEW_URL=... OWNER_KEY=... CLOUDFLARE_API_TOKEN=... \
//     node scripts/return-staging-test.mjs <seed.json> <out.json> <out.md>
//
// Exit 0: every check on PR #1198 passed and every live fault was reproduced. Exit 1: a check failed.
// Exit 2: a live fault was not reproduced (the test would not be showing what it claims).
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [seedFile, outFile, mdFile] = process.argv.slice(2);
const PREV = String(process.env.PREV_URL ?? "").replace(/\/$/, "");
const NEW = String(process.env.NEW_URL ?? "").replace(/\/$/, "");
const KEY = process.env.OWNER_KEY ?? "";
// A dry run on this machine (two local servers and a stand-in store) is the only other target allowed.
const LOCAL = /^http:\/\/127\.0\.0\.1:\d+$/.test(NEW) && /^http:\/\/127\.0\.0\.1:\d+$/.test(PREV) && /^http:\/\/127\.0\.0\.1:\d+\/kv$/.test(process.env.RETURN_TEST_LOCAL_KV ?? "");
if (!LOCAL) {
  if (!/^https:\/\/matni-lookup-staging\.[a-z0-9-]+\.workers\.dev$/.test(NEW)) throw new Error("Refusing: NEW_URL is not the lookup staging Worker.");
  if (!/^https:\/\/matni-lookup-staging-prev\.[a-z0-9-]+\.workers\.dev$/.test(PREV)) throw new Error("Refusing: PREV_URL is not the lookup staging Worker running the live code.");
}
const SETTLE_MS = LOCAL ? 300 : 80_000;
const POLL_MS = LOCAL ? 50 : 5000;
const ACCOUNT = "ecad568dc411e28a3e435ef40b36c2b5"; // My Airport Taxi NI Staging (not live)
const NS = "980338cb75df4cd39a3857c68f4b30db"; // LOOKUP_STAGING_TRACKING_STORE (this rehearsal only)
const API = LOCAL ? process.env.RETURN_TEST_LOCAL_KV : `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/storage/kv/namespaces/${NS}`;
const meta = JSON.parse(readFileSync(`${seedFile}.meta.json`, "utf8"));
const today = meta.today;
const cases = meta.cases;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (v) => createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex").slice(0, 12);

// ---------- stored records, read straight from the staging namespace ----------
async function raw(key) {
  for (let attempt = 1; ; attempt++) {
    const r = await fetch(`${API}/values/${encodeURIComponent(key)}`, { headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` } });
    if (r.status === 404) return null;
    if (r.ok) return await r.text();
    if (attempt >= 4 || (r.status !== 429 && r.status < 500)) throw new Error(`KV read ${key}: ${r.status} ${(await r.text()).slice(0, 200)}`);
    await sleep(2000 * attempt);
  }
}
const parse = (text) => {
  if (text == null) return null;
  try { return JSON.parse(text); } catch { return text; }
};
const tokensOf = (index) => (Array.isArray(index) ? index.map(String) : typeof index === "string" && index.trim() ? [index.trim()] : []);
async function dayTokens(date) {
  return tokensOf(parse(await raw(`track:day:${date}`)));
}
async function state(ref) {
  const bookingText = await raw(`booking:ref:${ref}`);
  const booking = parse(bookingText);
  const index = parse(await raw(`track:ref:${ref}`));
  const tokens = new Set([booking?.trackingToken, ...tokensOf(index)].filter(Boolean));
  const jobs = {};
  for (const t of tokens) {
    const text = await raw(`track:job:${t}`);
    const job = parse(text);
    if (!job || typeof job !== "object") continue;
    jobs[t] = { job, text };
    if (job.pairedToken) tokens.add(job.pairedToken);
  }
  const all = Object.values(jobs).filter((j) => String(j.job.paymentReference ?? "").trim() === ref);
  const outbound = all.find((j) => j.job.journeyLeg !== "return") ?? null;
  const ret = all.find((j) => j.job.journeyLeg === "return") ?? null;
  return { ref, booking, bookingText, index: index == null ? null : tokensOf(index), outbound, ret };
}
const LEG_FIELDS = ["token", "paymentReference", "journeyLeg", "pairedToken", "tripDate", "tripTime", "pickupAt", "pickupLabel", "dropoffLabel", "flightNumber", "customerName", "customerEmail", "customerMobile", "journeyStatus", "journeyCompletedAt", "refundedAt"];
const legView = (j) => (j ? Object.fromEntries(LEG_FIELDS.map((k) => [k, j.job[k] ?? null])) : null);
const OUTBOUND_BOOKING_FIELDS = ["tripDate", "tripTime", "pickupLabel", "dropoffLabel", "flightNumber", "outboundCompletedAt"];
const pickFields = (o, keys) => Object.fromEntries(keys.map((k) => [k, o?.[k] ?? null]));
const PAYMENT_KEY = /amount|paid|payment|refund|fare|deposit|balance|price|stripe|sumup|discount|promo|tip|charge/i;
/** Top-level booking fields whose value differs between two versions of the record. */
function changedKeys(a, b) {
  const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  return [...keys].filter((k) => JSON.stringify(a?.[k]) !== JSON.stringify(b?.[k])).sort();
}

// ---------- the dashboard's own requests ----------
async function call(base, method, path, body) {
  const t0 = performance.now();
  try {
    const r = await fetch(base + path, { method, headers: { "X-Owner-Key": KEY, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(120_000) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, ms: Math.round(performance.now() - t0), json, text: json ? undefined : text.slice(0, 300) };
  } catch (e) {
    return { status: 0, ms: Math.round(performance.now() - t0), json: null, text: String(e).slice(0, 300) };
  }
}
const get = (base, path) => call(base, "GET", path);
const BOOKING_VIEW = ["paymentReference", "status", "paymentStatus", "amount", "amountRefunded", "tripDate", "tripTime", "returnDate", "returnTime", "pickupLabel", "dropoffLabel", "journeyStatus", "outboundJourneyStatus", "returnJourneyStatus", "allLegsCompleted", "outboundCompletedAt", "returnCompletedAt", "outboundTrackingToken", "returnTrackingToken"];
const bookingView = (b) => (b ? pickFields(b, BOOKING_VIEW) : null);
const jan1Days = Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${today.slice(0, 4)}-01-01T12:00:00Z`)) / 864e5) + 1;
const LISTS = {
  money: `mode=upcoming&pastDays=${Math.max(120, jan1Days)}&futureDays=120&limit=400`,
  pastJobs31: "mode=upcoming&pastDays=31&futureDays=1&limit=250",
  pastJobs120: "mode=upcoming&pastDays=120&futureDays=1&limit=250",
  home: "mode=upcoming&pastDays=1&futureDays=120&limit=250",
};

// ---------- results ----------
const results = { today, monthEnds: meta.monthEnds, at: new Date().toISOString(), checks: [], live: [], edits: {}, storage: {}, screens: {}, notes: [] };
let failed = 0;
let notReproduced = 0;
function check(scenario, name, pass, detail = "") {
  results.checks.push({ scenario, name, pass: Boolean(pass), detail });
  if (!pass) failed++;
  console.log(`${pass ? "OK  " : "FAIL"} [${scenario}] PR #1198: ${name}${detail ? `  (${detail})` : ""}`);
}
function liveFault(scenario, name, seen, detail = "") {
  results.live.push({ scenario, name, reproduced: Boolean(seen), detail });
  if (!seen) notReproduced++;
  console.log(`${seen ? "seen" : "NOT SEEN"} [${scenario}] live code: ${name}${detail ? `  (${detail})` : ""}`);
}
const byScenario = (s) => ({ live: cases.find((c) => c.scenario === s && c.via === "live"), fix: cases.find((c) => c.scenario === s && c.via === "fix") });
const urlOf = (via) => (via === "live" ? PREV : NEW);

async function main() {
  console.log(`today ${today}; month ends ${meta.monthEnds.join(", ")}; ${cases.length} cases`);

  // ---- C first: the calendar view on a booking whose return leg sits on an old date, index gone.
  // Each Worker's calendar request covers only its own booking's return day, so nothing else decides
  // what the rebuilt index holds. No other list request has been sent before this point.
  {
    const pair = byScenario("C");
    for (const via of ["live", "fix"]) {
      const c = pair[via];
      const before = await state(c.ref);
      const seeded = before.index === null && before.ret?.job.tripDate === c.oldReturnDate && before.booking?.returnDate === c.bookingReturnDate;
      check("C", `starting point for ${c.ref}: no index, return leg filed on ${c.oldReturnDate}, booking return ${c.bookingReturnDate}`, seeded, `index ${JSON.stringify(before.index)}, leg on ${before.ret?.job.tripDate}`);
      const r = await get(urlOf(via), `/paid-bookings?mode=range&from=${c.newReturnDate}&to=${c.newReturnDate}&limit=400`);
      const listed = (r.json?.bookings ?? []).filter((b) => b.paymentReference === c.ref);
      let index = null;
      for (let i = 0; i < 18 && index === null; i++) {
        await sleep(POLL_MS);
        index = parse(await raw(`track:ref:${c.ref}`));
      }
      const tokens = tokensOf(index);
      const legs = [];
      for (const t of tokens) legs.push(parse(await raw(`track:job:${t}`))?.journeyLeg === "return" ? "return" : "outbound");
      results.storage[`${c.ref} calendar`] = { status: r.status, ms: r.ms, listed: listed.length, view: bookingView(listed[0]), rebuiltIndexLegs: legs };
      if (via === "live") {
        liveFault("C", "calendar view rebuilds the index with the outbound leg only", r.status === 200 && legs.length === 1 && legs[0] === "outbound", `HTTP ${r.status}; index now lists: ${legs.join(", ") || "nothing"}; return leg on the calendar: ${listed[0]?.returnTrackingToken ? "found" : "missing"}`);
      } else {
        check("C", "calendar view answers and lists the booking once", r.status === 200 && listed.length === 1, `HTTP ${r.status}, listed ${listed.length}`);
        check("C", "calendar view finds the return leg (filed on the old date)", Boolean(listed[0]?.returnTrackingToken) && listed[0]?.returnTrackingToken === before.ret?.job.token, `return leg ${listed[0]?.returnTrackingToken ? "found" : "missing"}`);
        check("C", "rebuilt index lists both legs", legs.length === 2 && legs.includes("outbound") && legs.includes("return"), `index now lists: ${legs.join(", ") || "nothing"}`);
      }
    }
  }

  // ---- Before: every stored record of every case.
  const refs = [...cases.map((c) => c.ref), "STGRET-CTRL-ONEWAY"];
  const before = {};
  for (const ref of refs) before[ref] = await state(ref);
  for (const c of cases.filter((x) => x.via !== "none" && x.scenario !== "C")) {
    const b = before[c.ref];
    check(c.scenario, `starting point for ${c.ref}`, Boolean(b.booking && b.outbound && b.ret) && b.ret.job.tripDate === c.oldReturnDate && b.booking.returnDate === c.bookingReturnDate && b.booking.tripDate === c.outboundDate, `booking ${b.booking?.tripDate} / return ${b.booking?.returnDate}; return leg on ${b.ret?.job.tripDate}`);
  }

  // ---- The changes: LIVE twins through the live-code Worker, FIX twins through PR #1198's Worker.
  for (const c of cases.filter((x) => x.via !== "none" && x.scenario !== "C")) {
    let r;
    if (c.scenario === "A1" || c.scenario === "A2") {
      r = await call(urlOf(c.via), "POST", "/paid-bookings/edit", { paymentReference: c.ref, returnDate: c.newReturnDate, returnTime: c.newReturnTime });
    } else if (c.scenario === "B") {
      r = await call(urlOf(c.via), "POST", "/driver/bookings/update", { token: before[c.ref].ret.job.token, tripDate: c.newReturnDate, tripTime: c.newReturnTime });
    } else {
      r = await call(urlOf(c.via), "POST", "/paid-bookings/edit", { paymentReference: c.ref, returnTime: c.newReturnTime });
    }
    results.edits[c.ref] = { via: c.via, status: r.status, ms: r.ms, ok: r.json?.ok ?? null, warnings: r.json?.warnings ?? null, error: r.json?.error ?? r.text ?? null, changes: r.json?.changes ?? null };
    console.log(`change ${c.ref} through the ${c.via === "live" ? "live code" : "PR #1198"} Worker: HTTP ${r.status}${r.json?.warnings?.length ? `, warnings: ${JSON.stringify(r.json.warnings)}` : ""}${r.json?.error ? `, error: ${r.json.error}` : ""}`);
    check(c.scenario, `${c.ref}: the change was accepted`, r.status === 200, `HTTP ${r.status}`);
  }
  console.log(`waiting ${Math.round(SETTLE_MS / 1000)} s for the staging store to settle (Workers KV is eventually consistent)...`);
  await sleep(SETTLE_MS);

  // ---- After: stored records, and the day lists.
  const after = {};
  for (const ref of refs) after[ref] = await state(ref);
  const dayCache = new Map();
  const onDay = async (date, token) => {
    if (!dayCache.has(date)) dayCache.set(date, await dayTokens(date));
    return dayCache.get(date).filter((t) => t === token).length;
  };

  // ---- The dashboard's requests, once per Worker.
  const lists = {};
  for (const [w, base] of [["live", PREV], ["fix", NEW]]) {
    lists[w] = {};
    for (const [name, q] of Object.entries(LISTS)) {
      const r = await get(base, `/paid-bookings?${q}`);
      lists[w][name] = r;
      results.screens[`${w} Worker: ${name}`] = { status: r.status, ms: r.ms, count: r.json?.count ?? null, error: r.json?.error ?? r.text ?? null };
      console.log(`${w.padEnd(4)} Worker ${name.padEnd(12)} HTTP ${r.status} ${String(r.json?.count ?? "-").padStart(3)} bookings ${String(r.ms).padStart(6)} ms`);
    }
  }
  const inList = (w, name, ref) => (lists[w][name].json?.bookings ?? []).filter((b) => b.paymentReference === ref);
  const tracking = async (base, date, ref) => {
    const r = await get(base, `/driver/jobs?scope=date&date=${date}`);
    const jobs = (r.json?.jobs ?? []).filter((j) => j.paymentReference === ref);
    return { status: r.status, count: jobs.length, legs: jobs.map((j) => j.journeyLeg ?? "outbound"), times: jobs.map((j) => `${j.tripDate} ${j.tripTime}`) };
  };
  const calendar = async (base, date, ref) => {
    const r = await get(base, `/paid-bookings?mode=range&from=${date}&to=${date}&limit=400`);
    const hits = (r.json?.bookings ?? []).filter((b) => b.paymentReference === ref);
    return { status: r.status, count: hits.length, view: bookingView(hits[0]) };
  };
  const history = async (base, ref) => {
    const r = await get(base, `/paid-bookings?paymentReference=${encodeURIComponent(ref)}`);
    return { status: r.status, view: bookingView((r.json?.bookings ?? [])[0]) };
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // ---- C, second part: what the rest of the dashboard sees once the index has been rebuilt.
  {
    const pair = byScenario("C");
    const live = await history(PREV, pair.live.ref);
    liveFault("C", "after that, booking history no longer shows the return leg", live.status === 200 && !live.view?.returnTrackingToken, `HTTP ${live.status}; return leg ${live.view?.returnTrackingToken ? "found" : "missing"}`);
    const fix = await history(NEW, pair.fix.ref);
    check("C", "after that, booking history still shows both legs", fix.status === 200 && Boolean(fix.view?.outboundTrackingToken) && Boolean(fix.view?.returnTrackingToken), `HTTP ${fix.status}; return leg ${fix.view?.returnTrackingToken ? "found" : "missing"}`);
    for (const c of [pair.live, pair.fix]) check("C", `${c.ref}: booking record unchanged (the calendar view only reads)`, before[c.ref].bookingText === after[c.ref].bookingText);
  }

  // ---- A1, A2 (owner Edit Booking), B (return-leg card), D (next owner save).
  for (const scenario of ["A1", "A2", "B", "D"]) {
    const pair = byScenario(scenario);
    if (!pair.fix || !pair.live) { results.notes.push(`${scenario}: not run (outside the 60-day search window on ${today})`); console.log(`[${scenario}] not run on ${today}`); continue; }
    const F = pair.fix, L = pair.live;
    const fb = before[F.ref], fa = after[F.ref], lb = before[L.ref], la = after[L.ref];
    const moved = F.oldReturnDate !== F.newReturnDate;
    results.storage[F.ref] = { booking: { before: pickFields(fb.booking, [...OUTBOUND_BOOKING_FIELDS, "returnDate", "returnTime", "amount", "paymentStatus", "status"]), after: pickFields(fa.booking, [...OUTBOUND_BOOKING_FIELDS, "returnDate", "returnTime", "amount", "paymentStatus", "status"]) }, outboundLeg: { before: legView(fb.outbound), after: legView(fa.outbound) }, returnLeg: { before: legView(fb.ret), after: legView(fa.ret) }, index: { before: fb.index, after: fa.index } };
    results.storage[L.ref] = { booking: { before: pickFields(lb.booking, [...OUTBOUND_BOOKING_FIELDS, "returnDate", "returnTime", "amount", "paymentStatus", "status"]), after: pickFields(la.booking, [...OUTBOUND_BOOKING_FIELDS, "returnDate", "returnTime", "amount", "paymentStatus", "status"]) }, outboundLeg: { before: legView(lb.outbound), after: legView(la.outbound) }, returnLeg: { before: legView(lb.ret), after: legView(la.ret) }, index: { before: lb.index, after: la.index } };

    // 1. The old date clears; the new date holds the return leg once (stored records).
    const fTok = fa.ret?.job.token, lTok = la.ret?.job.token;
    const fOld = moved ? await onDay(F.oldReturnDate, fTok) : null;
    const fNew = await onDay(F.newReturnDate, fTok);
    if (moved) check(scenario, `old date ${F.oldReturnDate} no longer lists the return leg (stored day list)`, fOld === 0, `listed ${fOld} time(s)`);
    check(scenario, `new date ${F.newReturnDate} lists the return leg exactly once (stored day list)`, fNew === 1, `listed ${fNew} time(s)`);
    check(scenario, `return leg's own record is on ${F.newReturnDate} at ${F.newReturnTime}`, fa.ret?.job.tripDate === F.newReturnDate && fa.ret?.job.tripTime === F.newReturnTime && String(fa.ret?.job.pickupAt ?? "").startsWith(`${F.newReturnDate}T${F.newReturnTime}`), `${fa.ret?.job.tripDate} ${fa.ret?.job.tripTime}, pickupAt ${fa.ret?.job.pickupAt}`);
    check(scenario, `booking's return is ${F.newReturnDate} at ${F.newReturnTime}`, fa.booking?.returnDate === F.newReturnDate && fa.booking?.returnTime === F.newReturnTime, `${fa.booking?.returnDate} ${fa.booking?.returnTime}`);
    check(scenario, "index lists both legs, each once", same([...(fa.index ?? [])].sort(), [fa.outbound?.job.token, fTok].sort()), JSON.stringify(fa.index?.length));
    const lOld = await onDay(L.oldReturnDate, lTok);
    const lNew = L.oldReturnDate !== L.newReturnDate ? await onDay(L.newReturnDate, lTok) : null;

    // 2. The outbound leg is unchanged.
    const outSame = same(legView(fb.outbound), legView(fa.outbound));
    check(scenario, "outbound leg's driver record unchanged", outSame, `byte-for-byte identical: ${fb.outbound?.text === fa.outbound?.text ? "yes" : "no (same values, re-saved)"}`);
    check(scenario, "booking's outbound date, time, addresses and completion unchanged", same(pickFields(fb.booking, OUTBOUND_BOOKING_FIELDS), pickFields(fa.booking, OUTBOUND_BOOKING_FIELDS)), JSON.stringify(pickFields(fa.booking, OUTBOUND_BOOKING_FIELDS)));
    check(scenario, `outbound leg still listed once on ${F.outboundDate}`, (await onDay(F.outboundDate, fa.outbound?.job.token)) === 1);

    // 3. Payments: no payment field changes, and the booking record changes exactly as it does on live.
    const fKeys = changedKeys(fb.booking, fa.booking), lKeys = changedKeys(lb.booking, la.booking);
    const fPay = fKeys.filter((k) => PAYMENT_KEY.test(k));
    results.storage[F.ref].bookingFieldsChanged = fKeys;
    results.storage[L.ref].bookingFieldsChanged = lKeys;
    const lPay = lKeys.filter((k) => PAYMENT_KEY.test(k));
    const sameAsLive = scenario !== "B" && same(fPay, lPay) && fPay.every((k) => same(fa.booking?.[k], la.booking?.[k]));
    check(scenario, "no payment, price or refund field changed on the booking", fPay.length === 0 || sameAsLive, `fields changed: ${fKeys.join(", ") || "none"}${fPay.length ? ` (payment fields ${fPay.join(", ")}: identical to what the live code's own edit does)` : ""}`);
    if (scenario !== "B") check(scenario, "booking record changes exactly as on the live code (same fields)", same(fKeys, lKeys), `live changed: ${lKeys.join(", ") || "none"}`);

    // 4. The dashboard, through both Workers.
    for (const [w, base] of [["live", PREV], ["fix", NEW]]) {
      const tNew = await tracking(base, F.newReturnDate, F.ref);
      check(scenario, `Drivers & tracking on ${F.newReturnDate} shows the return journey once (${w} Worker reading)`, tNew.status === 200 && tNew.count === 1 && tNew.legs[0] === "return", `HTTP ${tNew.status}, ${tNew.count} job(s) ${tNew.legs.join("/")} ${tNew.times.join(", ")}`);
      if (moved) {
        const tOld = await tracking(base, F.oldReturnDate, F.ref);
        check(scenario, `Drivers & tracking on ${F.oldReturnDate} no longer shows it (${w} Worker reading)`, tOld.status === 200 && tOld.count === 0, `HTTP ${tOld.status}, ${tOld.count} job(s)`);
        const cOld = await calendar(base, F.oldReturnDate, F.ref);
        check(scenario, `calendar day ${F.oldReturnDate} no longer shows the booking (${w} Worker reading)`, cOld.status === 200 && cOld.count === 0, `HTTP ${cOld.status}, listed ${cOld.count}`);
      }
      const cNew = await calendar(base, F.newReturnDate, F.ref);
      check(scenario, `calendar day ${F.newReturnDate} shows the booking once, with its return leg (${w} Worker reading)`, cNew.status === 200 && cNew.count === 1 && cNew.view?.returnTrackingToken === fTok && cNew.view?.returnDate === F.newReturnDate, `HTTP ${cNew.status}, listed ${cNew.count}, return ${cNew.view?.returnDate}`);
      if (w === "fix") {
        const hist = await history(base, F.ref);
        const money = inList(w, "money", F.ref), p31 = inList(w, "pastJobs31", F.ref), p120 = inList(w, "pastJobs120", F.ref);
        const views = { history: hist.view, money: bookingView(money[0]), pastJobs31: bookingView(p31[0]), pastJobs120: bookingView(p120[0]), calendar: cNew.view };
        results.screens[`${F.ref} (PR #1198 Worker)`] = views;
        const shown = Object.entries(views).filter(([, v]) => v);
        const agree = shown.every(([, v]) => same(v, hist.view));
        const expectPast = F.outboundDate < today;
        check(scenario, `Money page lists the booking once${expectPast ? "; Past jobs lists it once" : "; Past jobs does not list it (both journeys are still to come)"}`, money.length === 1 && (expectPast ? p31.length === 1 && p120.length === 1 : p31.length === 0 && p120.length === 0), `Money ${money.length}, Past jobs ${p31.length} / ${p120.length}`);
        check(scenario, `${shown.map(([k]) => k).join(", ")} all give the same booking, dates and journey statuses`, agree && hist.view?.returnDate === F.newReturnDate && hist.view?.tripDate === F.outboundDate, `outbound ${hist.view?.tripDate} ${hist.view?.outboundJourneyStatus ?? "-"}, return ${hist.view?.returnDate} ${hist.view?.returnJourneyStatus ?? "-"}`);
        if (scenario === "B") check(scenario, "outbound journey still shown completed, on its original completion time", hist.view?.outboundJourneyStatus === "completed" && hist.view?.outboundCompletedAt === fb.booking?.outboundCompletedAt, `${hist.view?.outboundJourneyStatus} at ${hist.view?.outboundCompletedAt}`);
      }
    }

    // 5. The same change on the live code (the twin), for the record.
    if (scenario === "B") {
      liveFault(scenario, "return-leg card edit overwrites the booking's outbound date", la.booking?.tripDate === L.newReturnDate && lb.booking?.tripDate === L.outboundDate, `booking outbound date ${lb.booking?.tripDate} -> ${la.booking?.tripDate}; return date stays ${la.booking?.returnDate}`);
      liveFault(scenario, "and the booking's outbound addresses", la.booking?.pickupLabel !== lb.booking?.pickupLabel || la.booking?.dropoffLabel !== lb.booking?.dropoffLabel, `pickup "${lb.booking?.pickupLabel}" -> "${la.booking?.pickupLabel}"`);
      const p31 = inList("fix", "pastJobs31", L.ref), money = inList("fix", "money", L.ref);
      results.screens[`${L.ref} (changed on the live code)`] = { money: bookingView(money[0]), pastJobs31: bookingView(p31[0]) };
      results.notes.push(`${L.ref} after the live-code change: Past jobs lists it ${p31.length} time(s) with outbound date ${p31[0]?.tripDate ?? "-"}; Money lists it ${money.length} time(s) with outbound date ${money[0]?.tripDate ?? "-"}.`);
    } else {
      liveFault(scenario, `return leg's driver record stays on ${L.oldReturnDate}`, la.ret?.job.tripDate === L.oldReturnDate && lOld === 1 && (lNew === null || lNew === 0), `record on ${la.ret?.job.tripDate}; old day lists it ${lOld} time(s)${lNew === null ? "" : `, new day ${lNew}`}`);
      const tOld = await tracking(PREV, L.oldReturnDate, L.ref);
      const tNew = await tracking(PREV, L.newReturnDate, L.ref);
      liveFault(scenario, `Drivers & tracking still shows it on ${L.oldReturnDate} and not on ${L.newReturnDate}`, tOld.count === 1 && tNew.count === 0, `${L.oldReturnDate}: ${tOld.count} job(s); ${L.newReturnDate}: ${tNew.count} job(s)`);
    }
  }

  // ---- Drivers & tracking runs a "missing return leg" backfill at most every 15 minutes; the first
  // /driver/jobs request above ran it. No booking may end up with a second return-leg record.
  const returnLegs = async (c) => {
    const tokens = new Set([...tokensOf(parse(await raw(`track:ref:${c.ref}`)))]);
    for (const d of new Set([c.outboundDate, c.oldReturnDate, c.bookingReturnDate, c.newReturnDate])) for (const t of await dayTokens(d)) tokens.add(t);
    const legs = [];
    for (const t of tokens) {
      const job = parse(await raw(`track:job:${t}`));
      if (job && String(job.paymentReference ?? "").trim() === c.ref && job.journeyLeg === "return") legs.push(`${job.tripDate} ${job.tripTime}`);
    }
    return legs.sort();
  };
  for (const c of cases.filter((x) => x.via === "fix")) {
    const legs = await returnLegs(c);
    check(c.scenario, `${c.ref}: still exactly one return-leg record after the dashboard's backfill`, legs.length === 1, legs.join("; ") || "none");
  }
  for (const c of cases.filter((x) => x.via === "live")) {
    const legs = await returnLegs(c);
    results.storage[`${c.ref} return-leg records at the end`] = legs;
    if (legs.length !== 1) results.notes.push(`${c.ref} (changed on the live code) ends with ${legs.length} return-leg records: ${legs.join("; ") || "none"}.`);
    console.log(`     [${c.scenario}] live code: ${c.ref} ends with ${legs.length} return-leg record(s): ${legs.join("; ")}`);
  }

  // ---- Nothing else changed.
  for (const ref of ["STGRET-CTRL-RETURN", "STGRET-CTRL-ONEWAY"]) {
    const b = before[ref], a = after[ref];
    check("CTRL", `${ref}: booking and driver records unchanged`, b.bookingText === a.bookingText && b.outbound?.text === a.outbound?.text && (b.ret?.text ?? null) === (a.ret?.text ?? null) && same(b.index, a.index));
  }

  results.summary = { checks: results.checks.length, failed, liveFaults: results.live.length, liveFaultsNotReproduced: notReproduced };
  writeFileSync(outFile, JSON.stringify(results, null, 1));
  const md = [];
  md.push(`Return-date test on isolated staging, ${today} (month ends ${meta.monthEnds.join(" and ")}).`, "");
  md.push(`PR #1198: ${results.checks.length - failed} of ${results.checks.length} checks passed. Live code: ${results.live.length - notReproduced} of ${results.live.length} known faults reproduced.`, "");
  md.push("| Case | Check on PR #1198 | Result | Detail |", "| --- | --- | --- | --- |");
  for (const c of results.checks) md.push(`| ${c.scenario} | ${c.name} | ${c.pass ? "pass" : "**FAIL**"} | ${String(c.detail).replace(/\|/g, "/")} |`);
  md.push("", "| Case | Live code today | Seen | Detail |", "| --- | --- | --- | --- |");
  for (const c of results.live) md.push(`| ${c.scenario} | ${c.name} | ${c.reproduced ? "yes" : "**no**"} | ${String(c.detail).replace(/\|/g, "/")} |`);
  if (results.notes.length) md.push("", ...results.notes.map((n) => `- ${n}`));
  writeFileSync(mdFile, md.join("\n") + "\n");
  console.log(`\nPR #1198: ${results.checks.length - failed}/${results.checks.length} checks passed; live faults reproduced: ${results.live.length - notReproduced}/${results.live.length}`);
  process.exit(failed ? 1 : notReproduced ? 2 : 0);
}
main().catch((e) => {
  console.error(e);
  try { writeFileSync(outFile, JSON.stringify({ ...results, crashed: String(e) }, null, 1)); } catch { /* ignore */ }
  process.exit(1);
});
