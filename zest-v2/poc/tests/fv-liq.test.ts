// FV fork fuzz: liquidation properties P-GATE, P-SEIZE, P-SOC, P-NO-STRAND, P-FLOW, P-PRICE, P-ATOMIC
// on the REAL v0-8-market bytecode (deployed, or the on-chain source copy +/- scratch mutation; see harness.ts).
import { it, expect } from "vitest";
import fc from "fast-check";
import { Cl } from "@stacks/transactions";
import { writeFileSync, mkdirSync } from "fs";
import * as H from "./fv/harness";

const BPS = 10000n, IP = 10n ** 12n;
const RUNS = Number(process.env.FV_RUNS ?? 40), SEED = Number(process.env.FV_SEED ?? 1);
const hexU = (x: any) => BigInt("0x" + String(x).replace(/^0x/, ""));

function egroup(mask: bigint) {
  const g = H.val(H.ro(`${H.Z}.v0-egroup`, "resolve", [Cl.uint(mask)]));
  const v = g.value ?? g; const o: any = {};
  for (const k of ["LTV-BORROW", "LTV-LIQ-PARTIAL", "LTV-LIQ-FULL", "LIQ-PENALTY-MIN", "LIQ-PENALTY-MAX"]) o[k] = hexU(v[k].value ?? v[k]);
  return o as Record<string, bigint>;
}

it(`liquidation properties (market=${process.env.FV_MARKET ?? "deployed"} mut=${process.env.FV_MUT ?? "-"} runs=${RUNS} seed=${SEED})`, () => {
  const setup = H.setupMarket();
  const M = H.market();
  const log: any = { setup, runs: [], violations: [], errs: {} as Record<string, number> };
  const violate = (prop: string, info: any) => { log.violations.push({ prop, ...info }); };
  const btc0 = 61674;

  const arb = fc.noBias(fc.record({
    kind: fc.constantFrom("raw", "ztok", "multi"),
    coll: fc.bigInt({ min: 100_000n, max: 30_000_000n }),       // 0.001 .. 0.3 BTC
    borrowBps: fc.integer({ min: 2000, max: 10000 }),             // fraction of max borrow
    targetLtv: fc.integer({ min: -400, max: 5000 }),               // offset (bps) from LTV-LIQ-PARTIAL
    liq: fc.oneof(fc.record({ t: fc.constant("frac"), bps: fc.integer({ min: 1, max: 10000 }) }),
                  fc.record({ t: fc.constant("frac"), bps: fc.integer({ min: 1, max: 10000 }) }), fc.record({ t: fc.constant("max") }),
                  fc.record({ t: fc.constant("max") }), fc.record({ t: fc.constant("huge") }), fc.record({ t: fc.constant("tiny") })),
    batch: fc.constantFrom(0, 0, 0, 1, 1, 2, 3),                         // 0 = liquidate, k>0 = multi-with-feeds x k
    debtPick: fc.constantFrom("usdc", "stx"),
  }));

  fc.assert(fc.property(arb, (a) => {
    const rec: any = { a: { ...a, coll: a.coll.toString() } };
    const b = H.newAddr(), L = H.newAddr();
    H.fundSbtc(b, a.coll);
    const px0 = { btc: btc0, stx: 0.266, usdc: 1 };
    let r = a.kind !== "ztok"
      ? simnet.callPublicFn(M, "collateral-add", [Cl.principal(H.SBTC), Cl.uint(a.coll), Cl.none()], b)
      : simnet.callPublicFn(M, "supply-collateral-add", [Cl.principal(H.SBTC), Cl.uint(a.coll), Cl.uint(0), Cl.none()], b);
    if (r.result.type !== "ok") { rec.skip = "add " + JSON.stringify(H.val(r.result)); log.runs.push(rec); return true; }
    const collToken = a.kind === "ztok" ? `${H.Z}.v0-vault-sbtc` : H.SBTC;
    const collUsd0 = Number(a.coll) / 1e8 * btc0;
    // borrow: single USDC debt, or USDC + STX (multi-debt -> egroup with lower LTV)
    const preMask = H.position(b).mask;
    const fut = preMask | (1n << (64n + 6n)) | (a.kind === "multi" ? (1n << 64n) : 0n);
    const g = egroup(fut);
    const maxUsd = collUsd0 * Number(g["LTV-BORROW"]) / 1e4 * a.borrowBps / 1e4 * 0.995;
    const usdcAmt = BigInt(Math.floor((a.kind === "multi" ? maxUsd / 2 : maxUsd) * 1e6));
    const stxAmt = a.kind === "multi" ? BigInt(Math.floor(maxUsd / 2 / 0.266 * 1e6)) : 0n;
    if (usdcAmt < 1n) { rec.skip = "tiny"; log.runs.push(rec); return true; }
    r = simnet.callPublicFn(M, "borrow", [Cl.principal(H.USDC), Cl.uint(usdcAmt), Cl.none(), H.someFeeds(H.feedsFor(px0))], b);
    if (r.result.type !== "ok") { rec.skip = "borrow " + JSON.stringify(H.val(r.result)); log.runs.push(rec); return true; }
    if (stxAmt > 0n) {
      r = simnet.callPublicFn(M, "borrow", [Cl.principal(H.WSTX), Cl.uint(stxAmt), Cl.none(), H.someFeeds(H.feedsFor(px0))], b);
      if (r.result.type !== "ok") { rec.skip = "borrow-stx " + JSON.stringify(H.val(r.result)); log.runs.push(rec); return true; }
    }
    simnet.mineEmptyBlocks(1);
    const pos0 = H.position(b);
    const grp = egroup(pos0.mask);
    const lp = grp["LTV-LIQ-PARTIAL"], pmax = grp["LIQ-PENALTY-MAX"];
    const debtUsd = Number(usdcAmt) / 1e6 + Number(stxAmt) / 1e6 * 0.266;
    const tgt = Math.max(100, Number(lp) + a.targetLtv) / 1e4;
    const btc1 = Math.max(1, btc0 * debtUsd / (tgt * collUsd0));
    const px1 = { btc: btc1, stx: 0.266, usdc: 1 };
    rec.btc1 = btc1; rec.lp = lp.toString();
    // liquidator funds
    const dToken = a.kind === "multi" && a.debtPick === "stx" ? H.WSTX : H.USDC;
    // liquidator funds: the borrower's own borrowed USDC + a 50 USDC top-up (whale balances are finite)
    simnet.callPublicFn(H.USDC, "transfer", [Cl.uint(H.bal(H.USDC, b)), Cl.principal(b), Cl.principal(L), Cl.none()], b);
    H.fundUsdc(L, 50_000_000n);
    if (a.kind === "multi") H.fundStx(L, stxAmt * 2n + 1_000_000n);
    const owed = dToken === H.USDC ? usdcAmt : stxAmt;
    const amt = a.liq.t === "huge" ? (1n << 127n) : a.liq.t === "max" ? owed * 2n + 1n : a.liq.t === "tiny" ? 1n : (owed * BigInt((a.liq as any).bps)) / 10000n + 1n;
    const dBal = (w: string) => dToken === H.USDC ? H.bal(H.USDC, w) : simnet.getAssetsMap().get("STX")?.get(w) ?? 0n;
    const pre = { pos: JSON.stringify(H.position(b), (_, x) => typeof x === "bigint" ? x.toString() : x),
                  lc: H.bal(collToken, L), ld: dBal(L) };
    const k = Math.max(1, a.batch);
    const upd = H.feedsFor(px1);
    const entry = Cl.tuple({ borrower: Cl.principal(b), "collateral-ft": Cl.principal(collToken), "debt-ft": Cl.principal(dToken),
                             "debt-amount": Cl.uint(amt), "min-collateral-expected": Cl.uint(0) });
    const safe = (f: () => any) => { try { return f(); } catch (e: any) { const m = String(e.message ?? e).match(/Runtime\((\w+)/); return { result: { type: "runtime", v: m ? m[1] : "runtime" }, events: [] }; } };
    r = a.batch === 0
      ? safe(() => simnet.callPublicFn(M, "liquidate", [Cl.principal(b), Cl.principal(collToken), Cl.principal(dToken), Cl.uint(amt), Cl.uint(0), Cl.none(), H.someFeeds(upd)], L))
      : safe(() => simnet.callPublicFn(M, "liquidate-multi-with-feeds", [Cl.list(Array(k).fill(entry)), Cl.buffer(upd)], L));
    const post = { pos: H.position(b), lc: H.bal(collToken, L), ld: dBal(L) };
    // harness-side LTV at px1 (approximate, for the negative gate check)
    const collUsd1 = Number(a.coll) / 1e8 * btc1 * (a.kind === "ztok" ? Number(H.lindex("v0-vault-sbtc")) / 1e12 : 1);
    const ltvH = debtUsd / collUsd1 * 1e4;
    rec.ltvH = Math.round(ltvH);
    if (r.result.type !== "ok") {
      const code = r.result.type === "runtime" ? "runtime:" + r.result.v : JSON.stringify(H.val(r.result)); log.errs[code] = (log.errs[code] ?? 0) + 1; rec.err = code;
      const postS = JSON.stringify(post.pos, (_, x) => typeof x === "bigint" ? x.toString() : x);
      if (postS !== pre.pos || post.lc !== pre.lc || post.ld !== pre.ld) violate("P-ATOMIC", { rec, prePos: pre.pos, postPos: postS });
      if (a.batch <= 1 && ltvH >= Number(lp) + 50 && code.includes("400018")) violate("P-GATE-FALSE-HEALTHY", { rec });
      log.runs.push(rec); return true;
    }
    if (ltvH < Number(lp) - 50) violate("P-GATE", { rec, note: "liquidation accepted while harness LTV < LTV-LIQ-PARTIAL" });
    const evs = H.prints(r, "liquidate");
    let seizedSum = 0n, repaidSum = 0n;
    for (const e of evs) {
      const seized = H.big(e["collateral-seized"]), repaid = H.big(e["debt-repaid"]);
      const cprice = H.big(e["collateral-price"]), cd = H.big(e["collateral-decimals"]), pen = H.big(e["liq-penalty-bps"]);
      const cBefore = H.big(e["position-collateral-usd-before"]), dBefore = H.big(e["position-debt-usd-before"]);
      seizedSum += seized; repaidSum += repaid;
      const C10 = 10n ** cd, D10 = 10n ** 6n, dprice = dToken === H.USDC ? 100_000_000n : 26_600_000n;
      const I = H.vaultIndex(dToken === H.USDC ? "v0-vault-usdc" : "v0-vault-stx");
      // P-GATE: accepted => LTV before >= LTV-LIQ-PARTIAL
      if (cBefore > 0n && dBefore * BPS / cBefore < lp) violate("P-GATE", { rec, e: String(dBefore * BPS / cBefore) });
      // P-SEIZE (same tolerance as fv/z3/liq_model.py)
      const lhs = seized * cprice * D10 * BPS * IP;
      const rhs = repaid * dprice * C10 * (BPS + pen) * IP + (2n * IP + 2n * I) * dprice * C10 * (BPS + pmax) + IP * 4n * (BPS + pmax) * C10 * D10;
      if (lhs > rhs) violate("P-SEIZE", { rec, seized: String(seized), repaid: String(repaid), cprice: String(cprice), pen: String(pen),
        excessUsd: Number((lhs - rhs) / (C10 * D10 * BPS * IP)) / 1e8 });
      // P-PRICE: collateral price bound to the BTC feed (x lindex for zsBTC)
      const raw = BigInt(Math.round(btc1 * 1e8));
      const exp = a.kind === "ztok" ? raw * H.lindex("v0-vault-sbtc") / IP : raw;
      if (cprice !== exp) violate("P-PRICE", { rec, cprice: String(cprice), exp: String(exp) });
      // P-SOC: socialization only when collateral < debt x (1 + pmax) (+ dust)
      if (String(e["bad-debt-socialized"]) === "true") {
        rec.soc = true; rec.socLtvBps = Number(dBefore * BPS / (cBefore || 1n));
        const tol = 3n * dprice * C10 * (BPS + pmax) / D10 + 4n * BPS;
        if (cBefore * BPS > dBefore * (BPS + pmax) + tol) violate("P-SOC", { rec, cBefore: String(cBefore), dBefore: String(dBefore) });
      }
    }
    const ev2 = H.prints(r, "bad-debt-socialized");
    if (ev2.length) rec.socDebts = JSON.stringify(ev2[0]["debt-list"], (_, x) => typeof x === "bigint" ? x.toString() : x);
    // P-NO-STRAND: no collateral left => no debt left
    if (post.pos.coll.length === 0 && post.pos.debt.length > 0) violate("P-NO-STRAND", { rec, debt: post.pos.debt.map(d => d.aid + ":" + d.scaled) });
    // P-FLOW: liquidator token deltas match the printed amounts
    if (post.lc - pre.lc !== seizedSum) violate("P-FLOW-COLL", { rec, delta: String(post.lc - pre.lc), seizedSum: String(seizedSum) });
    if (pre.ld - post.ld !== repaidSum) violate("P-FLOW-DEBT", { rec, delta: String(pre.ld - post.ld), repaidSum: String(repaidSum) });
    rec.ok = { n: evs.length, seized: String(seizedSum), repaid: String(repaidSum) };
    log.runs.push(rec);
    return true;
  }), { numRuns: RUNS, seed: SEED, endOnFailure: false });

  mkdirSync("logs", { recursive: true });
  const tag = `${process.env.FV_MARKET ?? "deployed"}-${process.env.FV_MUT ?? "base"}-s${SEED}`;
  const summary = { tag, runs: log.runs.length, ok: log.runs.filter((x: any) => x.ok).length, soc: log.runs.filter((x: any) => x.soc).length,
                    skipped: log.runs.filter((x: any) => x.skip).length, errs: log.errs,
                    socLtvMinBps: Math.min(...log.runs.filter((x: any) => x.soc).map((x: any) => x.socLtvBps)),
                    multiOk: log.runs.filter((x: any) => x.ok && x.a.kind === "multi").length,
                    violations: log.violations.reduce((m: any, v: any) => (m[v.prop] = (m[v.prop] ?? 0) + 1, m), {}) };
  writeFileSync(`logs/fv-liq-${tag}.json`, JSON.stringify({ summary, ...log }, (_, x) => typeof x === "bigint" ? x.toString() : x, 1));
  console.log("FV-SUMMARY " + JSON.stringify(summary));
  expect(log.violations.length, JSON.stringify(log.violations.slice(0, 3), (_, x) => typeof x === "bigint" ? x.toString() : x)).toBe(0);
});
