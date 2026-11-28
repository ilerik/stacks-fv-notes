// FV pass: property-based (fast-check) invariant fuzzing of the DEPLOYED hBTC contracts on a LOCAL mainnet-fork simnet.
// Nothing is signed or broadcast. Privileged roles (rewarder, manager) are impersonated INSIDE the simnet only to drive
// the state machine; attacker-reachability is out of scope for this test.
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { Cl, cvToValue, ClarityType } from "@stacks/transactions";
import * as fs from "node:fs";

const D = "SP1S1HSFH0SQQGWKB69EYFNY0B1MHRMGXR3J1FH4D";
const SBTC = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token";
const WHALE = "SPMN217717VVAC8VABB76PXX016FVHGDD87HVC6K";
const REWARDER = "SP1WBBDG5Y831WAFBWKTYGQDHRXKTPJ7GA01708Q5";
const MANAGER = "SP36VR1J6EXNXTP02K0AQD4BNQ63F30R1P5W6C93C";
const VAULT = `${D}.vault-hbtc-v1-2`;
const STATE = `${D}.state-hbtc-v1`;
const B = 100_000_000n, BPS = 10_000n;
const RUNS = Number(process.env.FV_RUNS ?? 200);
const SEED = Number(process.env.FV_SEED ?? 424242);

const accts = simnet.getAccounts();
const actors = ["wallet_1", "wallet_2", "wallet_3", "wallet_4", "wallet_5"].map((w) => accts.get(w)!);
const u = (cv: any): bigint => { let v: any = cvToValue(cv, true); while (v !== null && typeof v === "object" && "value" in v) v = v.value; return BigInt(v); };
const ro = (c: string, f: string, a: any[] = []) => simnet.callReadOnlyFn(c, f, a, actors[0]).result;
const now = () => u(simnet.callReadOnlyFn(`${simnet.deployer}.probe`, "now", [], actors[0]).result);
const bal = (tok: string, who: string) => u(ro(tok, "get-balance", [Cl.principal(who)]));
const st = () => ({
  price: u(ro(STATE, "get-share-price")),
  ta: u(ro(STATE, "get-total-assets")),
  pf: u(ro(STATE, "get-pending-fees")),
  prf: u(ro(STATE, "get-pending-rf")),
  supply: u(ro(`${D}.token-hbtc`, "get-total-supply")),
  lastLog: u(ro(STATE, "get-last-log-ts")),
  window: u(ro(STATE, "get-update-window")),
  maxReward: u(ro(STATE, "get-max-reward")),
  vaultSbtc: bal(SBTC, VAULT),
  vaultHbtc: bal(`${D}.token-hbtc`, VAULT),
  t: now(),
});
type Claim = { user: string; shares: bigint; assets: bigint | null; fee: bigint | null; ts: bigint; express: boolean };
const getClaim = (id: bigint): Claim | null => {
  const r: any = ro(VAULT, "get-claim", [Cl.uint(id)]);
  if (r.type !== ClarityType.ResponseOk) return null;
  const t = cvToValue(r.value, true) as any;
  const pv = (x: any) => { let v = x; while (v !== null && v !== undefined && typeof v === "object" && "value" in v) v = v.value; return v; };
  const opt = (x: any) => { const v = pv(x); return v === null || v === undefined ? null : BigInt(v); };
  return { user: String(pv(t.user)), shares: BigInt(pv(t.shares)), assets: opt(t.assets), fee: opt(t.fee), ts: BigInt(pv(t.ts)), express: Boolean(pv(t["is-express"])) };
};
const isOk = (r: any) => r.type === ClarityType.ResponseOk;
const advance = (secs: bigint) => { if (secs === 0n) return; const t0 = now(); simnet.mineEmptyBlocks(Math.max(1, Number(secs / 600n))); let guard = 0; while (now() < t0 + secs && guard++ < 500) simnet.mineEmptyBlock(); };

const stats: Record<string, { ok: number; err: Record<string, number> }> = {};
const tally = (k: string, r: any) => {
  stats[k] ??= { ok: 0, err: {} };
  if (isOk(r)) stats[k].ok++; else { const c = String(cvToValue(r, true)?.value ?? r.type); stats[k].err[c] = (stats[k].err[c] ?? 0) + 1; }
};
const violations: string[] = [];
const must = (cond: boolean, msg: string) => { if (!cond) violations.push(msg); expect(cond, msg).toBe(true); };

// ---------- global invariants (checked after every step) ----------
let knownIds: bigint[] = [];
let paidOut = new Map<bigint, number>(); // claim-id -> times paid
function globalInv(tag: string) {
  const s = st();
  must(s.ta >= s.pf + s.prf, `${tag}: total-assets >= pending (ta=${s.ta} pf=${s.pf} prf=${s.prf})`);
  let fundedSum = 0n, unfundedShares = 0n;
  const alive: bigint[] = [];
  for (const id of knownIds) {
    const c = getClaim(id);
    if (!c) continue;
    alive.push(id);
    if (c.assets !== null) fundedSum += c.assets; else unfundedShares += c.shares;
  }
  knownIds = alive;
  must(s.vaultSbtc >= fundedSum, `${tag}: I-V vault sBTC ${s.vaultSbtc} >= funded claims ${fundedSum}`);
  must(s.vaultHbtc >= unfundedShares, `${tag}: I-H vault hBTC ${s.vaultHbtc} >= unfunded shares ${unfundedShares}`);
  for (const [id, n] of paidOut) must(n <= 1, `${tag}: I-1x claim ${id} paid ${n} times`);
  return s;
}

describe("hBTC share-price invariants — fast-check on mainnet fork", () => {
  it("random action sequences preserve SPEC invariants", () => {
    // seed actors with sBTC from a whale (impersonated in simnet only)
    for (const a of actors) expect(simnet.callPublicFn(SBTC, "transfer", [Cl.uint(150_000_000n), Cl.principal(WHALE), Cl.principal(a), Cl.none()], WHALE).result).toBeOk(Cl.bool(true));
    const cid0 = u(ro(STATE, "get-claim-id"));
    for (let i = 1n; i <= cid0; i++) knownIds.push(i);
    const s0 = globalInv("init");
    console.log("init", s0, "existing claims", knownIds.length);

    const actorArb = fc.integer({ min: 0, max: actors.length - 1 });
    const amtArb = fc.oneof(fc.constantFrom(99n, 100n, 101n, 1_000n, 12_345_678n), fc.bigInt({ min: 100n, max: 60_000_000n }));
    const fracArb = fc.oneof(fc.constant(1.0), fc.constant(0.5), fc.double({ min: 0.0001, max: 1, noNaN: true }));
    const timeArb = (w: bigint) => fc.constantFrom(0n, 1n, 600n, 14_400n, w - 601n, w, w + 600n, 259_200n, 259_200n + 600n);
    const action = fc.oneof(
      { weight: 4, arbitrary: fc.record({ k: fc.constant("deposit"), who: actorArb, amt: amtArb }) },
      { weight: 3, arbitrary: fc.record({ k: fc.constant("request"), who: actorArb, frac: fracArb, express: fc.boolean() }) },
      { weight: 1, arbitrary: fc.record({ k: fc.constant("cancel"), who: actorArb, pick: fc.nat() }) },
      { weight: 3, arbitrary: fc.record({ k: fc.constant("fund"), who: actorArb, pick: fc.nat(), asManager: fc.boolean() }) },
      { weight: 1, arbitrary: fc.record({ k: fc.constant("fundMany"), picks: fc.array(fc.nat(), { minLength: 1, maxLength: 6 }) }) },
      { weight: 2, arbitrary: fc.record({ k: fc.constant("redeem"), who: actorArb, pick: fc.nat() }) },
      { weight: 2, arbitrary: fc.record({ k: fc.constant("redeemMany"), who: actorArb, picks: fc.array(fc.nat(), { minLength: 1, maxLength: 8 }), dup: fc.boolean() }) },
      { weight: 3, arbitrary: fc.record({ k: fc.constant("log"), mode: fc.constantFrom("max", "max+1", "zero", "rand", "one"), pos: fc.boolean(), r: fc.bigInt({ min: 1n, max: 2_500_000n }) }) },
      { weight: 1, arbitrary: fc.record({ k: fc.constant("settle") }) },
      { weight: 3, arbitrary: fc.record({ k: fc.constant("time"), sel: fc.nat({ max: 8 }) }) },
    );

    let steps = 0;
    fc.assert(
      fc.property(fc.array(action, { minLength: 3, maxLength: 10 }), (acts) => {
        for (const act of acts as any[]) {
          steps++; const t0s = Date.now();
          const pre = st();
          const live = knownIds.filter((id) => getClaim(id) !== null);
          const pickId = (n: number) => (live.length ? live[n % live.length] : 999_999n);
          let r: any; let tag = act.k;
          switch (act.k) {
            case "deposit": {
              const who = actors[act.who];
              const preview = u(ro(VAULT, "preview-deposit", [Cl.uint(act.amt)]));
              r = simnet.callPublicFn(VAULT, "deposit", [Cl.uint(act.amt), Cl.none()], who).result;
              if (isOk(r)) {
                const post = st();
                must(u(r) === preview, `deposit shares == preview`);
                must(post.price >= pre.price, `D1 deposit lowered price ${pre.price} -> ${post.price}`);
                must((u(r) * post.price) / B <= act.amt, `D2 deposit favours user: ${u(r)} sh worth ${(u(r) * post.price) / B} > ${act.amt}`);
                must(post.ta === pre.ta + act.amt, `deposit TA accounting`);
              }
              break;
            }
            case "request": {
              const who = actors[act.who];
              const hb = bal(`${D}.token-hbtc`, who);
              const sh = BigInt(Math.floor(Number(hb) * act.frac));
              r = simnet.callPublicFn(VAULT, "request-redeem", [Cl.uint(sh), Cl.bool(act.express)], who).result;
              if (isOk(r)) { knownIds.push(u(r)); const post = st(); must(post.price === pre.price, `request-redeem moved price`); }
              break;
            }
            case "cancel": {
              const id = pickId(act.pick); const c = getClaim(id);
              r = simnet.callPublicFn(VAULT, "cancel-redeem", [Cl.uint(id)], c ? c.user : actors[act.who]).result;
              if (isOk(r)) must(c !== null && c.assets === null && !c.express, `cancel of funded/express claim succeeded`);
              break;
            }
            case "fund": {
              const id = pickId(act.pick); const c = getClaim(id);
              const caller = act.asManager ? MANAGER : actors[act.who];
              r = simnet.callPublicFn(VAULT, "fund-claim", [Cl.uint(id)], caller).result;
              if (isOk(r)) {
                const post = st();
                must(c !== null && c.assets === null, `fund of funded/missing claim`);
                must(act.asManager || pre.t >= c!.ts, `public fund before cooldown`);
                must(u(r) === (c!.shares * pre.price) / B, `fund assets != shares*price`);
                if (post.supply > 0n) must(post.price >= pre.price, `F2 fund lowered price ${pre.price} -> ${post.price}`);
              }
              tag = act.asManager ? "fund(manager)" : "fund(public)";
              break;
            }
            case "fundMany": {
              const ids = act.picks.map(pickId);
              r = simnet.callPublicFn(VAULT, "fund-claim-many", [Cl.list(ids.map((i: bigint) => Cl.uint(i)))], MANAGER).result;
              if (isOk(r)) { const post = st(); if (post.supply > 0n) must(post.price >= pre.price, `F2 fund-many lowered price`); }
              break;
            }
            case "redeem":
            case "redeemMany": {
              let ids: bigint[] = act.k === "redeem" ? [pickId(act.pick)] : act.picks.map(pickId);
              if (act.k === "redeemMany" && act.dup && ids.length) ids = [...ids, ids[0], ids[0]];
              const before = new Map(ids.map((i) => [i, getClaim(i)]));
              const ubal = new Map<string, bigint>();
              for (const c of before.values()) if (c) ubal.set(c.user, bal(SBTC, c.user));
              r = act.k === "redeem"
                ? simnet.callPublicFn(VAULT, "redeem", [Cl.uint(ids[0])], actors[act.who]).result
                : simnet.callPublicFn(VAULT, "redeem-many", [Cl.list(ids.map((i) => Cl.uint(i)))], actors[act.who]).result;
              // per-claim accounting: each claim deleted iff paid exactly net once
              const expected = new Map<string, bigint>();
              for (const [id, c] of before) {
                const after = getClaim(id);
                if (c && after === null) { paidOut.set(id, (paidOut.get(id) ?? 0) + 1); if (!expected.has(c.user)) expected.set(c.user, 0n); expected.set(c.user, expected.get(c.user)! + (c.assets! - c.fee!)); }
              }
              for (const [usr, b0] of ubal) {
                const got = bal(SBTC, usr) - b0;
                must(got === (expected.get(usr) ?? 0n), `RM redeem paid ${usr} ${got} but deleted claims net ${expected.get(usr) ?? 0n}`);
              }
              const post = st();
              must(post.price === pre.price, `redeem moved share price`);
              break;
            }
            case "log": {
              const maxR = (pre.maxReward * pre.ta) / BPS;
              const amt = act.mode === "max" ? maxR : act.mode === "max+1" ? maxR + 1n : act.mode === "zero" ? 0n : act.mode === "one" ? 1n : act.r;
              r = simnet.callPublicFn(`${D}.controller-hbtc-v1`, "log-reward", [Cl.uint(amt), Cl.bool(act.pos)], REWARDER).result;
              if (isOk(r)) {
                const post = st();
                must(amt <= maxR, `R log-reward above max-reward accepted (${amt} > ${maxR})`);
                must(post.lastLog >= pre.lastLog + pre.window, `R4 log-reward inside update-window (txTime=${post.lastLog} last=${pre.lastLog} w=${pre.window})`);
                const diff = post.price > pre.price ? post.price - pre.price : pre.price - post.price;
                must(diff * BPS < 8n * pre.price, `R3 price moved >= 8 bps in one log (${pre.price}->${post.price})`);
                must(post.lastLog > pre.lastLog && post.lastLog <= post.t, `last-log-ts not updated to tx block time`);
              }
              tag = `log(${act.mode},${act.pos ? "+" : "-"})`;
              break;
            }
            case "settle": {
              r = simnet.callPublicFn(`${D}.controller-hbtc-v1`, "settle-pending", [], MANAGER).result;
              if (isOk(r)) { const post = st(); must(post.price === pre.price, `S1 settle moved price`); }
              break;
            }
            case "time": {
              const opts = [0n, 1n, 600n, 14_400n, pre.window - 601n, pre.window, pre.window + 600n, 259_200n, 259_200n + 600n];
              advance(opts[act.sel]); r = Cl.ok(Cl.bool(true)); tag = "time";
              break;
            }
          }
          tally(tag, r);
          globalInv(`after ${tag}`);
          if (steps % 25 === 0) process.stderr.write(`step ${steps} ${tag} ${Date.now() - t0s}ms live=${knownIds.length}\n`);
        }
        return true;
      }),
      { numRuns: RUNS, seed: SEED, endOnFailure: true, verbose: 1 },
    );
    const summary = { runs: RUNS, seed: SEED, steps, claimsTracked: knownIds.length, violations, stats, final: st() };
    fs.mkdirSync("logs", { recursive: true });
    fs.writeFileSync(`logs/fv-fuzz-seed${SEED}.json`, JSON.stringify(summary, (_, v) => (typeof v === "bigint" ? v.toString() : v), 1));
    console.log(JSON.stringify(summary, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    expect(violations).toEqual([]);
  });
});
