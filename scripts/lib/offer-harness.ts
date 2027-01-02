/**
 * The website's 10% saved-quote offer run through the real Worker code (issue #1407), for
 * check-website-saved-quote-offer.ts and the browser check. Built on the fare explanation harness:
 * storage is in memory, D1 is SQLite with the real migration, and the map, email, WhatsApp and card
 * services are stand-ins that only record what they were asked. Any other outside call is refused.
 */
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { PromotionalOfferChoices } from "../../shared/promotional-offer";
import { DEFAULT_PROMO_SETTINGS, type PromoSettings } from "../../shared/promo-code";
import { savePromoSettings, type PromoDb } from "../../workers/addresses/src/promo-store";
import { savePromotionalOfferSettings } from "../../workers/addresses/src/promotional-offer-store";
import { isolatedShortNoticeCoordinator } from "../fixtures/payment-coordinator";
import { channelEnv, installOutsideStandIns } from "./fare-explanation-harness";

const own = new DatabaseSync(":memory:");
export function d1(db: DatabaseSync): PromoDb {
  // The database's own clock follows the test's. Everything else strftime is asked goes to SQLite's own, untouched.
  db.function("strftime", { varargs: true }, (...args: unknown[]) => {
    const at = args[1] === "now" ? new Date(Date.now()).toISOString() : args[1];
    return (own.prepare("SELECT strftime(?, ?) AS at").get(args[0] as string, at as string) as { at: string | null }).at;
  });
  const make = (sql: string, values: unknown[] = []): ReturnType<PromoDb["prepare"]> => ({
    bind: (...v: unknown[]) => make(sql, v),
    first: async <T>() => (db.prepare(sql).get(...(values as never[])) as T) ?? null,
    all: async <T>() => ({ results: db.prepare(sql).all(...(values as never[])) as T[] }),
    run: async () => db.prepare(sql).run(...(values as never[])),
  });
  return { prepare: (sql: string) => make(sql) };
}

/** Moves the Worker's clock, for deadlines. */
const RealDate = Date;
let shiftMs = 0;
export const clock = { get shift() { return shiftMs; }, set shift(ms: number) { shiftMs = ms; } };
class ClockDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(RealDate.now() + shiftMs);
    else super(...(args as [string]));
  }
  static now() { return RealDate.now() + shiftMs; }
}

export type Sent = { to: string; subject: string; text: string; html: string };
export const emails: Sent[] = [];
export const whatsApps: { to: string; template: string; params: string[]; button: string }[] = [];
export const checkouts: { id: string; amount: number; reference: string }[] = [];
/** Next answers: a status refuses, "network" gives no answer. Empty: accepted. */
export const emailAnswers: Array<number | "network"> = [];
export const whatsAppAnswers: Array<number | "network"> = [];
export const cardAnswers: Array<number | "network"> = [];

export function installOfferStandIns(): void {
  globalThis.Date = ClockDate as DateConstructor;
  installOutsideStandIns();
  const map = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : null;
    const url = String(request ? request.url : input);
    const method = request?.method ?? init?.method ?? "GET";
    const text = async () => (request ? request.text() : String(init?.body ?? ""));
    const answer = (queue: Array<number | "network">) => {
      const next = queue.shift();
      if (next === "network") throw new Error("socket closed");
      return next ? Response.json({ error: { message: "refused" }, message: "refused" }, { status: next }) : null;
    };
    if (url.includes("api.resend.com")) {
      const refused = answer(emailAnswers);
      if (refused) return refused;
      const body = JSON.parse(await text()) as { to: string | string[]; subject: string; text?: string; html?: string };
      emails.push({ to: String(body.to), subject: body.subject, text: body.text ?? "", html: body.html ?? "" });
      return Response.json({ id: `email-${emails.length}` });
    }
    if (url.includes("/v1/configs/templates")) {
      return Response.json({ waba_templates: [{ name: "mat_web_quote_link", status: "approved", language: "en_GB" }, { name: "mat_quote_offer", status: whatsAppOffer.status, language: "en_GB" }] });
    }
    if (url.endsWith("/messages")) {
      const refused = answer(whatsAppAnswers);
      if (refused) return refused;
      const body = JSON.parse(await text()) as { to: string; template: { name: string; components: { type: string; parameters: { text?: string }[] }[] } };
      const part = (type: string) => body.template.components.find((c) => c.type === type)?.parameters.map((p) => String(p.text)) ?? [];
      whatsApps.push({ to: body.to, template: body.template.name, params: part("body"), button: part("button")[0] ?? "" });
      return Response.json({ messages: [{ id: `wamid.${whatsApps.length}` }] });
    }
    if (url.includes("api.sumup.com") && method === "POST") {
      const refused = answer(cardAnswers);
      if (refused) return refused;
      const body = JSON.parse(await text()) as { amount: number; checkout_reference: string };
      const id = `isolated-${checkouts.length + 1}`;
      checkouts.push({ id, amount: body.amount, reference: body.checkout_reference });
      return Response.json({ id, checkout_reference: body.checkout_reference, hosted_checkout_url: `https://checkout.sumup.com/${id}`, status: "PENDING", amount: body.amount }, { status: 201 });
    }
    if (url.includes("api.sumup.com")) {
      const made = checkouts.find((c) => url.includes(c.id));
      if (!made) return Response.json({}, { status: 404 });
      const paid = paidIds.has(made.id);
      return Response.json({ id: made.id, checkout_reference: made.reference, status: paid ? "PAID" : closedIds.has(made.id) ? "EXPIRED" : "PENDING", amount: made.amount, currency: "GBP", ...(paid ? { transactions: [{ id: `t-${made.id}`, transaction_code: `c-${made.id}`, status: "SUCCESSFUL" }] } : {}) });
    }
    return map(input as never, init);
  }) as typeof fetch;
}
export const paidIds = new Set<string>();
/** Payment pages that closed unpaid. */
export const closedIds = new Set<string>();
/** What WhatsApp says about the offer's own message. */
export const whatsAppOffer = { status: "approved" };
/** The owner's promotion dates to avoid, in the tests: one Christmas, and no end date. */
export const CHRISTMAS = { from: "2027-12-14", to: "2028-01-05", label: "Christmas & New Year" };

export const OWNER_KEY = "test-owner-key";
export const ON: PromotionalOfferChoices = { website: "on", minutes: 24 * 60, minimumVehicleFareGbp: 0, endsAt: null };

export async function offerEnv(settings: Partial<PromotionalOfferChoices> | null = {}, options: { migrated?: boolean; promoSettings?: PromoSettings; secret?: string } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  if (options.migrated !== false) sqlite.exec(readFileSync("workers/addresses/migrations/driver-db/0010_promotional_offers.sql", "utf8"));
  sqlite.exec(readFileSync("workers/addresses/migrations/driver-db/0005_promo_codes.sql", "utf8"));
  const db = d1(sqlite);
  await savePromoSettings(db, options.promoSettings ?? { ...DEFAULT_PROMO_SETTINGS, blackoutDates: [CHRISTMAS], journeyBefore: null }, new Date());
  if (settings) await savePromotionalOfferSettings(db, { ...ON, ...settings }, new Date());
  const env = {
    ...(await channelEnv({}, { driveCharge: true, liveHolidays: true })),
    DRIVER_DB: db,
    SHORT_NOTICE_DECISION_COORDINATOR: isolatedShortNoticeCoordinator(),
    QUOTE_RECEIPT_SECRET: "test-only-quote-receipt-secret",
    SAVED_QUOTE_OFFER_HASH_SECRET: options.secret ?? "test-only-offer-key-0123456789-0123456789",
    OWNER_ACCESS_KEY: OWNER_KEY,
    WHATSAPP_PROVIDER: "360dialog",
    RESEND_API_KEY: "test-email",
    SUMUP_API_KEY: "test-card",
    SUMUP_MERCHANT_CODE: "test-merchant",
    BOOKING_TO_EMAIL: "owner@example.invalid",
    BOOKING_FROM_EMAIL: "bookings@example.invalid",
    PUBLIC_SITE_ORIGIN: "https://www.myairporttaxini.co.uk",
  };
  return Object.assign(env, { sqlite });
}
export type OfferEnv = Awaited<ReturnType<typeof offerEnv>>;
