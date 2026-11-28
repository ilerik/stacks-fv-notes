// FV fork fuzz for property (e): several market calls with DIFFERENT Lazer updates inside ONE transaction
// (a contract caller; borrow / collateral-remove have no tx-sender==contract-caller check) cannot leave a position
// that is unhealthy at the prices of the last call that checked health. LOCAL simnet only.
import { it, expect } from "vitest";
import fc from "fast-check";
import { Cl } from "@stacks/transactions";
import { writeFileSync, mkdirSync } from "fs";
import * as H from "./fv/harness";
import { buildUpdate } from "./lazer";

const RUNS = Number(process.env.FV_RUNS ?? 40), SEED = Number(process.env.FV_SEED ?? 1);
const comboSrc = (M: string) => `
(define-constant SBTC '${H.SBTC})
(define-public (run (coll uint) (b1 uint) (upd1 (buff 8192)) (b2 uint) (upd2 (buff 8192)) (rm uint) (upd3 (buff 8192)))
  (begin
    (try! (contract-call? '${H.SBTC} transfer coll tx-sender current-contract none))
    (try! (as-contract? ((with-ft '${H.SBTC} "*" coll))
      (try! (contract-call? '${M} collateral-add '${H.SBTC} coll none))
      (if (> b1 u0) (try! (contract-call? '${M} borrow '${H.USDC} b1 none (some (list upd1)))) true)
      (if (> b2 u0) (try! (contract-call? '${M} borrow '${H.USDC} b2 none (some (list upd2)))) true)
      (if (> rm u0) (try! (contract-call? '${M} collateral-remove '${H.SBTC} rm none (some (list upd3)))) u0)
      true))
    (ok true)))`;

it(`multi-update-in-one-tx (market=${process.env.FV_MARKET ?? "deployed"} mut=${process.env.FV_MUT ?? "-"} runs=${RUNS} seed=${SEED})`, () => {
  const setup = H.setupMarket(); const M = H.market();
  const log: any = { setup, runs: [], violations: [], outcomes: {} as Record<string, number> };
  const arb = fc.noBias(fc.record({
    coll: fc.bigInt({ min: 1_000_000n, max: 20_000_000n }),
    p1: fc.integer({ min: 800, max: 1200 }), p2: fc.integer({ min: 800, max: 1200 }), p3: fc.integer({ min: 800, max: 1200 }),
    d1: fc.integer({ min: 0, max: 90 }), d2: fc.integer({ min: 0, max: 90 }), d3: fc.integer({ min: 0, max: 90 }), // ages (s)
    f1: fc.oneof(fc.integer({ min: 0, max: 9900 }), fc.integer({ min: 9900, max: 10600 })), f2: fc.oneof(fc.integer({ min: 0, max: 9900 }), fc.integer({ min: 9900, max: 10600 })),
    rmBps: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 3000 }), fc.integer({ min: 0, max: 10000 })),
    ordered: fc.constantFrom(true, true, true, false),   // non-increasing ages = non-decreasing feed timestamps
  }));
  let n = 0;
  fc.assert(fc.property(arb, (a0) => { let a = a0;
    const w = H.newAddr(); n++;
    const name = `fv-combo-${n}`;
    const d = simnet.deployContract(name, comboSrc(M), { clarityVersion: 4 }, w);
    const C = `${w}.${name}`;
    H.fundSbtc(w, a.coll);
    simnet.mineEmptyBlocks(1);
    const t = (H.now() + 10n) * 1_000_000n;
    const P = (m: number) => 61674 * m / 1000;
    const mk = (m: number, age: number) => buildUpdate([
      { id: 1, price: BigInt(Math.round(P(m) * 1e8)), expo: -8, conf: 1000n, tsMicros: t - BigInt(age) * 1_000_000n },
      { id: 7, price: 100_000_000n, expo: -8, conf: 10n, tsMicros: t - BigInt(age) * 1_000_000n }], t);
    if (a.ordered) { const ds = [a.d1, a.d2, a.d3].sort((x, y) => y - x); a = { ...a, d1: ds[0], d2: ds[1], d3: ds[2] }; }
    const collUsd = (m: number) => Number(a.coll) / 1e8 * P(m);
    const b1 = BigInt(Math.floor(collUsd(a.p1) * 0.6 * a.f1 / 10000 * 1e6));
    const b2 = BigInt(Math.floor(Math.max(0, collUsd(a.p2) * 0.6 - Number(b1) / 1e6) * a.f2 / 10000 * 1e6));
    const rm = a.coll * BigInt(a.rmBps) / 10000n;
    let res: any;
    try { res = simnet.callPublicFn(C, "run", [Cl.uint(a.coll), Cl.uint(b1), Cl.buffer(mk(a.p1, a.d1)), Cl.uint(b2), Cl.buffer(mk(a.p2, a.d2)), Cl.uint(rm), Cl.buffer(mk(a.p3, a.d3))], w); }
    catch { res = { result: { type: "runtime" } }; }
    const code = res.result.type === "ok" ? "ok" : res.result.type === "runtime" ? "runtime" : JSON.stringify(H.val(res.result));
    log.outcomes[code] = (log.outcomes[code] ?? 0) + 1;
    const rec: any = { a: { ...a, coll: String(a.coll) }, b1: String(b1), b2: String(b2), rm: String(rm), code };
    if (code === "ok") {
      // which update was the last that checked health? (collateral-remove checks only when there is debt)
      const pos = H.position(C);
      const debtScaled = pos.debt.find(x => x.aid === 6n)?.scaled ?? 0n;
      const coll = pos.coll.find(x => x.aid === 2n)?.amount ?? 0n;
      const idx = H.big(H.val(H.ro(`${H.Z}.v0-vault-usdc`, "get-index")));
      const debt = (debtScaled * idx + 10n ** 12n - 1n) / 10n ** 12n;      // micro-USDC
      const lastM = rm > 0n && debt > 0n ? a.p3 : b2 > 0n ? a.p2 : b1 > 0n ? a.p1 : null;
      if (lastM !== null && debt > 0n) {
        const cUsd = coll * BigInt(Math.round(P(lastM) * 1e8)) / 100_000_000n;  // 1e-8 USD
        const dUsd = debt * 100n;                                                // micro-USDC -> 1e-8 USD
        rec.ltvLast = Number(dUsd * 10000n / (cUsd || 1n));
        if (dUsd * 10000n > cUsd * 6000n + 10000n) log.violations.push({ prop: "P-COMBO", rec });
      }
    }
    log.runs.push(rec); return true;
  }), { numRuns: RUNS, seed: SEED });
  mkdirSync("logs", { recursive: true });
  const tag = `${process.env.FV_MARKET ?? "deployed"}-${process.env.FV_MUT ?? "base"}-s${SEED}`;
  const summary = { tag, runs: log.runs.length, outcomes: log.outcomes, okWithDebt: log.runs.filter((x: any) => x.ltvLast !== undefined).length,
                    maxLtvLast: Math.max(0, ...log.runs.filter((x: any) => x.ltvLast !== undefined).map((x: any) => x.ltvLast)), violations: log.violations.length };
  writeFileSync(`logs/fv-combo-${tag}.json`, JSON.stringify({ summary, ...log }, null, 1));
  console.log("FV-SUMMARY " + JSON.stringify(summary));
  expect(log.violations.length, JSON.stringify(log.violations.slice(0, 2))).toBe(0);
});
