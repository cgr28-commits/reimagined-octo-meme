// Read-only: when were the owner pricing settings last saved, and what do the last audit entries say?
const W = "https://reimagined-octo-meme.cgr28.workers.dev";
const r = await fetch(`${W}/owner/pricing`, { headers: { "X-Owner-Key": process.env.OWNER_ACCESS_KEY ?? "" } });
const j = await r.json().catch(() => ({}));
console.log(`owner pricing: HTTP ${r.status}; settings.updatedAt ${j.settings?.updatedAt}; isDefault ${JSON.stringify(j.settings) === JSON.stringify(j.defaults)}`);
const audit = Array.isArray(j.audit) ? j.audit : j.audit?.entries ?? [];
console.log(`audit entries: ${audit.length}`);
for (const a of audit.slice(0, 8)) console.log(`audit ${JSON.stringify(a).slice(0, 700)}`);
const s = j.settings ?? {};
console.log(`settings keys: ${Object.keys(s).join(",")}`);
for (const k of Object.keys(s)) { const v = JSON.stringify(s[k]); if (/surcharge|night|weekend|christmas|special|event|bfs|minimum|saloon|formula/i.test(k)) console.log(`${k}: ${v.slice(0, 900)}`); }
