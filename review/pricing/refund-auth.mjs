// Read-only: unauthorised calls to the Stripe test-mode Refund Test routes. No key is sent or used.
const PREVIEW = "https://reimagined-octo-meme-sa-preview.cgr28.workers.dev";
const LIVE = "https://reimagined-octo-meme.cgr28.workers.dev";
const H = { Origin: "https://www.myairporttaxini.co.uk", "Content-Type": "application/json" };
for (const [label, base] of [["preview", PREVIEW], ["live", LIVE]]) {
  for (const [action, method, extra] of [["list", "GET", {}], ["checkout", "POST", {}], ["refund", "POST", { reference: "RT-20261205000000-ABCDEF", amount: 1 }], ["confirm", "POST", { sessionId: "cs_live_x" }]]) {
    for (const [who, headers] of [["no-key", H], ["wrong-key", { ...H, "X-Owner-Key": "not-the-owner-key" }]]) {
      const r = await fetch(`${base}/paid-bookings/refund-test/stripe/${action}`, { method, headers, body: method === "GET" ? undefined : JSON.stringify(extra) });
      const t = (await r.text()).slice(0, 90).replace(/\s+/g, " ");
      console.log("AUTH", JSON.stringify({ label, action, who, status: r.status, body: t }));
    }
  }
}
const sumup = await fetch(`${PREVIEW}/paid-bookings/refund-test/checkout`, { method: "POST", headers: H, body: "{}" });
console.log("AUTH", JSON.stringify({ label: "preview", action: "legacy-sumup-checkout", who: "no-key", status: sumup.status }));
