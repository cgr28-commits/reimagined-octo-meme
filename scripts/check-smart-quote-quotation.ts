/**
 * Smart Quote: the recommended fare and its explanation, carried into the Concerts & Events quotation (18 Dec 2026).
 *
 * Runs the real Worker (index.ts), the real website calculator and the real durable class in the made-up world of
 * fare-recommendation-world.ts. Settings follow the shape of the owner's live holiday pricing (18 Dec 2026), but every
 * expectation comes from the engine itself (tripSurchargeRate), never from a typed-in rate. With LIVE_SETTINGS=<file>
 * the owner's own settings are used instead (kept off GitHub). No network, no customer, no real email.
 *
 * Usage: npx tsx scripts/check-smart-quote-quotation.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { toBespokeQuotePublicView, type BespokeQuoteRecord } from "../shared/bespoke-quote";
import { applyBelfastEventAction, createBelfastEvent } from "../shared/belfast-events";
import { BespokeQuoteCoordinator } from "../workers/addresses/src/bespoke-quote-coordinator";
import { tripSurchargeRate } from "../src/lib/point-to-point-premium";
import { PREMIUM_WORDING, RETURN_ONLY_FESTIVE_WORDING } from "../src/lib/premium-explanation";
import { checkQuotationForm, quotationBasis, withExplanation, withoutExplanation } from "../src/lib/quotation-from-recommendation";
import { type Json, CH, OWNER, bespoke, call, data, decisionObject, env, recommend, request, saveSettings, settings, world } from "./fare-recommendation-world";

let passed = 0;
async function check(name: string, run: () => void | Promise<void>) {
  try {
    await run();
    passed += 1;
    console.log(`ok ${name}`);
  } catch (error) {
    console.error(`not ok ${name}`);
    throw error;
  }
}

// ------------------------------------------------------------ settings
const LIVE = process.env.LIVE_SETTINGS;
const pricing = LIVE
  ? JSON.parse(readFileSync(LIVE, "utf8"))
  : settings((s) => {
      // The shape of the 18 Dec 2026 holiday pricing: a Christmas period rate, and each holiday as its own special
      // date. Invented rates; the checks never rely on them.
      s.christmas = { enabled: true, surchargeRate: 0.2, startMonthDay: "12-14", endMonthDay: "12-31" };
      const day = (name: string, md: string, rate: number) => ({ name, enabled: true, start: `2026-${md}T00:00`, end: `2026-${md}T23:59`, annual: true, direction: "all" as const, venue: "", rate });
      s.specialDateFares = [
        day("Festive day A", "12-24", 1), day("Festive day B", "12-25", 1), day("Festive day C", "12-26", 1),
        day("Festive day D", "12-31", 1), day("Festive day E", "01-01", 1), day("Holiday F", "03-17", 0.5),
      ];
    });
saveSettings(pricing);

// A listed concert at Croke Park, as the events page publishes them.
const made = createBelfastEvent({ title: "Sample Concert", category: "concert", venueId: "croke-park", date: "2027-08-21", summary: "Sample listing.", ownWordsConfirmed: true });
assert.ok(made.ok);
const listed = applyBelfastEventAction(made.record, { type: "publish" });
assert.ok(listed.ok);
data.set(`bevt:${listed.record.id}`, JSON.stringify(listed.record));

// ------------------------------------------------------------ real quotation records
// The world's stub only reads records. Here each quotation has the real durable class, so sends, versions and
// duplicate claims behave as on the live Worker.
const records = new Map<string, ReturnType<typeof quotationObject>>();
function quotationObject(ref: string) {
  const storage = new Map<string, unknown>([["record", structuredClone(bespoke.get(ref)!)]]);
  let chain: Promise<unknown> = Promise.resolve();
  const object = new BespokeQuoteCoordinator({
    storage: {
      async get(k: string) { return structuredClone(storage.get(k)); },
      async put(k: string, v: unknown) { storage.set(k, structuredClone(v)); },
      async delete(k: string) { storage.delete(k); },
      async setAlarm() {},
      async deleteAll() { storage.clear(); },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>) {
      const next = chain.then(fn);
      chain = next.catch(() => undefined);
      return next;
    },
  } as unknown as DurableObjectState);
  return { object, storage };
}
env.BESPOKE_QUOTE_COORDINATOR = {
  idFromName: (name: string) => name,
  get: (name: string) => ({
    async fetch(url: string, init?: RequestInit) {
      if (name.startsWith("fare-decision:")) return decisionObject(name).object.fetch(new Request(url, init));
      const ref = name.replace(/^quote:/, "");
      if (!records.has(ref)) {
        if (!bespoke.has(ref)) return Response.json({ record: null, notifications: [] });
        records.set(ref, quotationObject(ref));
      }
      return records.get(ref)!.object.fetch(new Request(url, init));
    },
  }),
};
const stored = (ref: string) => records.get(ref)!.storage.get("record") as BespokeQuoteRecord;
const quotationEmails = (ref: string) => ((records.get(ref)?.storage.get("notifications") as Json[] | undefined) ?? []).filter((n) => n.kind === "quotation");
/** Edits the stored request as the customer or owner would, which moves its version on. */
function edit(ref: string, change: (r: BespokeQuoteRecord) => void) {
  const r = stored(ref);
  change(r);
  r.version += 1;
  records.get(ref)!.storage.set("record", r);
  bespoke.set(ref, structuredClone(r));
}

let n = 0;
// References leave out I, O, 0 and 1.
const ref = (tag: string) => `MATNI-BQ-270101-${tag.padEnd(6, "X").slice(0, 6).replace(/[IO01]/g, "X")}`;
async function event(tag: string, journey: Partial<BespokeQuoteRecord["journey"]>, eventInfo?: BespokeQuoteRecord["event"]) {
  const r = request(ref(tag), "event", { luggage: "2 suitcases", ...journey }, eventInfo ? { event: eventInfo } : {});
  const view = await recommend("bespoke", r, { vehicle: "saloon", passengers: 2, suitcases: 2 });
  assert.equal(view.status, 200, view.text);
  return { ref: r, view: view.body as Json, rec: view.body.recommendation as Json };
}
const action = (reference: string, version: number, act: Json, key = `k${(n += 1)}-abcdef`) =>
  call("/owner/bespoke-quotes/action", { reference, expectedVersion: version, idempotencyKey: key, action: act });
const preview = (reference: string, body: Json) => call("/owner/bespoke-quotes/quote-preview", { reference, ...body });
const basis = (view: Json, extra: Json = {}) => ({ revision: view.recommendation.revision, overrides: view.overrides, ...extra });

/** Whether the engine itself charges a higher than normal rate on this leg: the truth the explanation must follow. */
function engineCharges(leg: { date: string; time: string; pickup: string; dropoff: string }): boolean {
  const plain = { ...pricing, christmas: { ...pricing.christmas, enabled: false }, specialDateFares: [], eventVenuePickups: [] };
  const live = { ...pricing, eventVenuePickups: [{ name: "Sample Concert", city: "dublin", venueNames: ["Croke Park", "Croke Park Stadium"], start: "2027-08-21T00:00", end: "2027-08-21T23:59" }] };
  return tripSurchargeRate(leg.date, leg.time, live, leg) > tripSurchargeRate(leg.date, leg.time, plain, leg);
}
const noFigures = (text: string) => {
  assert.doesNotMatch(text, /%|£|\d+(\.\d+)?\s*(per ?cent|x\b|×)/i, "no percentage, price or multiplier");
  assert.doesNotMatch(text, /profit|margin|driver cost|surcharge|Festive day|Holiday F/i, "no internal terms or rule names");
};

const CROKE = "Croke Park, Jones' Road, Dublin 3";
const ARMAGH = "The Mall, Armagh";

async function main() {
  // ---------------------------------------------------------------- 1–8: which fares get an explanation
  await check("1. an ordinary concert transfer has no explanation", async () => {
    const { rec } = await event("ORDINA", { pickupAddress: CH, destinationAddress: CROKE, date: "2027-08-21", time: "14:00" }, { title: "Sample Concert", date: "2027-08-21", venue: "Croke Park" });
    assert.ok(rec.recommendedFareGbp > 0);
    assert.equal(engineCharges({ date: "2027-08-21", time: "14:00", pickup: CH, dropoff: CROKE }), false);
    assert.equal(rec.premiumWording, null);
  });

  await check("2. a collection from the customer's own concert names the event rate on the return only", async () => {
    const leg = { date: "2027-08-21", time: "23:00", pickup: CROKE, dropoff: CH };
    const { rec } = await event("CONCER", { pickupAddress: CH, destinationAddress: CROKE, date: "2027-08-21", time: "15:00", returnJourney: true, returnDate: leg.date, returnTime: leg.time }, { title: "Sample Concert", date: "2027-08-21", venue: "Croke Park" });
    assert.equal(engineCharges(leg), true);
    assert.ok(rec.premiumWording.startsWith(PREMIUM_WORDING.event), rec.premiumWording);
    assert.match(rec.premiumWording, /This applies to your return journey on Saturday 21 August\.$/);
    noFigures(rec.premiumWording);
  });

  await check("2b. the same venue rate on someone else's event is flagged, with no explanation", async () => {
    const { rec } = await event("OTHERE", { pickupAddress: CROKE, destinationAddress: CH, date: "2027-08-21", time: "23:00" }, { title: "A Different Show", date: "2027-08-21", venue: "3Arena" });
    assert.equal(rec.premiumWording, null);
    assert.ok(rec.checks.some((c: Json) => c.code === "venue_rate"), JSON.stringify(rec.checks));
  });

  const holiday = async (tag: string, date: string, time: string, kind: keyof typeof PREMIUM_WORDING) => {
    const leg = { date, time, pickup: CH, dropoff: ARMAGH };
    const { rec } = await event(tag, { pickupAddress: CH, destinationAddress: ARMAGH, date, time });
    assert.equal(engineCharges(leg), true, `${date} ${time} should carry a holiday rate in these settings`);
    assert.equal(rec.premiumWording, PREMIUM_WORDING[kind], `${tag}: ${rec.premiumWording}`);
    noFigures(rec.premiumWording);
    return rec;
  };
  await check("3. Christmas Eve", () => holiday("XMASEV", "2026-12-24", "18:00", "christmas_eve").then(() => undefined));
  await check("4. Christmas Day", () => holiday("XMASDA", "2026-12-25", "12:00", "christmas_day").then(() => undefined));
  await check("5. Boxing Day", async () => {
    await holiday("BOXING", "2026-12-26", "11:00", "boxing_day");
    assert.match(PREMIUM_WORDING.boxing_day!, /Boxing Day/);
  });
  await check("6. a New Year's Eve collection after midnight, and a 4am airport run, both get wording that fits", async () => {
    await holiday("NYENIG", "2027-01-01", "00:30", "new_years_night");
    assert.match(PREMIUM_WORDING.new_years_night!, /early hours of New Year’s Day/);
    // Review of 18 Dec: not every early journey is a collection after a party.
    const early = await event("NYEAIR", { pickupAddress: CH, destinationAddress: "Belfast International Airport (BFS)", date: "2027-01-01", time: "04:00" });
    assert.equal(early.rec.premiumWording, PREMIUM_WORDING.new_years_night);
    assert.doesNotMatch(early.rec.premiumWording, /collection/i, "it doesn't call a 4am airport run a collection");
  });
  await check("6b. New Year's Eve itself", () => holiday("NYEDAY", "2026-12-31", "20:00", "new_years_eve").then(() => undefined));
  await check("7. New Year's Day", () => holiday("NYDDAY", "2027-01-01", "13:00", "new_years_day").then(() => undefined));
  await check("7b. St Patrick's Day, where the settings charge it", () => holiday("STPATS", "2027-03-17", "13:00", "st_patricks_day").then(() => undefined));

  await check("8. a return with only one festive leg names that leg", async () => {
    const out = await event("RETOUT", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2026-12-24", time: "10:00", returnJourney: true, returnDate: "2027-01-05", returnTime: "10:00" });
    assert.equal(engineCharges({ date: "2027-01-05", time: "10:00", pickup: ARMAGH, dropoff: CH }), false);
    assert.equal(out.rec.premiumWording, `${PREMIUM_WORDING.christmas_eve} This applies to your outward journey on Thursday 24 December.`);
    const back = await event("RETBAK", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2026-12-20", time: "10:00", returnJourney: true, returnDate: "2026-12-26", returnTime: "10:00" });
    // The 20th is in the Christmas period: both legs are higher, for different reasons, and each is named.
    const both = engineCharges({ date: "2026-12-20", time: "10:00", pickup: CH, dropoff: ARMAGH });
    if (both) {
      assert.match(back.rec.premiumWording, /This applies to your outward journey on Sunday 20 December\./);
      assert.match(back.rec.premiumWording, /This applies to your return journey on Saturday 26 December\./);
    } else assert.equal(back.rec.premiumWording, RETURN_ONLY_FESTIVE_WORDING);
    const same = await event("RETBTH", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2026-12-24", time: "10:00", returnJourney: true, returnDate: "2026-12-25", returnTime: "18:00" });
    assert.equal(same.rec.premiumWording, `${PREMIUM_WORDING.christmas_eve} This applies to both your outward and return journeys.`);
  });

  // ---------------------------------------------------------------- the quotation form's own rules (9–11)
  await check("9 and 11. the form: an existing message is kept, a changed price must be confirmed", () => {
    const wording = PREMIUM_WORDING.boxing_day!;
    const current = { revision: "r1", fareGbp: 180, wording, overrides: {} };
    assert.equal(withExplanation("", wording), wording);
    assert.equal(withExplanation("Thanks for asking!", wording), `Thanks for asking!\n\n${wording}`, "his words first, untouched");
    assert.equal(withoutExplanation(`Thanks for asking!\n\n${wording}`, wording), "Thanks for asking!");
    const use = { revision: "r1", fareGbp: 180, overrides: {}, inserted: wording };
    const at = (amountGbp: number, confirmed = false, message = `Hello\n\n${wording}`) => checkQuotationForm({ use, current, amountGbp, message, confirmedAtOwnPrice: confirmed });
    assert.equal(at(180).blocked, null);
    assert.match(at(200).blocked!, /isn't the recommended fare/, "raised by hand: the wording isn't vouched for");
    assert.match(at(150).blocked!, /isn't the recommended fare/, "lowered by hand too");
    assert.equal(at(200, true).blocked, null);
    assert.equal(at(200, false, "Hello").blocked, null, "no explanation left, nothing to confirm");
    assert.equal(at(200, false, `Hello ${wording.slice(0, 40)} my own words`).explanationInMessage, false, "edited: his own words");
    assert.deepEqual(quotationBasis(use, `Hello\n\n${wording}`, true), { revision: "r1", overrides: {}, explanation: wording, explanationAtOwnPrice: true });
    assert.deepEqual(quotationBasis(use, "Hello", false), { revision: "r1", overrides: {} });
    assert.equal(quotationBasis(null, "Hello", false), null, "a typed price has no basis");
  });

  await check("10. the form: a recommendation that moved, or changed wording, stops the send", () => {
    const wording = PREMIUM_WORDING.boxing_day!;
    const use = { revision: "r1", fareGbp: 180, overrides: {}, inserted: wording };
    const moved = checkQuotationForm({ use, current: { revision: "r2", fareGbp: 190, wording, overrides: {} }, amountGbp: 180, message: wording, confirmedAtOwnPrice: true });
    assert.equal(moved.stale, true);
    assert.match(moved.blocked!, /changed since you used it/);
    const gone = checkQuotationForm({ use, current: null, amountGbp: 180, message: wording, confirmedAtOwnPrice: true });
    assert.equal(gone.stale, true);
    const reworded = checkQuotationForm({ use: { ...use, revision: "r2" }, current: { revision: "r2", fareGbp: 180, wording: PREMIUM_WORDING.event!, overrides: {} }, amountGbp: 180, message: wording, confirmedAtOwnPrice: false });
    assert.equal(reworded.explanationOutdated, true);
    assert.match(reworded.blocked!, /no longer fits/);
  });

  // ---------------------------------------------------------------- the server, end to end
  await check("preview: the real email, with the price and message, and nothing saved or sent", async () => {
    const { ref: r, rec } = await event("PREVIE", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2026-12-26", time: "11:00" });
    const before = JSON.stringify(stored(r));
    const p = await preview(r, { amountGbp: rec.recommendedFareGbp, validityHours: 48, customerMessage: `Hello\n\n${rec.premiumWording}` });
    assert.equal(p.status, 200, p.text);
    assert.match(p.body.subject, new RegExp(`£${rec.recommendedFareGbp.toFixed(2)}`));
    assert.ok(p.body.html.includes("Boxing Day"), "the explanation is in the rendered email");
    assert.match(p.body.html, />Hello<\/p>/, "his own words and the explanation are separate paragraphs, as he typed them");
    assert.ok(p.body.html.includes("Sample Customer".split(" ")[0]!), "the customer's name");
    assert.ok(p.body.html.includes("#preview") && !/token=|#[A-Za-z0-9_-]{30,}/.test(p.body.html), "the button goes nowhere");
    assert.doesNotMatch(p.body.html, /profit|driver cost|internal/i);
    // The logo and other images: the site's own published files, by absolute address, so they show in any mail app and
    // in the dashboard preview (checked in the owner's browser on 18 Dec 2026).
    const images = [...p.body.html.matchAll(/<img[^>]+src="([^"]+)"/g)].map((m: RegExpMatchArray) => m[1]!);
    assert.ok(images.length > 0, "the email has its logo");
    for (const src of images) {
      assert.match(src, /^https:\/\/www\.myairporttaxini\.co\.uk\//, src);
      assert.ok(existsSync(`public${new URL(src).pathname}`), `${src} is a published file`);
    }
    assert.equal(JSON.stringify(stored(r)), before, "nothing saved");
    assert.equal(quotationEmails(r).length, 0, "nothing sent");
    assert.equal((await preview(r, { amountGbp: 0.5, validityHours: 48, customerMessage: "" })).status, 400, "the send's own checks apply");
    assert.equal((await call("/owner/bespoke-quotes/quote-preview", { reference: r, amountGbp: 100, validityHours: 48 }, {})).status, 401, "owner only");
  });

  await check("send: the fare and wording used are worked out again first; then sent once, as approved", async () => {
    const { ref: r, view, rec } = await event("SENDOK", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2026-12-26", time: "11:00" });
    const message = `Hello\n\n${rec.premiumWording}`;
    const act = { type: "owner_issue_quote", amountGbp: rec.recommendedFareGbp, validityHours: 48, customerMessage: message, basedOn: basis(view, { explanation: rec.premiumWording }) };
    const first = await action(r, stored(r).version, act, "same-click-123");
    assert.equal(first.status, 200, first.text);
    assert.equal(stored(r).quote!.amountGbp, rec.recommendedFareGbp);
    assert.equal(stored(r).quote!.customerMessage, message.trim(), "the message he approved, as he approved it");
    // 12. A double click or a network retry repeats the same request: nothing is sent twice.
    const again = await action(r, first.body.request.version - 1, act, "same-click-123");
    assert.ok(again.status === 200 && again.body.replayed === true, again.text);
    assert.equal(quotationEmails(r).length, 1, "one quotation email");
    // A second, deliberate press of the same quotation is refused until he says he means it (existing rule).
    const twice = await action(r, stored(r).version, act);
    assert.equal(twice.body.code, "identical_quote_open");
    assert.equal(quotationEmails(r).length, 1);
  });

  await check("validity: the email says exactly what the preview said; an old preview is refused", async () => {
    const { ref: r, rec } = await event("VALIDT", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2027-02-10", time: "11:00" });
    const body = { amountGbp: rec.recommendedFareGbp, validityHours: 48, customerMessage: "Hello" };
    const p = (await preview(r, body)).body;
    assert.equal(p.expiresAt, new Date(world.clock + 48 * 3_600_000).toISOString(), "48 hours from now");
    world.clock += 7 * 60_000; // he reads the preview for a few minutes
    const sent = await action(r, stored(r).version, { type: "owner_issue_quote", ...body, expiresAt: p.expiresAt });
    assert.equal(sent.status, 200, sent.text);
    assert.equal(stored(r).quote!.expiresAt, p.expiresAt, "not 7 minutes later than he was shown");
    // Too old to honour, or longer than the validity chosen: refused, nothing sent.
    const { ref: r2 } = await event("VALIDU", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2027-02-10", time: "12:00" });
    const old = await action(r2, stored(r2).version, { type: "owner_issue_quote", ...body, validityHours: 1, expiresAt: new Date(world.clock + 2 * 60_000).toISOString() });
    assert.equal(old.body.code, "preview_out_of_date", old.text);
    const longer = await action(r2, stored(r2).version, { type: "owner_issue_quote", ...body, validityHours: 1, expiresAt: new Date(world.clock + 3 * 3_600_000).toISOString() });
    assert.equal(longer.body.code, "preview_out_of_date");
    assert.equal(quotationEmails(r2).length, 0);
    // Never past the pickup: a near pickup caps the preview and the email alike.
    const { ref: r3, rec: soon } = await event("VALIDP", { pickupAddress: CH, destinationAddress: ARMAGH, date: new Date(world.clock + 86_400_000).toISOString().slice(0, 10), time: "10:00" });
    const capped = (await preview(r3, { amountGbp: soon.recommendedFareGbp ?? 100, validityHours: 168, customerMessage: "" })).body;
    assert.ok(Date.parse(capped.expiresAt) <= Date.parse(`${new Date(world.clock + 86_400_000).toISOString().slice(0, 10)}T10:00:00Z`) + 3_600_000, capped.expiresAt);
  });

  await check("send: a changed request, or changed settings, stop a quotation built on the old fare", async () => {
    const { ref: r, view, rec } = await event("STALEX", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2026-12-24", time: "18:00" });
    edit(r, (x) => { x.journey.time = "19:30"; });
    const act = { type: "owner_issue_quote", amountGbp: rec.recommendedFareGbp, validityHours: 48, customerMessage: rec.premiumWording, basedOn: basis(view, { explanation: rec.premiumWording }) };
    const refused = await action(r, stored(r).version, act);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "recommendation_changed");
    assert.equal(stored(r).quote, undefined, "nothing issued");
    assert.equal(quotationEmails(r).length, 0, "nothing sent");
    // Worked out again, it goes.
    const fresh = (await recommend("bespoke", r, { vehicle: "saloon", passengers: 2, suitcases: 2 })).body;
    const ok = await action(r, stored(r).version, { ...act, basedOn: basis(fresh, { explanation: fresh.recommendation.premiumWording }), customerMessage: fresh.recommendation.premiumWording, amountGbp: fresh.recommendation.recommendedFareGbp });
    assert.equal(ok.status, 200, ok.text);

    const { ref: r2, view: v2, rec: rec2 } = await event("STALES", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2026-12-26", time: "11:00" });
    saveSettings({ ...pricing, version: (pricing.version ?? 0) + 1, specialDateFares: (pricing.specialDateFares ?? []).filter((x: Json) => !String(x.start).includes("12-26")) });
    const moved = await action(r2, stored(r2).version, { type: "owner_issue_quote", amountGbp: rec2.recommendedFareGbp, validityHours: 48, customerMessage: rec2.premiumWording, basedOn: basis(v2, { explanation: rec2.premiumWording }) });
    assert.equal(moved.status, 409, moved.text);
    assert.equal(quotationEmails(r2).length, 0);
    saveSettings(pricing);
  });

  await check("send: wording the fare doesn't support is refused; a changed price needs his confirmation", async () => {
    const { ref: r, view, rec } = await event("WORDNG", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2026-12-26", time: "11:00" });
    const wrong = PREMIUM_WORDING.new_years_eve!;
    const bad = await action(r, stored(r).version, { type: "owner_issue_quote", amountGbp: rec.recommendedFareGbp, validityHours: 48, customerMessage: wrong, basedOn: basis(view, { explanation: wrong }) });
    assert.equal(bad.body.code, "explanation_changed", bad.text);
    const higher = rec.recommendedFareGbp + 25;
    const unconfirmed = await action(r, stored(r).version, { type: "owner_issue_quote", amountGbp: higher, validityHours: 48, customerMessage: rec.premiumWording, basedOn: basis(view, { explanation: rec.premiumWording }) });
    assert.equal(unconfirmed.body.code, "explanation_price", unconfirmed.text);
    assert.equal(quotationEmails(r).length, 0);
    const confirmed = await action(r, stored(r).version, { type: "owner_issue_quote", amountGbp: higher, validityHours: 48, customerMessage: rec.premiumWording, basedOn: basis(view, { explanation: rec.premiumWording, explanationAtOwnPrice: true }) });
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal(stored(r).quote!.amountGbp, higher, "his price, not the recommendation");
    // 9. A price typed by hand, with no recommendation behind it, goes out as before.
    const { ref: r3 } = await event("MANUAL", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2027-02-10", time: "11:00" });
    const manual = await action(r3, stored(r3).version, { type: "owner_issue_quote", amountGbp: 99, validityHours: 48, customerMessage: "Hello" });
    assert.equal(manual.status, 200, manual.text);
  });

  // ---------------------------------------------------------------- after sending (19 Dec 2026)
  // The owner's live test on 18 Dec: once sent, the card lost the vehicle and luggage he had chosen and the form called
  // the fare changed. The choices now stay with the quotation, and only a real change in the fare is reported.
  await check("sent: the vehicle and luggage stay with the quotation, and the card reopens with them", async () => {
    const { ref: r, view, rec } = await event("KEEPAS", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2026-12-26", time: "11:00" });
    // The customer wrote "2 suitcases": with no choices, there is no fare (as on the live dashboard).
    assert.equal((await recommend("bespoke", r)).body.recommendation.recommendedFareGbp, null);
    const sent = await action(r, stored(r).version, { type: "owner_issue_quote", amountGbp: rec.recommendedFareGbp, validityHours: 48, customerMessage: rec.premiumWording, basedOn: basis(view, { explanation: rec.premiumWording }) });
    assert.equal(sent.status, 200, sent.text);
    const kept = stored(r).quote!.smartQuote!;
    assert.deepEqual({ ...kept, enquiryDigest: "x" }, { revision: rec.revision, recommendedFareGbp: rec.recommendedFareGbp, enquiryDigest: "x", overrides: view.overrides });
    assert.match(kept.enquiryDigest, /^[0-9a-f]{64}$/);
    assert.deepEqual(sent.body.request.quote.smartQuote, kept, "the dashboard is told what the quotation was based on");
    const reopened = (await recommend("bespoke", r)).body;
    assert.deepEqual(reopened.overrides, view.overrides, "vehicle, passengers and suitcases as sent");
    assert.equal(reopened.choicesDropped, false);
    assert.equal(reopened.recommendation.revision, rec.revision, "the same fare, so nothing is reported as changed");
    assert.equal(reopened.recommendation.recommendedFareGbp, rec.recommendedFareGbp);
    // Owner only: none of it reaches the customer's page (or anything built from it).
    const customer = JSON.stringify(toBespokeQuotePublicView(stored(r), new Date(world.clock)));
    assert.doesNotMatch(customer, /smartQuote|revision|enquiryDigest|overrides|suitcases/);
  });

  await check("sent: a genuine change in the fare afterwards is still seen, and still stops a send on the old fare", async () => {
    const { ref: r, view, rec } = await event("KEEPCH", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2026-12-26", time: "11:00" });
    assert.equal((await action(r, stored(r).version, { type: "owner_issue_quote", amountGbp: rec.recommendedFareGbp, validityHours: 48, customerMessage: "", basedOn: basis(view) })).status, 200);
    saveSettings({ ...pricing, version: (pricing.version ?? 0) + 1, specialDateFares: (pricing.specialDateFares ?? []).filter((x: Json) => !String(x.start).includes("12-26")) });
    try {
      const after = (await recommend("bespoke", r)).body;
      assert.deepEqual(after.overrides, view.overrides, "same choices as sent");
      assert.notEqual(after.recommendation.revision, rec.revision);
      assert.notEqual(after.recommendation.recommendedFareGbp, rec.recommendedFareGbp, "the new fare differs from the one the quotation was based on");
      assert.equal(stored(r).quote!.smartQuote!.recommendedFareGbp, rec.recommendedFareGbp, "what was sent is unchanged");
      const old = await action(r, stored(r).version, { type: "owner_issue_quote", amountGbp: rec.recommendedFareGbp + 1, validityHours: 48, customerMessage: "", basedOn: basis(view) });
      assert.equal(old.body.code, "recommendation_changed", old.text);
      assert.equal(quotationEmails(r).length, 1);
    } finally {
      saveSettings(pricing);
    }
  });

  await check("sent: a typed price keeps no recommendation, and a browser can't supply one", async () => {
    const { ref: r, view, rec } = await event("KEEPMN", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2027-02-10", time: "11:00" });
    const forged = { revision: "forged", recommendedFareGbp: 1, enquiryDigest: "a".repeat(64), overrides: { vehicle: "minibus" } };
    const manual = await action(r, stored(r).version, { type: "owner_issue_quote", amountGbp: 99, validityHours: 48, customerMessage: "Hello", smartQuote: forged });
    assert.equal(manual.status, 200, manual.text);
    assert.equal(stored(r).quote!.smartQuote, undefined);
    // Based on the fare, a forged basis alongside is ignored: the server keeps only what it checked itself.
    const based = await action(r, stored(r).version, { type: "owner_issue_quote", amountGbp: rec.recommendedFareGbp, validityHours: 48, customerMessage: "", basedOn: basis(view), smartQuote: forged });
    assert.equal(based.status, 200, based.text);
    assert.equal(stored(r).quote!.smartQuote!.revision, rec.revision);
    // A new quotation typed by hand replaces it: the card no longer claims the quotation was based on a fare.
    const again = await action(r, stored(r).version, { type: "owner_issue_quote", amountGbp: 120, validityHours: 48, customerMessage: "Revised" });
    assert.equal(again.status, 200, again.text);
    assert.equal(stored(r).quote!.smartQuote, undefined);
  });

  await check("sent: his later private price wins; changed customer details start again", async () => {
    const { ref: r, view, rec } = await event("KEEPDC", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2027-02-10", time: "11:00" });
    assert.equal((await action(r, stored(r).version, { type: "owner_issue_quote", amountGbp: rec.recommendedFareGbp, validityHours: 48, customerMessage: "", basedOn: basis(view) })).status, 200);
    world.clock += 60_000;
    const estate = { vehicle: "estate", passengers: 2, suitcases: 2 };
    const e = (await recommend("bespoke", r, estate)).body;
    const saved = await call("/owner/fare-recommendation/decision", {
      source: "bespoke", reference: r, overrides: estate, enquiryDigest: e.recommendation.enquiryDigest, expectedRevision: e.recommendation.revision,
      confirmedChecks: e.recommendation.checks.map((c: Json) => c.code), expectedVersion: 0, action: "approve",
    });
    assert.equal(saved.status, 200, saved.text);
    assert.equal((await recommend("bespoke", r)).body.overrides.vehicle, "estate", "the newer private price's choices");
    edit(r, (x) => { x.journey.time = "12:30"; });
    const changed = (await recommend("bespoke", r)).body;
    assert.equal(changed.choicesDropped, true, "the customer's details changed: choices start again");
    assert.deepEqual(changed.overrides, {});
  });

  await check("13. missing journey details or a switched-off feature never send a guessed fare", async () => {
    const { rec } = await event("NOTIME", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2026-12-26", time: "" });
    assert.equal(rec.recommendedFareGbp, null);
    assert.equal(rec.premiumWording, null);
    world.routesDown = true;
    world.clock += 11 * 60_000; // past the remembered routes
    const { rec: down } = await event("NOROUT", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2026-12-26", time: "11:00" });
    world.routesDown = false;
    assert.equal(down.recommendedFareGbp, null, "no route, no fare");
    const { ref: r, view, rec: ok } = await event("FLAGOF", { pickupAddress: CH, destinationAddress: ARMAGH, date: "2026-12-26", time: "11:00" });
    env.OWNER_FARE_RECOMMENDATIONS = "0";
    const off = await action(r, stored(r).version, { type: "owner_issue_quote", amountGbp: ok.recommendedFareGbp, validityHours: 48, customerMessage: "", basedOn: basis(view) });
    env.OWNER_FARE_RECOMMENDATIONS = "1";
    assert.equal(off.body.code, "recommendation_off");
    assert.equal(quotationEmails(r).length, 0);
    const junk = await action(r, stored(r).version, { type: "owner_issue_quote", amountGbp: ok.recommendedFareGbp, validityHours: 48, customerMessage: "", basedOn: { revision: 7 } });
    assert.equal(junk.status, 400);
  });

  console.log(`${passed} checks passed${LIVE ? " (owner's live settings)" : ""}`);
}

void OWNER;
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
