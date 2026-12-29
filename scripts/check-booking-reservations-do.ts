/**
 * Smart Journey Stage 2a: the reservations Durable Object on the real Cloudflare runtime
 * (workerd via Miniflare, in-memory, isolated — no live storage, no network).
 *
 * Fires many simultaneous requests at one ledger to prove the race protection, and runs the
 * payment-confirmation, expiry and source-change paths end to end through the class.
 *
 * Run: npx tsx scripts/check-booking-reservations-do.ts
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { build } from "esbuild";

const MINIFLARE = "workers/addresses/node_modules/miniflare/dist/src/index.js";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};

async function main() {
  if (!existsSync(MINIFLARE)) {
    console.log("SKIP  Miniflare is not installed (npm ci --prefix workers/addresses); the pure rule checks still run in check-booking-reservations.ts");
    return;
  }
  const { Miniflare } = (await import(`../${MINIFLARE}`)) as typeof import("miniflare");

  // Bundle the real class with a tiny entry that forwards to one resource's ledger.
  const bundled = await build({
    stdin: {
      contents: `
        export { BookingReservations } from "./workers/addresses/src/booking-reservations-do";
        import { reservationLedger } from "./workers/addresses/src/booking-reservations-do";
        export default {
          async fetch(request, env) {
            const url = new URL(request.url);
            const stub = env.BOOKING_RESERVATIONS.get(env.BOOKING_RESERVATIONS.idFromName("fleet"));
            if (url.pathname === "/client-list") {
              return Response.json(await reservationLedger(env.BOOKING_RESERVATIONS).list(0, 9e15, url.searchParams.get("driver") || undefined));
            }
            return stub.fetch("https://booking-reservations/op", { method: "POST", headers: { "Content-Type": "application/json" }, body: await request.text() });
          },
        };`,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    write: false,
    logLevel: "silent",
  });

  const mf = new Miniflare({
    modules: true,
    cf: false, // no lookup of Cloudflare's own details over the internet
    script: bundled.outputFiles[0].text,
    compatibilityDate: "2024-09-23",
    durableObjects: { BOOKING_RESERVATIONS: { className: "BookingReservations", useSQLite: true } },
    // The test clock is honoured only because this isolated harness sets it.
    bindings: { RESERVATIONS_TEST_CLOCK: "1" },
  });

  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const NOW = Date.now();
  const DAY = NOW + 24 * HOUR;
  const op = async (body: Record<string, unknown>) => {
    const r = await mf.dispatchFetch(`http://localhost/op`, { method: "POST", body: JSON.stringify({ nowMs: NOW, driver: "owner", vehicle: "owner-car", ...body }) });
    return (await r.json()) as any;
  };

  try {
    // ── 50 customers press Pay on the same empty journey at the same moment ──────────────
    {
      const results = await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          op({ op: "hold", idempotencyKey: `race-${i}`, kind: "smart_journey", opportunityId: "opp-race", sourceRefs: ["SRC-1"], startMs: DAY + (i % 5) * 10 * MIN, endMs: DAY + HOUR, holdMs: 30 * MIN }),
        ),
      );
      const winners = results.filter((r) => r.ok);
      assert.equal(winners.length, 1, `exactly one winner, got ${winners.length}`);
      assert.ok(results.filter((r) => !r.ok).every((r) => r.code === "opportunity_taken" || r.code === "time_taken"));
      ok("real runtime: 50 simultaneous checkouts for one empty journey — exactly one holds it");
    }

    // ── 40 simultaneous ordinary and Smart Journey checkouts for overlapping times ───────
    {
      const results = await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          op(
            i % 2
              ? { op: "hold", idempotencyKey: `mix-${i}`, kind: "booking", startMs: DAY + 3 * HOUR + i * MIN, endMs: DAY + 5 * HOUR, holdMs: 30 * MIN }
              : { op: "hold", idempotencyKey: `mix-${i}`, kind: "smart_journey", opportunityId: `opp-mix-${i}`, sourceRefs: ["SRC-2"], startMs: DAY + 3 * HOUR + i * MIN, endMs: DAY + 4 * HOUR + 30 * MIN, holdMs: 30 * MIN },
          ),
        ),
      );
      assert.equal(results.filter((r) => r.ok).length, 1, "only one of the overlapping claims wins");
      ok("real runtime: 40 simultaneous overlapping ordinary and Smart Journey checkouts — exactly one wins the time");
    }

    // ── Double-clicks and duplicate webhooks ────────────────────────────────────────────
    {
      const clicks = await Promise.all(
        Array.from({ length: 10 }, () => op({ op: "hold", idempotencyKey: "same-checkout", kind: "booking", startMs: DAY + 8 * HOUR, endMs: DAY + 9 * HOUR, holdMs: 30 * MIN, checkoutId: "cs_test_dup" })),
      );
      assert.ok(clicks.every((r) => r.ok));
      assert.equal(new Set(clicks.map((r) => r.reservation.id)).size, 1, "ten clicks, one hold");
      const webhooks = await Promise.all(Array.from({ length: 20 }, () => op({ op: "confirm", checkoutId: "cs_test_dup", paymentReference: "PAY-DUP" })));
      assert.equal(webhooks.filter((r) => r.ok && r.outcome === "confirmed").length, 1, "one confirmation");
      assert.equal(webhooks.filter((r) => r.ok && r.outcome === "already_confirmed").length, 19, "nineteen harmless repeats");
      const different = await op({ op: "confirm", checkoutId: "cs_test_dup", paymentReference: "PAY-OTHER" });
      assert.equal(different.code, "different_payment");
      ok("real runtime: 10 double-clicks make one hold; 20 simultaneous webhooks confirm once; a second payment is refused as a new booking");
    }

    // ── Lapsed hold, next customer, late payment, owner alert ───────────────────────────
    {
      await op({ op: "hold", idempotencyKey: "slow-payer", kind: "booking", startMs: DAY + 12 * HOUR, endMs: DAY + 13 * HOUR, holdMs: 30 * MIN });
      const blocked = await op({ op: "hold", idempotencyKey: "waiting", kind: "booking", startMs: DAY + 12 * HOUR, endMs: DAY + 13 * HOUR, holdMs: 30 * MIN, nowMs: NOW + 10 * MIN });
      assert.equal(blocked.code, "time_taken", "held while the first checkout is open");
      const next = await op({ op: "hold", idempotencyKey: "waiting", kind: "booking", startMs: DAY + 12 * HOUR, endMs: DAY + 13 * HOUR, holdMs: 30 * MIN, nowMs: NOW + 31 * MIN });
      assert.ok(next.ok, "free once the first hold lapsed");
      const late = await op({ op: "confirm", idempotencyKey: "slow-payer", paymentReference: "PAY-SLOW", nowMs: NOW + 32 * MIN });
      assert.ok(late.ok && late.outcome === "confirmed_with_conflict" && late.ownerAlert, "late payment honoured and flagged");
      const swept = await op({ op: "sweep", nowMs: NOW + 2 * HOUR });
      assert.ok(Array.isArray(swept.lapsed) && swept.lapsed.length >= 1, "lapsed pages reported for the Stripe check");
      ok("real runtime: lapsed holds free the time; a late payment is still honoured and flagged for the owner");
    }

    // ── Source cancelled while a customer is in checkout ────────────────────────────────
    {
      const h = await op({ op: "hold", idempotencyKey: "in-checkout", kind: "smart_journey", opportunityId: "opp-src3", sourceRefs: ["SRC-3"], startMs: DAY + 16 * HOUR, endMs: DAY + 17 * HOUR, holdMs: 30 * MIN, checkoutId: "cs_test_src3" });
      assert.ok(h.ok);
      const changed = await op({ op: "source_changed", sourceRef: "SRC-3", change: "cancelled", nowMs: NOW + MIN });
      assert.deepEqual(changed.invalidated.map((r: any) => r.checkoutId), ["cs_test_src3"], "the payment page to close is reported");
      const check = await op({ op: "check", checkoutId: "cs_test_src3", nowMs: NOW + 2 * MIN });
      assert.equal(check.code, "invalidated", "revalidated before payment: refused");
      const relink = await op({ op: "hold", idempotencyKey: "old-link", kind: "smart_journey", opportunityId: "opp-src3", sourceRefs: ["SRC-3"], startMs: DAY + 16 * HOUR, endMs: DAY + 17 * HOUR, holdMs: 30 * MIN, nowMs: NOW + 3 * MIN });
      assert.equal(relink.code, "source_changed", "an old link cannot be redeemed");
      ok("real runtime: a cancelled source withdraws the open checkout (page reported for closing) and blocks old links");
    }

    // ── The owner booked into the car and the 7-seater at the same moment ───────────────
    {
      const results = await Promise.all(
        Array.from({ length: 30 }, (_, i) =>
          op({ op: "hold", idempotencyKey: `cross-${i}`, kind: "booking", driver: "owner", vehicle: ["owner-car", "minibus", "executive"][i % 3], startMs: DAY + 20 * HOUR, endMs: DAY + 21 * HOUR, holdMs: 30 * MIN }),
        ),
      );
      assert.equal(results.filter((r) => r.ok).length, 1, "only one booking for the owner at that time, whichever vehicle");
      const otherDriver = await op({ op: "hold", idempotencyKey: "cross-b", kind: "booking", driver: "driver-b", vehicle: "minibus", startMs: DAY + 20 * HOUR, endMs: DAY + 21 * HOUR, holdMs: 30 * MIN });
      const winnerVehicle = results.find((r) => r.ok).reservation.vehicle;
      assert.equal(otherDriver.ok, winnerVehicle !== "minibus", "another driver may take the 7-seater unless the owner already has it");
      ok("real runtime: 30 simultaneous bookings for the owner across car, 7-seater and Business Class — exactly one wins");
    }

    // ── Payment processing survives past the hold, then confirms cleanly ───────────────
    {
      await op({ op: "hold", idempotencyKey: "proc", kind: "booking", startMs: DAY + 22 * HOUR, endMs: DAY + 23 * HOUR, holdMs: 30 * MIN, checkoutId: "cs_test_proc" });
      const attached = await op({ op: "attach", idempotencyKey: "proc", checkoutId: "cs_test_proc", payableUntilMs: NOW + 30 * MIN, nowMs: NOW + MIN });
      assert.ok(attached.ok && attached.reservation.expiresAtMs === NOW + 45 * MIN, "held while the page is payable, plus grace");
      await op({ op: "processing", checkoutId: "cs_test_proc", paymentReference: "PI-PROC", nowMs: NOW + 29 * MIN });
      const blocked = await op({ op: "hold", idempotencyKey: "proc-2", kind: "booking", startMs: DAY + 22 * HOUR, endMs: DAY + 23 * HOUR, holdMs: 30 * MIN, nowMs: NOW + 3 * HOUR });
      assert.equal(blocked.code, "time_taken", "still protected three hours later while the payment is processing");
      const done = await op({ op: "confirm", checkoutId: "cs_test_proc", paymentReference: "PI-PROC", nowMs: NOW + 3 * HOUR });
      assert.ok(done.ok && done.outcome === "confirmed" && !done.ownerAlert, "confirmed with no conflict");
      ok("real runtime: a payment in processing keeps its time past the hold and confirms without conflict");
    }

    // Strict short-notice cleanup must release the *requested* reservation as
    // well as a held page, but never unwind a confirmed or processing payment.
    {
      const base = DAY + 26 * HOUR;
      for (const [i,stage] of ["requested","held","processing","confirmed"].entries()) {
        const key = `strict-cleanup-${stage}`;
        assert.ok((await op({op:"hold",idempotencyKey:key,kind:"booking",startMs:base+i*2*HOUR,endMs:base+i*2*HOUR+HOUR,holdMs:30*MIN,stage:stage==="requested"?"requested":"held"})).ok);
        if (stage==="processing") assert.ok((await op({op:"processing",idempotencyKey:key,paymentReference:"FICTIONAL-PROCESSING"})).ok);
        if (stage==="confirmed") assert.ok((await op({op:"confirm",idempotencyKey:key,paymentReference:"FICTIONAL-CONFIRMED"})).ok);
        const first = await op({op:"release",idempotencyKey:key,reason:"strict unpaid cleanup",onlyIfUnpaid:true});
        const again = await op({op:"release",idempotencyKey:key,reason:"strict unpaid cleanup",onlyIfUnpaid:true});
        assert.equal(first.ok,stage==="requested"||stage==="held");
        assert.equal(again.ok,first.ok);
        assert.equal(again.reservation.stage,first.ok?"released":stage);
      }
      const key="strict-raced-payment";
      assert.ok((await op({op:"hold",idempotencyKey:key,kind:"booking",stage:"requested",startMs:base+10*HOUR,endMs:base+11*HOUR,holdMs:30*MIN})).ok);
      const [released,paid] = await Promise.all([
        op({op:"release",idempotencyKey:key,reason:"strict unpaid cleanup",onlyIfUnpaid:true}),
        op({op:"confirm",idempotencyKey:key,paymentReference:"FICTIONAL-RACE"}),
      ]);
      assert.ok(paid.ok,JSON.stringify({released,paid}));
      const replay=await op({op:"release",idempotencyKey:key,reason:"strict unpaid cleanup",onlyIfUnpaid:true});
      assert.equal(replay.ok,false);assert.equal(replay.reservation.stage,"confirmed");
      ok("real runtime: exact unpaid cleanup releases requested/held, never processing/confirmed, concurrent payment remains confirmed");
    }

    // ── Persisted state, owner list via the client ───────────────────────────────────────
    {
      const listed = (await (await mf.dispatchFetch("http://localhost/client-list")).json()) as any;
      assert.ok(listed.reservations.length >= 5 && listed.invalidSources.some((s: any) => s.sourceRef === "SRC-3"), "state persisted in the Durable Object");
      assert.ok(listed.driverVersions.owner > 0, "driver diary versions persisted");
      assert.ok(listed.reservations.every((r: any) => !("customerName" in r) && !("customerEmail" in r)));
      ok("real runtime: state persists in the fleet ledger; the owner list holds no customer details");
    }
    // ── The owner's read-only view (owner key required) ──────────────────────────────────
    {
      const { handleOwnerReservations } = await import("../workers/addresses/src/booking-reservations-handlers");
      const ns = (await mf.getDurableObjectNamespace("BOOKING_RESERVATIONS")) as unknown as DurableObjectNamespace;
      const env = { OWNER_ACCESS_KEY: "isolated-owner-key", BOOKING_RESERVATIONS: ns } as never;
      // The sample claims run from DAY to DAY + 23h, which can span two calendar days.
      const day = new Date(DAY).toISOString().slice(0, 10);
      const nextDay = new Date(DAY + 24 * HOUR).toISOString().slice(0, 10);
      const req = (key: string | null, method = "GET", q = `from=${day}&to=${nextDay}`) =>
        new Request(`https://worker.invalid/owner/reservations?${q}`, { method, headers: key ? { "X-Owner-Key": key } : {} });
      assert.equal((await handleOwnerReservations(req(null), env)).status, 401, "no key");
      assert.equal((await handleOwnerReservations(req("wrong"), env)).status, 401, "wrong key");
      assert.equal((await handleOwnerReservations(req("isolated-owner-key", "POST"), env)).status, 405, "read-only");
      assert.equal((await handleOwnerReservations(req("isolated-owner-key", "GET", "from=bad"), env)).status, 400);
      const ownerOnly = await handleOwnerReservations(req("isolated-owner-key", "GET", `from=${day}&to=${nextDay}&driver=owner`), env);
      assert.ok((ownerOnly.body as any).reservations.every((r: any) => r.driver === "owner"), "filters by driver");
      const listed = await handleOwnerReservations(req("isolated-owner-key"), env);
      assert.equal(listed.status, 200);
      assert.ok((listed.body as any).reservations.length >= 3, "lists the day's claims");
      assert.equal((await handleOwnerReservations(req("isolated-owner-key"), { OWNER_ACCESS_KEY: "isolated-owner-key" } as never)).status, 503, "not configured: refuses safely");
      ok("owner view: no key or wrong key refused; read-only; lists the day's claims");
    }
  } finally {
    await mf.dispose();
  }
  console.log(`\nAll ${passed} reservation Durable Object checks passed.`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
