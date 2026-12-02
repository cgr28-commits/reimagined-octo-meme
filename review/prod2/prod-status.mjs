// GENUINE read-only production status: payment provider (Stripe) configuration, saved-quote
// settings, public pricing, and that Stripe.js is reachable. GET requests only.
import fs from "node:fs";
const W = "https://reimagined-octo-meme.cgr28.workers.dev"; const OUT = process.env.OUT || "test-results/prod2"; fs.mkdirSync(OUT, { recursive: true });
const get = async (u) => { try { const r = await fetch(u, { headers: { origin: "https://www.myairporttaxini.co.uk" } }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t.slice(0, 200); } return { status: r.status, body: j }; } catch (e) { return { error: String(e) }; } };
const out = {
  providerStatus: await get(`${W}/payments/provider-status`),
  savedQuoteSettings: await get(`${W}/saved-quotes/settings`),
  stripeJs: await fetch("https://js.stripe.com/v3/", { method: "HEAD" }).then(r => r.status).catch(e => String(e)),
  site: await fetch("https://www.myairporttaxini.co.uk/").then(async r => ({ status: r.status, split: (await r.text()).includes("data-desktop-split") })).catch(e => String(e)),
};
const pr = await get(`${W}/pricing/public`); out.pricingPublic = { status: pr.status, keys: pr.body && typeof pr.body === "object" ? Object.keys(pr.body).slice(0, 25) : pr.body };
fs.writeFileSync(`${OUT}/status.json`, JSON.stringify(out, null, 2)); console.log(JSON.stringify(out, null, 2));
