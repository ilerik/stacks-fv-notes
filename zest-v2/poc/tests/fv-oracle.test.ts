// FV fork fuzz for property (d): an accepted Lazer price is bound to the right feed, exponent-correct, within the
// staleness window, not older than the last accepted one; malformed / foreign / duplicated feeds are rejected.
// Drives the REAL market (deployed or copy +/- mutation). Oracle = deployed pyth-lazer-oracle with a LOCAL test signer.
import { it, expect } from "vitest";
import fc from "fast-check";
import { Cl } from "@stacks/transactions";
import { writeFileSync, mkdirSync } from "fs";
import * as H from "./fv/harness";
import { buildUpdate, Feed } from "./lazer";

const RUNS = Number(process.env.FV_RUNS ?? 60), SEED = Number(process.env.FV_SEED ?? 1);
const ORACLE_ERRS = new Set(["400012", "400014", "400015", "400017", "400022"]);
const BTC_ID = "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
const USDC_ID = "0xeaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a";
const OTHER_PRIV = Uint8Array.from(Buffer.from("22".repeat(32), "hex"));

function normalize(p: bigint, expo: number): bigint | null {
  const adj = expo + 8;
  if (p <= 0n || adj < -18 || adj > 18) return null;
  return adj > 0 ? p * 10n ** BigInt(adj) : adj < 0 ? p / 10n ** BigInt(-adj) : p;
}
const lastUpd = (ident: string) => H.big(H.val(H.ro(H.market(), "oracle-last-update-micros", [Cl.tuple({ type: Cl.buffer(Buffer.from([0])), ident: Cl.bufferFromHex(ident.slice(2)) })])));

it(`oracle binding properties (market=${process.env.FV_MARKET ?? "deployed"} mut=${process.env.FV_MUT ?? "-"} runs=${RUNS} seed=${SEED})`, () => {
  const setup = H.setupMarket(); const M = H.market();
  const b = H.newAddr(); const COLL = 10_000_000n; // 0.1 BTC raw sBTC
  H.fundSbtc(b, COLL);
  let r = simnet.callPublicFn(M, "collateral-add", [Cl.principal(H.SBTC), Cl.uint(COLL), Cl.none()], b);
  expect(r.result.type).toBe("ok");
  const log: any = { setup, runs: [], violations: [], outcomes: {} as Record<string, number> };
  const viol = (prop: string, x: any) => log.violations.push({ prop, ...x });

  // One fault per case (or none), so every rejection reason and the valid path are all exercised.
  const FAULTS = ["none", "none", "none", "none", "none", "expo-alt", "extra-unknown", "channel", "btc-missing", "as-stx", "dup",
                  "pubs", "expo-range", "neg", "conf", "conf-edge", "stale", "stale-edge", "future", "future-edge", "above-env",
                  "replay-older", "same-ts-diff-price", "list0", "list2", "bad-sig"] as const;
  const arb = fc.noBias(fc.record({
    fault: fc.constantFrom(...FAULTS), age: fc.integer({ min: 0, max: 110 }), priceMul: fc.integer({ min: 900, max: 1100 }),
    usdcAge: fc.integer({ min: 0, max: 110 }), pick: fc.integer({ min: 0, max: 1000 }), advance: fc.integer({ min: 1, max: 3 }),
  }));
  fc.assert(fc.property(arb, (a) => {
    simnet.mineEmptyBlocks(a.advance);                 // keep moving forward so "age" is measured from fresh time
    let tPred = (H.now() + 10n) * 1_000_000n;        // a call executes one block (≈ +10 s) after the tip
    const P = 61674 * a.priceMul / 1000; const F = a.fault;
    if (F === "replay-older" || F === "same-ts-diff-price") {
      // step 1: a valid update at tPred - age, accepted; step 2 (this case) runs in the next block
      const t1 = tPred - BigInt(a.age % 50) * 1_000_000n;
      const u1 = buildUpdate([{ id: 1, price: BigInt(Math.round(P * 1e8)), expo: -8, conf: 1000n, publishers: 5, tsMicros: t1 },
                              { id: 7, price: 100_000_000n, expo: -8, conf: 1000n, publishers: 5, tsMicros: t1 }], t1, 3);
      const r1 = simnet.callPublicFn(M, "borrow", [Cl.principal(H.USDC), Cl.uint(1n), Cl.none(), H.someFeeds(u1)], b);
      if (r1.result.type !== "ok") throw new Error("priming update rejected " + JSON.stringify(H.val(r1.result)));
      tPred = (H.now() + 10n) * 1_000_000n;
    }
    const L0 = { btc: lastUpd(BTC_ID), usdc: lastUpd(USDC_ID) };
    const expo = F === "expo-alt" ? [-6, -10, -12, -14, 0][a.pick % 5] : F === "expo-range" ? [11, 12, -27][a.pick % 3] : -8;
    const raw = expo >= 0 ? BigInt(Math.max(1, Math.round(P / 10 ** expo))) : expo < -14 ? 1n : BigInt(Math.round(P * 10 ** -expo));
    const age = F === "stale" ? 121 + (a.pick % 200) : F === "stale-edge" ? 120 : F === "future" ? -(61 + (a.pick % 60)) : F === "future-edge" ? -60 : a.age;
    let bts = tPred - BigInt(age) * 1_000_000n;
    if (F === "replay-older" && L0.btc > 0n) bts = L0.btc - 1n - BigInt(a.pick);
    if (F === "same-ts-diff-price" && L0.btc > 0n) bts = L0.btc;
    const rawP = F === "same-ts-diff-price" ? raw * 105n / 100n : raw;
    const conf = F === "conf" ? raw * 1001n / 10000n + 1n : F === "conf-edge" ? raw * 1000n / 10000n : raw / 100000n;
    const bf: Feed = { id: F === "as-stx" ? H.FEED.STX : H.FEED.BTC, price: F === "neg" ? -rawP : rawP, expo, conf,
                       publishers: F === "pubs" ? a.pick % 3 : 5, tsMicros: bts };
    const uts = (F === "replay-older" || F === "same-ts-diff-price") ? (L0.usdc > tPred - 100_000_000n ? L0.usdc : tPred - 100_000_000n) : tPred - BigInt(a.usdcAge) * 1_000_000n;
    const uf: Feed = { id: H.FEED.USDC, price: 100_000_000n, expo: -8, conf: 1000n, publishers: 5, tsMicros: uts };
    const feeds: Feed[] = [];
    if (F !== "btc-missing") feeds.push(bf);
    if (F === "dup") feeds.push({ ...bf, price: bf.price * 2n });
    feeds.push(uf);
    if (F === "extra-unknown") feeds.push({ id: 2, price: 5n, expo: -30, conf: 999n, publishers: 0, tsMicros: tPred });
    const maxTs = feeds.reduce((m, f) => f.tsMicros > m ? f.tsMicros : m, 0n);
    const env = F === "above-env" ? maxTs - 1n : (maxTs > tPred ? maxTs : tPred);
    const channel = F === "channel" ? [1, 2, 5, 0][a.pick % 4] : [3, 4][a.pick % 2];
    const listLen = F === "list0" ? 0 : F === "list2" ? 2 : 1;
    const badSig = F === "bad-sig";
    const upd = buildUpdate(feeds, env, channel, badSig ? OTHER_PRIV : undefined);
    const list = listLen === 0 ? Cl.none() : Cl.some(Cl.list(Array(listLen).fill(Cl.buffer(upd))));
    let res: any;
    try { res = simnet.callPublicFn(M, "borrow", [Cl.principal(H.USDC), Cl.uint(1n), Cl.none(), list], b); }
    catch (e: any) { res = { result: { type: "runtime" }, events: [] }; }
    const tExec = H.now() * 1_000_000n;
    // ---- spec (what the code promises) ----
    const known = feeds.filter(f => [1, 7, 45].includes(f.id));
    const fieldOk = (f: Feed) => (f.publishers ?? 5) >= 3 && f.tsMicros <= env;
    const dup = new Set(known.map(f => f.id)).size !== known.length;
    const decodeOk = listLen === 1 && !badSig && [3, 4].includes(channel) && known.every(fieldOk) && !dup && known.length <= 3;
    const fresh = (ts: bigint, last: bigint, maxS: bigint) => {
      const notAhead = ts <= tExec + 60_000_000n; const delta = ts > tExec ? 0n : tExec - ts;
      return notAhead && (delta + 999_999n) / 1_000_000n <= maxS && ts >= last;
    };
    const priceOk = (f: Feed | undefined, last: bigint) => {
      if (!f) return null; const n = normalize(f.price, f.expo); if (n === null || n <= 0n) return null;
      if (f.conf === 0n) return null;   // decoder maps conf 0 -> none (pyth-lazer-decoder-v1 L306-310), market unwrap! L121
      if (f.conf > (f.price < 0n ? 0n : f.price) * 1000n / 10000n) return null;
      return fresh(f.tsMicros, last, 120n) ? n : null;
    };
    const btcFeed = known.find(f => f.id === 1), usdcFeed = known.find(f => f.id === 7);
    const nB = decodeOk ? priceOk(btcFeed, L0.btc) : null, nU = decodeOk ? priceOk(usdcFeed, L0.usdc) : null;
    const specValid = decodeOk && nB !== null && nU !== null;
    const code = res.result.type === "ok" ? "ok" : res.result.type === "runtime" ? "runtime" : String(H.big(H.val(res.result)));
    log.outcomes[code] = (log.outcomes[code] ?? 0) + 1;
    const rec = { a, expo, age, channel, code, specValid, nB: String(nB), nU: String(nU), tExec: String(tExec), tPred: String(tPred) };
    if (specValid) {
      if (code === "ok") {
        const ev = H.prints(res, "borrow")[0];
        const collUsd = H.big(ev["position-collateral-usd"]);
        const exp = H.position(b).coll.find(c => c.aid === 2n)!.amount * nB! / 100_000_000n;
        if (collUsd !== exp) viol("P-PRICE-USED", { rec, collUsd: String(collUsd), exp: String(exp) });
        const L1 = lastUpd(BTC_ID);
        if (L1 !== (btcFeed!.tsMicros > L0.btc ? btcFeed!.tsMicros : L0.btc)) viol("P-LAST-UPDATE", { rec, L1: String(L1) });
      } else if (code !== "400005") viol("P-VALID-REJECTED", { rec });
    } else if (code === "ok") viol("P-INVALID-ACCEPTED", { rec });
    else if (!ORACLE_ERRS.has(code) && code !== "runtime") viol("P-REJECT-CODE", { rec });
    // observation O-1 (by design): same feed timestamp as the last accepted one, different price, is accepted
    if (code === "ok" && F === "same-ts-diff-price" && L0.btc > 0n) log.sameTsAccepted = (log.sameTsAccepted ?? 0) + 1;
    log.runs.push(rec); return true;
  }), { numRuns: RUNS, seed: SEED });

  mkdirSync("logs", { recursive: true });
  const tag = `${process.env.FV_MARKET ?? "deployed"}-${process.env.FV_MUT ?? "base"}-s${SEED}`;
  const byFault: Record<string, Record<string, number>> = {};
  for (const x of log.runs) { const k = x.a.fault; byFault[k] = byFault[k] ?? {}; byFault[k][x.code] = (byFault[k][x.code] ?? 0) + 1; }
  const summary = { tag, runs: log.runs.length, outcomes: log.outcomes, byFault, accepted: log.outcomes.ok ?? 0, sameTsAccepted: log.sameTsAccepted ?? 0,
    violations: log.violations.reduce((m: any, v: any) => (m[v.prop] = (m[v.prop] ?? 0) + 1, m), {}) };
  writeFileSync(`logs/fv-oracle-${tag}.json`, JSON.stringify({ summary, ...log }, (_, x) => typeof x === "bigint" ? x.toString() : x, 1));
  console.log("FV-SUMMARY " + JSON.stringify(summary));
  expect(log.violations.length, JSON.stringify(log.violations.slice(0, 3), (_, x) => typeof x === "bigint" ? x.toString() : x)).toBe(0);
});
