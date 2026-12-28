/**
 * Accommodation Partner Programme store — Cloudflare Durable Object, one instance ("main").
 *
 * Partners, their photos, the programme switch, and the quotations and bookings made through each link. One request
 * at a time and strongly consistent, so suspending or revoking a link takes effect on the very next request.
 * It makes no network requests. Only accommodation-partners.ts calls it.
 */
import {
  activationBlockers, DEFAULT_PARTNER_SETTINGS, newPartnerToken, publicListing,
  type Partner, type PartnerApplication, type PartnerBooking, type PartnerLocation, type PartnerQuote, type PartnerSettings,
  type PartnerTotals, type PartnerWebsiteCheck, type PublicPartnerListing,
} from "../shared/accommodation-partners";

export const PARTNER_STORE = "main";
export const MAX_PARTNER_PHOTO_BYTES = 1_200_000;
const MAX_PARTNERS = 500;
const MAX_QUOTES = 5000;
const QUOTE_KEEP_MS = 400 * 86_400_000;
const PER_VISITOR_PER_HOUR = 5;
const ALL_PER_DAY = 60;

const PARTNER = "partner:";
const PHOTO = "photo:";
const TOKEN = "token:";
const QUOTE = "quote:";
const BOOKING = "booking:";
const COUNT = "count:";
const SETTINGS = "settings";
const RECENT = "recent-applications";

export type PartnerStep = "approve" | "decline" | "activate" | "suspend" | "revoke" | "new-link" | "list" | "unlist" | "confirm-address";
export type PartnerOp =
  | { op: "apply"; application: PartnerApplication; photo: string | null; visitor: string }
  | { op: "overview" }
  | { op: "by-token"; token: string }
  | { op: "get"; id: string }
  | { op: "step"; id: string; step: PartnerStep }
  | { op: "edit"; id: string; application: PartnerApplication }
  | { op: "location"; id: string; location: PartnerLocation }
  | { op: "website-check"; id: string; token: string | null; check: PartnerWebsiteCheck }
  | { op: "settings"; settings: Partial<PartnerSettings> }
  | { op: "quote"; quote: PartnerQuote }
  | { op: "booking"; booking: PartnerBooking }
  | { op: "listings" }
  | { op: "photo"; id: string; publicOnly: boolean };

type Reply = { status: number; body: Record<string, unknown> };
const ok = (body: Record<string, unknown> = {}): Reply => ({ status: 200, body: { ok: true, ...body } });
const fail = (status: number, error: string, extra: Record<string, unknown> = {}): Reply => ({ status, body: { error, ...extra } });
const newId = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);
const r2 = (n: number) => Math.round(n * 100) / 100;

export class AccommodationPartners {
  constructor(
    private readonly state: DurableObjectState,
    _env: unknown,
  ) {}

  async fetch(request: Request): Promise<Response> {
    let body: PartnerOp;
    try {
      body = (await request.json()) as PartnerOp;
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400 });
    }
    const r = await this.state.blockConcurrencyWhile(() => this.run(body, new Date()));
    return Response.json(r.body, { status: r.status });
  }

  private async settings(): Promise<PartnerSettings> {
    return { ...DEFAULT_PARTNER_SETTINGS, ...((await this.state.storage.get<PartnerSettings>(SETTINGS)) ?? {}) };
  }
  private async partners(): Promise<Partner[]> {
    return [...(await this.state.storage.list<Partner>({ prefix: PARTNER })).values()];
  }

  async run(body: PartnerOp, now: Date): Promise<Reply> {
    const s = this.state.storage;
    const at = now.toISOString();
    const save = async (p: Partner, what: string): Promise<Reply> => {
      const next: Partner = { ...p, updatedAt: at, log: [...p.log, { at, what }].slice(-60) };
      await s.put(PARTNER + p.id, next);
      return ok({ partner: next, blockers: activationBlockers(next) });
    };
    const missing = fail(404, "That partner no longer exists.");

    switch (body.op) {
      case "apply": {
        const recent = ((await s.get<Array<{ at: number; v: string }>>(RECENT)) ?? []).filter((r) => now.getTime() - r.at < 86_400_000);
        const mine = recent.filter((r) => r.v === body.visitor && now.getTime() - r.at < 3_600_000);
        if (mine.length >= PER_VISITOR_PER_HOUR || recent.length >= ALL_PER_DAY) return fail(429, "Too many applications just now. Please try again later, or email us.");
        const all = await this.partners();
        // Pressing the button twice, or applying again while we are still looking at it, doesn't make a second record.
        const same = all.find((p) => p.status === "applied" && p.email.toLowerCase() === body.application.email.toLowerCase() && p.businessName.toLowerCase() === body.application.businessName.toLowerCase());
        if (same) return ok({ id: same.id, duplicate: true });
        if (all.length >= MAX_PARTNERS) return fail(503, "Applications are full just now. Please email us.");
        let photoId: string | null = null;
        if (body.photo) {
          let bytes: Uint8Array;
          try {
            bytes = Uint8Array.from(atob(body.photo), (c) => c.charCodeAt(0));
          } catch {
            return fail(422, "That photograph couldn’t be read. Please choose a different one.");
          }
          // The form re-draws every photograph as a JPEG first, which also removes its location data.
          if (bytes.length > MAX_PARTNER_PHOTO_BYTES) return fail(413, "That photograph is too large. Please choose a smaller one.");
          if (!(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) return fail(422, "That photograph couldn’t be read. Please choose a different one.");
          photoId = newId();
          await s.put(PHOTO + photoId, bytes);
        }
        const partner: Partner = {
          ...body.application, id: newId(), status: "applied", createdAt: at, updatedAt: at, photoId, location: null, addressConfirmed: false,
          token: null, websiteCheck: null, listed: false, log: [{ at, what: "Applied on the website" }],
        };
        await s.put({ [PARTNER + partner.id]: partner, [RECENT]: [...recent, { at: now.getTime(), v: body.visitor }] });
        return ok({ id: partner.id });
      }

      case "overview": {
        const partners = (await this.partners()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        const quotes = [...(await s.list<PartnerQuote>({ prefix: QUOTE })).values()].sort((a, b) => b.at.localeCompare(a.at));
        const bookings = [...(await s.list<PartnerBooking>({ prefix: BOOKING })).values()].sort((a, b) => b.at.localeCompare(a.at));
        const counts = await s.list<number>({ prefix: COUNT });
        const totals: Record<string, PartnerTotals> = {};
        for (const p of partners) {
          const mine = bookings.filter((b) => b.partnerId === p.id);
          totals[p.id] = {
            quotations: counts.get(COUNT + p.id) ?? 0,
            bookings: mine.length,
            discountsGbp: r2(mine.reduce((n, b) => n + b.discountGbp, 0)),
            revenueGbp: r2(mine.reduce((n, b) => n + b.totalGbp, 0)),
          };
        }
        return ok({ settings: await this.settings(), partners: partners.map((p) => ({ ...p, blockers: activationBlockers(p) })), totals, quotes: quotes.slice(0, 300), bookings });
      }

      case "by-token": {
        const id = await s.get<string>(TOKEN + body.token);
        const partner = id ? await s.get<Partner>(PARTNER + id) : undefined;
        return ok({ partner: partner && partner.token === body.token ? partner : null, settings: await this.settings() });
      }
      case "get": {
        const p = await s.get<Partner>(PARTNER + body.id);
        return p ? ok({ partner: p }) : missing;
      }

      case "step": {
        const p = await s.get<Partner>(PARTNER + body.id);
        if (!p) return missing;
        const issue = async (): Promise<string> => {
          if (p.token) await s.delete(TOKEN + p.token);
          const token = newPartnerToken();
          await s.put(TOKEN + token, p.id);
          return token;
        };
        switch (body.step) {
          case "approve":
            if (!["applied", "declined", "revoked"].includes(p.status)) return fail(409, "This partner is already approved.");
            // A new link starts from nothing: a check made against an earlier link doesn't carry over.
            return save({ ...p, status: "approved", token: await issue(), websiteCheck: null }, "Approved. Booking link created (not active yet)");
          case "decline":
            if (p.status !== "applied") return fail(409, "Only a new application can be declined.");
            return save({ ...p, status: "declined", listed: false }, "Application declined");
          case "confirm-address":
            if (!p.location) return fail(409, "Find the address first.");
            return save({ ...p, addressConfirmed: true }, "Address confirmed");
          case "activate": {
            if (p.status === "active") return ok({ partner: p, blockers: [] });
            const blockers = activationBlockers(p);
            if (blockers.length) return fail(409, blockers[0], { blockers });
            return save({ ...p, status: "active" }, "Link activated");
          }
          case "suspend":
            if (p.status !== "active") return fail(409, "Only an active link can be suspended.");
            return save({ ...p, status: "suspended" }, "Link suspended");
          case "revoke":
            if (!p.token) return fail(409, "This partner has no link to revoke.");
            await s.delete(TOKEN + p.token);
            return save({ ...p, status: "revoked", token: null, websiteCheck: null, listed: false }, "Link revoked. The old link can never work again");
          case "new-link":
            if (!p.token) return fail(409, "Approve the application first.");
            return save({ ...p, status: "approved", token: await issue(), websiteCheck: null }, "New link created. The old link stopped working");
          case "list":
            if (!["approved", "active", "suspended"].includes(p.status)) return fail(409, "Approve the application first.");
            return save({ ...p, listed: true }, "Listing shown on the website");
          case "unlist":
            return save({ ...p, listed: false }, "Listing hidden");
          default:
            return fail(400, "Unknown request.");
        }
      }
      case "edit": {
        const p = await s.get<Partner>(PARTNER + body.id);
        if (!p) return missing;
        const moved = p.address !== body.application.address || p.businessName !== body.application.businessName;
        const newSite = p.website !== body.application.website;
        // The discount rests on the address and the website check, so changing either switches the link off until both are done again.
        const off = p.status === "active" && (moved || newSite);
        return save(
          { ...p, ...body.application, ...(moved ? { location: null, addressConfirmed: false } : {}), ...(newSite ? { websiteCheck: null } : {}), ...(off ? { status: "suspended" as const } : {}) },
          off ? "Details changed. Link suspended until it is checked again" : "Details changed",
        );
      }
      case "location": {
        const p = await s.get<Partner>(PARTNER + body.id);
        if (!p) return missing;
        return save({ ...p, location: body.location, addressConfirmed: false, ...(p.status === "active" ? { status: "suspended" as const } : {}) }, "Address found on the map");
      }
      case "website-check": {
        const p = await s.get<Partner>(PARTNER + body.id);
        if (!p) return missing;
        // The link changed while their page was being read: that result is about the old link.
        if (p.token !== body.token) return fail(409, "The booking link changed during the check. Check again.");
        const c = body.check;
        // A later check that fails is reported but doesn't switch off a working link by itself; one slow page would cut guests off.
        const keep = !c.siteLinkFound && p.status === "active" && p.websiteCheck?.siteLinkFound;
        const websiteCheck = keep ? { ...p.websiteCheck!, note: `${c.note} (checked ${at.slice(0, 10)}). The link stays active; suspend it if they have removed our link.` } : c;
        return save({ ...p, websiteCheck }, c.siteLinkFound ? (c.method === "owner" ? "Website link confirmed by you" : "Website link found on their website") : "Website link not found");
      }

      case "settings": {
        const cur = await this.settings();
        const next: PartnerSettings = {
          discountsLive: typeof body.settings.discountsLive === "boolean" ? body.settings.discountsLive : cur.discountsLive,
          useExcludedDates: typeof body.settings.useExcludedDates === "boolean" ? body.settings.useExcludedDates : cur.useExcludedDates,
          updatedAt: at,
        };
        await s.put(SETTINGS, next);
        return ok({ settings: next });
      }

      case "quote": {
        const q = body.quote;
        if (!(await s.get<Partner>(PARTNER + q.partnerId))) return missing;
        const key = `${QUOTE}${q.partnerId}:${q.key}`;
        // The same journey looked at again is the same quotation.
        const seen = await s.get<PartnerQuote>(key);
        await s.put(key, { ...q, at: seen?.at ?? at });
        if (!seen) {
          await s.put(COUNT + q.partnerId, ((await s.get<number>(COUNT + q.partnerId)) ?? 0) + 1);
          const all = [...(await s.list<PartnerQuote>({ prefix: QUOTE }))].sort((a, b) => a[1].at.localeCompare(b[1].at));
          const old = all.filter(([, v], i) => now.getTime() - Date.parse(v.at) > QUOTE_KEEP_MS || i < all.length - MAX_QUOTES).map(([k]) => k);
          if (old.length) await s.delete(old.slice(0, 100));
        }
        return ok({ recorded: !seen });
      }
      case "booking": {
        const key = BOOKING + body.booking.paymentReference;
        if (await s.get(key)) return ok({ recorded: false });
        await s.put(key, { ...body.booking, at });
        return ok({ recorded: true });
      }

      case "listings": {
        const listings = (await this.partners()).map(publicListing).filter((l): l is PublicPartnerListing => l !== null);
        return ok({ listings: listings.sort((a, b) => a.name.localeCompare(b.name)), discountsLive: (await this.settings()).discountsLive });
      }
      case "photo": {
        if (body.publicOnly && !(await this.partners()).some((p) => p.photoId === body.id && publicListing(p))) return fail(404, "Not found");
        const bytes = await s.get<Uint8Array>(PHOTO + body.id);
        if (!bytes) return fail(404, "Not found");
        let bin = "";
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return ok({ base64: btoa(bin) });
      }
      default:
        return fail(400, "Unknown request.");
    }
  }
}
