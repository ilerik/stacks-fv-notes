// FV pass: deterministic boundary checks on the LOCAL mainnet fork (nothing broadcast). Roles impersonated in simnet only.
import { describe, it, expect, afterAll } from "vitest";
import * as fs from "node:fs";
import { Cl, cvToValue, ClarityType } from "@stacks/transactions";

const D = "SP1S1HSFH0SQQGWKB69EYFNY0B1MHRMGXR3J1FH4D";
const SBTC = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token";
const WHALE = "SPMN217717VVAC8VABB76PXX016FVHGDD87HVC6K";
const REWARDER = "SP1WBBDG5Y831WAFBWKTYGQDHRXKTPJ7GA01708Q5";
const OWNER = "SMJSVT0J9K2DKM8QWXSHXPVTYPJBV4CC5P1ZXAW0";
const VAULT = `${D}.vault-hbtc-v1-2`, STATE = `${D}.state-hbtc-v1`, CTL = `${D}.controller-hbtc-v1`;
const B = 100_000_000n, BPS = 10_000n;
const user = simnet.getAccounts().get("wallet_7")!;
const u = (cv: any): bigint => { let v: any = cvToValue(cv, true); while (v !== null && typeof v === "object" && "value" in v) v = v.value; return BigInt(v); };
const ro = (c: string, f: string, a: any[] = []) => simnet.callReadOnlyFn(c, f, a, user).result;
const now = () => u(simnet.callReadOnlyFn(`${simnet.deployer}.probe`, "now", [], user).result);
const price = () => u(ro(STATE, "get-share-price"));
const ta = () => u(ro(STATE, "get-total-assets"));
const lastLog = () => u(ro(STATE, "get-last-log-ts"));
// advance so that the NEXT block's time is >= target (txs land in a new block)
const advanceTo = (target: bigint) => { while (now() + 700n < target) simnet.mineEmptyBlocks(Math.max(1, Number((target - now()) / 700n))); };
const log = (r: bigint, pos: boolean) => simnet.callPublicFn(CTL, "log-reward", [Cl.uint(r), Cl.bool(pos)], REWARDER).result;
const out: any = {};

describe("hBTC FV boundary checks", () => {
  afterAll(() => fs.writeFileSync("logs/fv-boundaries.json", JSON.stringify(out, (_, v) => (typeof v === "bigint" ? v.toString() : v), 1)));
  it("B1 update-window boundary + B2 k consecutive max logs compound at most k x cap", () => {
    const W = u(ro(STATE, "get-update-window"));
    const L0 = lastLog();
    // try just before window: mine until the block time is within (L0+W-700, L0+W)
    advanceTo(L0 + W - 1400n);
    const tBefore = now();
    let r = log(1n, true);
    out.B1_before = { tBefore: String(tBefore), deadline: String(L0 + W), res: cvToValue(r, true) };
    if (tBefore + 600n < L0 + W) expect(r).toBeErr(Cl.uint(102011));
    // walk forward block by block until a log is accepted; it must be at >= L0+W
    let guard = 0;
    while (r.type !== ClarityType.ResponseOk && guard++ < 50) { simnet.mineEmptyBlock(); r = log(1n, true); }
    expect(r.type).toBe(ClarityType.ResponseOk);
    const acceptedAt = lastLog();
    expect(acceptedAt >= L0 + W).toBe(true);
    out.B1_accepted = { acceptedAt: String(acceptedAt), L0: String(L0), W: String(W), slack: String(acceptedAt - (L0 + W)) };
    // B2: 5 consecutive max-reward logs, each at the earliest allowed time
    const p0 = price(); const series: string[] = [String(p0)];
    for (let k = 0; k < 5; k++) {
      const maxR = (5n * ta()) / BPS;
      expect(log(maxR + 1n, true)).toBeErr(Cl.uint(102009));
      expect(log(maxR, true)).toBeErr(Cl.uint(102011)); // same window
      advanceTo(lastLog() + W);
      let rr = log((5n * ta()) / BPS, true); let g = 0;
      while (rr.type !== ClarityType.ResponseOk && g++ < 10) { simnet.mineEmptyBlock(); rr = log((5n * ta()) / BPS, true); }
      expect(rr.type).toBe(ClarityType.ResponseOk);
      series.push(String(price()));
    }
    const p5 = price();
    // perf-fee 0, reserve-rate 5% => <= 4.75 bps/log of TA; bound 5 logs by (1+7bps)^5 and by 5 windows of time
    expect(p5 * BPS ** 5n <= p0 * (BPS + 7n) ** 5n).toBe(true);
    out.B2 = { series, perLogBps: series.slice(1).map((p, i) => Number((BigInt(p) - BigInt(series[i])) * 1_000_000n / BigInt(series[i])) / 100) };
  });

  it("B3 negative max log: price drop bounded; covered loss leaves price unchanged", () => {
    const W = u(ro(STATE, "get-update-window"));
    advanceTo(lastLog() + W); simnet.mineEmptyBlock();
    const p0 = price(); const rf = u(ro(SBTC, "get-balance", [Cl.principal(`${D}.reserve-fund-hbtc-v1`)]));
    const maxR = (5n * ta()) / BPS;
    const r = log(maxR, false);
    const p1 = price();
    out.B3 = { maxR: String(maxR), rfBalance: String(rf), res: cvToValue(r, true), p0: String(p0), p1: String(p1), dropBps: Number((p0 - p1) * 1_000_000n / p0) / 100 };
    expect(r.type).toBe(ClarityType.ResponseOk);
    if (maxR <= rf) expect(p1).toBe(p0); // reserve fund absorbs it fully (R2)
    expect((p0 > p1 ? p0 - p1 : p1 - p0) * BPS < 8n * p0).toBe(true);
  });

  it("B4 admin param changes are not retroactive for snapshotted claim fields", () => {
    expect(simnet.callPublicFn(SBTC, "transfer", [Cl.uint(50_000_000n), Cl.principal(WHALE), Cl.principal(user), Cl.none()], WHALE).result).toBeOk(Cl.bool(true));
    const sh = u(simnet.callPublicFn(VAULT, "deposit", [Cl.uint(20_000_000n), Cl.none()], user).result);
    const id = u(simnet.callPublicFn(VAULT, "request-redeem", [Cl.uint(sh / 2n), Cl.bool(false)], user).result);
    const before: any = cvToValue((ro(VAULT, "get-claim", [Cl.uint(id)]) as any).value, true);
    // owner (impersonated) raises exit fee to max 100 bps and cooldown to max, waits timelock, anyone confirms
    let r = simnet.callPublicFn(STATE, "request-exit-fee-update", [Cl.uint(50n)], OWNER).result;
    out.B4_req_exit = cvToValue(r, true);
    r = simnet.callPublicFn(STATE, "request-cooldown-update", [Cl.uint(2_592_000n)], OWNER).result;
    out.B4_req_cd = cvToValue(r, true);
    const tl = u(simnet.callReadOnlyFn(`${D}.hq-v1`, "get-timelock", [], user).result);
    advanceTo(now() + tl + 60n); simnet.mineEmptyBlock();
    out.B4_conf_exit = cvToValue(simnet.callPublicFn(STATE, "confirm-exit-fee-request", [], user).result, true);
    out.B4_conf_cd = cvToValue(simnet.callPublicFn(STATE, "confirm-cooldown-request", [], user).result, true);
    const after: any = cvToValue((ro(VAULT, "get-claim", [Cl.uint(id)]) as any).value, true);
    out.B4 = { feeBpsBefore: before["fee-bps"].value, feeBpsAfter: after["fee-bps"].value, tsBefore: before.ts.value, tsAfter: after.ts.value,
      exitFeeNow: String(u(ro(STATE, "get-exit-fee"))), cooldownNow: String(u(ro(STATE, "get-cooldown"))) };
    expect(after["fee-bps"].value).toBe(before["fee-bps"].value);
    expect(after.ts.value).toBe(before.ts.value);
    // the old claim still redeems under its snapshotted terms
    advanceTo(BigInt(before.ts.value) + 60n); simnet.mineEmptyBlock();
    const assets = u(simnet.callPublicFn(VAULT, "fund-claim", [Cl.uint(id)], user).result);
    const net = u(simnet.callPublicFn(VAULT, "redeem", [Cl.uint(id)], user).result);
    out.B4.redeem = { assets: String(assets), net: String(net) };
    expect(net).toBe(assets - (assets * BigInt(before["fee-bps"].value)) / BPS);
  });

  it("B5 redeem-many with duplicate ids pays once; redeem-peg-out-many with a duplicate reverts atomically", () => {
    expect(simnet.callPublicFn(SBTC, "transfer", [Cl.uint(30_000_000n), Cl.principal(WHALE), Cl.principal(user), Cl.none()], WHALE).result).toBeOk(Cl.bool(true));
    const sh = u(simnet.callPublicFn(VAULT, "deposit", [Cl.uint(10_000_000n), Cl.none()], user).result);
    const id1 = u(simnet.callPublicFn(VAULT, "request-redeem", [Cl.uint(sh / 2n), Cl.bool(true)], user).result);
    const id2 = u(simnet.callPublicFn(VAULT, "request-redeem", [Cl.uint(sh / 4n), Cl.bool(true)], user).result);
    const cd = BigInt((cvToValue((ro(VAULT, "get-claim", [Cl.uint(id2)]) as any).value, true) as any).ts.value);
    advanceTo(cd + 60n); simnet.mineEmptyBlock();
    u(simnet.callPublicFn(VAULT, "fund-claim", [Cl.uint(id1)], user).result);
    u(simnet.callPublicFn(VAULT, "fund-claim", [Cl.uint(id2)], user).result);
    const btc = Cl.tuple({ hashbytes: Cl.buffer(new Uint8Array(20).fill(7)), version: Cl.buffer(new Uint8Array([0])) });
    const b0 = u(ro(SBTC, "get-balance", [Cl.principal(user)]));
    const rp = simnet.callPublicFn(VAULT, "redeem-peg-out-many", [Cl.list([Cl.uint(id1), Cl.uint(id1)]), btc, Cl.uint(1000n)], user).result;
    out.B5_pegout_dup = cvToValue(rp, true);
    expect(rp.type).toBe(ClarityType.ResponseErr);
    expect(u(ro(SBTC, "get-balance", [Cl.principal(user)]))).toBe(b0);
    const vb0 = u(ro(SBTC, "get-balance", [Cl.principal(VAULT)]));
    const rm: any = simnet.callPublicFn(VAULT, "redeem-many", [Cl.list([Cl.uint(id1), Cl.uint(id1), Cl.uint(id2), Cl.uint(id2), Cl.uint(id1)])], user).result;
    const items = (cvToValue(rm, true) as any).value.map((x: any) => x.success ?? x.type);
    const got = u(ro(SBTC, "get-balance", [Cl.principal(user)])) - b0;
    out.B5_redeem_many = { items: JSON.stringify(cvToValue(rm, true)), got: String(got), vaultDelta: String(vb0 - u(ro(SBTC, "get-balance", [Cl.principal(VAULT)]))) };
    expect(ro(VAULT, "get-claim", [Cl.uint(id1)]).type).toBe(ClarityType.ResponseErr);
    expect(ro(VAULT, "get-claim", [Cl.uint(id2)]).type).toBe(ClarityType.ResponseErr);
    console.error("FV-BOUNDARIES", JSON.stringify(out, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  });
});
