// FV harness for Zest v2 (LOCAL clarinet-sdk simnet fork only; nothing is signed for mainnet or broadcast).
// FV_MARKET=deployed (default): drive the deployed SP1A27…v0-8-market.
// FV_MARKET=copy: deploy the on-chain v0-8-market source (optionally with a scratch mutation FV_MUT) as
//   SP1A27….v0-8-market-fv and install it through the real DAO path (dao-multisig propose/approve/execute,
//   signers impersonated inside the simnet) so the vaults and market-vault accept it. Used to prove the checks fail.
import { Cl, cvToValue, getAddressFromPrivateKey, randomPrivateKey } from "@stacks/transactions";
import { readFileSync, existsSync } from "fs";
import { buildUpdate, TEST_PUB, Feed } from "../lazer";

export const Z = "SP1A27KFY4XERQCCRCARCYD1CC5N7M6688BSYADJ7";
export const SBTC = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token";
export const USDC = "SP120SBRBQJ00MCWS7TM5R8WJNTTKD5K0HFRC2CNE.usdcx";
export const WSTX = `${Z}.wstx`;
export const SBTC_WHALE = "SPMN217717VVAC8VABB76PXX016FVHGDD87HVC6K";
export const USDC_WHALES = ["SP3A7MGAH0SKC1ACS854PHXHVWE031FYQCBA8M51D", "SP1H07DSRT0T5X8YWHPVYPNWVPA2DZ1NNNNF879JN", "SP2354VG5SC14G0522NCHV5ERYVQTE8WFHW34YK4P"];
export const DAO_SIGNERS = ["SP30WKSXADBATRHE9TA404T708J8PBCXSFFJ7SXER", "SP1RAFPCT3NEDXZ45EDTE9G0SW9352RMYH3HGTBED", "SP16EG8MSHD89J8XRA5S45RSE2RG60GE1524CXT1P"];
// Public pinned source of the deployed v0-8-market, fetched from the Hiro API and sha256-checked by
// `node scripts/fetch-market.mjs` (needed only for FV_MARKET=copy / mutation runs).
export const MARKET_SRC = new URL("../../.market-src/v0-8-market.clar", import.meta.url).pathname;
export const FEED = { BTC: 1, USDC: 7, STX: 45 } as const;
export const MAX64 = (1n << 64n) - 1n;

// Scratch mutations of the REAL market source (each must make at least one property fail).
export const MUTATIONS: Record<string, { from: string; to: string; why: string; also?: [string, string][] }> = {
  // P-GATE is enforced twice: L1400 assert AND L733 (- ltv-curr ltv-liq-partial) underflows for healthy positions.
  // "no-healthy-check" alone is therefore an equivalent mutant (healthy liquidations abort with ArithmeticUnderflow).
  "no-gate-both": { from: "(health-check  (asserts! (>= current-ltv ltv-liq-partial) ERR-HEALTHY))",
                    to: "(health-check  (asserts! (>= current-ltv u0) ERR-HEALTHY))",
                    also: [["(min BPS (div-bps-down (- ltv-curr ltv-liq-partial) (- ltv-liq-full ltv-liq-partial))))",
                            "(min BPS (div-bps-down (- (+ ltv-curr BPS) ltv-liq-partial) (- ltv-liq-full ltv-liq-partial))))"]],
                    why: "S-5b: drop both the health assert and the factor underflow guard" },
  "pen10x": { from: "(coll-usd-expected (calc-liq-collateral-repay debt-actual-usd liq-penalty))",
              to: "(coll-usd-expected (calc-liq-collateral-repay debt-actual-usd (* u10 liq-penalty)))",
              why: "S-1: seize collateral with 10x the penalty" },
  "sweep-always": { from: "(coll-final (if (is-eq remaining-debt-to-repay u0) user-coll-balance coll-final-raw)))",
              to: "(coll-final (if (>= remaining-debt-to-repay u0) user-coll-balance coll-final-raw)))",
              why: "S-2: dust sweep always fires (takes all collateral)" },
  "no-monotonic": { from: "      (>= ts prev))))", to: "      (or true (>= ts prev)))))",
              why: "S-3: drop the per-feed monotonic timestamp check" },
  "no-dup-feed": { from: "(asserts! (is-none (find-compact-feed feed-id (get feeds state))) ERR-ORACLE-PYTH)",
              to: "(asserts! (or true (is-none (find-compact-feed feed-id (get feeds state)))) ERR-ORACLE-PYTH)",
              why: "S-4: allow a duplicated feed id inside one update" },
  "no-borrow-health": { from: "(asserts! (try! (is-healthy-with-mask collateral-value debt-post-increased future-mask)) ERR-UNHEALTHY)",
              to: "(asserts! (or true (try! (is-healthy-with-mask collateral-value debt-post-increased future-mask))) ERR-UNHEALTHY)",
              why: "S-6: borrow skips the post-borrow health check" },
  "no-healthy-check": { from: "(health-check  (asserts! (>= current-ltv ltv-liq-partial) ERR-HEALTHY))",
              to: "(health-check  (asserts! (>= current-ltv u0) ERR-HEALTHY))",
              why: "S-5: liquidate healthy positions" },
};

export const val = (cv: any): any => cvToValue(cv, true);
export const big = (x: any): bigint => typeof x === "bigint" ? x : BigInt(typeof x === "object" && x !== null && "value" in x ? x.value : x);
export const ro = (c: string, f: string, a: any[] = [], s = Z) => simnet.callReadOnlyFn(c, f, a, s).result;
export const now = () => big(val(ro(`${simnet.deployer}.probe`, "now")));
export const newAddr = () => getAddressFromPrivateKey(randomPrivateKey(), "mainnet");
export const bal = (token: string, who: string) => big(val(ro(token, "get-balance", [Cl.principal(who)])).value ?? val(ro(token, "get-balance", [Cl.principal(who)])));

let MARKET = `${Z}.v0-8-market`;
export const market = () => MARKET;

export function installSigner() {
  const r = simnet.callPublicFn(`${Z}.pyth-lazer-oracle`, "set-trusted-signers",
    [Cl.list([Cl.tuple({ pubkey: Cl.buffer(TEST_PUB), "expires-at": Cl.uint(now() + 10_000_000n) })])], Z);
  if (r.result.type !== "ok") throw new Error("set-trusted-signers failed " + JSON.stringify(val(r.result)));
}

export function setupMarket(): { market: string; mutation: string | null } {
  installSigner();
  const mode = process.env.FV_MARKET ?? "deployed";
  const mut = process.env.FV_MUT ?? null;
  if (mode === "deployed") { if (mut) throw new Error("FV_MUT needs FV_MARKET=copy"); return { market: MARKET, mutation: null }; }
  if (!existsSync(MARKET_SRC)) throw new Error("market source missing: run `node scripts/fetch-market.mjs` first");
  let src = readFileSync(MARKET_SRC, "utf8");
  if (mut) {
    const m = MUTATIONS[mut]; if (!m) throw new Error("unknown FV_MUT " + mut);
    for (const [from, to] of [[m.from, m.to], ...(m.also ?? [])]) {
      const n = src.split(from).length - 1; if (n !== 1) throw new Error(`mutation ${mut} matched ${n} times`);
      src = src.replace(from, to);
    }
  }
  const name = "v0-8-market-fv";
  let d = simnet.deployContract(name, src, { clarityVersion: 4 }, Z);
  const vaults = ["v0-vault-stx", "v0-vault-sbtc", "v0-vault-ststx", "v0-vault-usdc", "v0-vault-usdh", "v0-vault-ststxbtc", "v0-vault-stbtc"];
  const script = `(define-public (execute) (begin
    (try! (contract-call? '${Z}.v0-market-vault set-impl '${Z}.${name}))
    ${vaults.map(v => `(try! (contract-call? '${Z}.${v} set-authorized-contract '${Z}.${name} true))`).join("\n    ")}
    (ok true)))`;
  d = simnet.deployContract("fv-install", script, { clarityVersion: 4 }, Z);
  let r = simnet.callPublicFn(`${Z}.dao-multisig`, "propose", [Cl.principal(`${Z}.fv-install`), Cl.bool(true)], Z);
  if (r.result.type !== "ok") throw new Error("propose " + JSON.stringify(val(r.result)));
  const id = big(val(r.result).value ?? val(r.result));
  for (const s of DAO_SIGNERS) simnet.callPublicFn(`${Z}.dao-multisig`, "approve", [Cl.uint(id)], s);
  r = simnet.callPublicFn(`${Z}.dao-multisig`, "execute", [Cl.uint(id), Cl.principal(`${Z}.fv-install`)], Z);
  if (r.result.type !== "ok") throw new Error("execute " + JSON.stringify(val(r.result)));
  const impl = val(ro(`${Z}.v0-market-vault`, "get-impl"));
  MARKET = `${Z}.${name}`;
  if (JSON.stringify(impl).indexOf(name) < 0) throw new Error("impl not switched " + JSON.stringify(impl));
  return { market: MARKET, mutation: mut };
}

export type Px = { btc: number; stx: number; usdc: number };
export function feedsFor(px: Px, opts: Partial<{ ts: bigint; env: bigint; channel: number; extra: Feed[]; only: number[] }> = {}) {
  const t = opts.ts ?? now() * 1_000_000n;
  const all: Feed[] = [
    { id: FEED.BTC, price: BigInt(Math.round(px.btc * 1e8)), expo: -8, conf: 1_000_000n, tsMicros: t },
    { id: FEED.USDC, price: BigInt(Math.round(px.usdc * 1e8)), expo: -8, conf: 10_000n, tsMicros: t },
    { id: FEED.STX, price: BigInt(Math.round(px.stx * 1e8)), expo: -8, conf: 10_000n, tsMicros: t },
  ].filter(f => !opts.only || opts.only.includes(f.id));
  return buildUpdate([...all, ...(opts.extra ?? [])], opts.env ?? t, opts.channel ?? 3);
}
export const someFeeds = (u: Buffer) => Cl.some(Cl.list([Cl.buffer(u)]));

export function fundSbtc(who: string, amt: bigint) {
  const r = simnet.callPublicFn(SBTC, "transfer", [Cl.uint(amt), Cl.principal(SBTC_WHALE), Cl.principal(who), Cl.none()], SBTC_WHALE);
  if (r.result.type !== "ok") throw new Error("fund sbtc " + JSON.stringify(val(r.result)));
}
export function fundUsdc(who: string, amt: bigint) {
  let left = amt;
  for (const w of USDC_WHALES) {
    if (left === 0n) break;
    const b = bal(USDC, w); const x = b < left ? b : left; if (x === 0n) continue;
    const r = simnet.callPublicFn(USDC, "transfer", [Cl.uint(x), Cl.principal(w), Cl.principal(who), Cl.none()], w);
    if (r.result.type === "ok") left -= x;
  }
  if (left > 0n) throw new Error("fund usdc short by " + left);
}
export function fundStx(who: string, amt: bigint) {
  const r = simnet.transferSTX(amt, who, simnet.getAccounts().get("wallet_1")!);
  if (r.result.type !== "ok") throw new Error("fund stx " + JSON.stringify(val(r.result)));
}

export function position(who: string) {
  const p = val(ro(`${Z}.v0-market-vault`, "get-position", [Cl.principal(who), Cl.uint(MAX64)]));
  const v = p.value ?? p;
  const coll = (v.collateral.value ?? v.collateral).map((e: any) => ({ aid: big((e.value ?? e).aid), amount: big((e.value ?? e).amount) }));
  const debt = (v.debt.value ?? v.debt).map((e: any) => ({ aid: big((e.value ?? e).aid), scaled: big((e.value ?? e).scaled) }));
  return { coll, debt, mask: big(v.mask) };
}
export function prints(res: any, action: string) {
  return (res.events ?? []).filter((e: any) => e.event === "print_event").map((e: any) => val(e.data.value))
    .map((x: any) => x.value ?? x).filter((x: any) => (x.action?.value ?? x.action) === action)
    .map((x: any) => { const d = x.data.value ?? x.data; const o: any = {}; for (const k of Object.keys(d)) { const y = d[k]; o[k] = y?.value ?? y; } return o; });
}
export function lindex(vault: string) { return big(val(ro(`${Z}.${vault}`, "get-liquidity-index"))); }
export function vaultIndex(vault: string) { return big(val(ro(`${Z}.${vault}`, "get-index"))); }
