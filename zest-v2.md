# Zest Protocol v2 — formal verification of v0-8-market liquidation and Lazer price binding

Independent research note. Not an audit, not a bounty report, and not a guarantee that the contracts are free of bugs.

Verification date: 2026-11-27 YEKT (UTC+5). This note describes work done on a local clarinet-sdk mainnet-fork simnet. Nothing was signed or broadcast. Pyth Lazer updates used in the tests were signed with a test key after the trusted-signer set was replaced **inside the simnet only**. The live Pyth and DIA services were not called.

## Scope and pin

- Program: [Zest Protocol V2](https://immunefi.com/bug-bounty/zest-protocol-v2/information/) on Immunefi.
- Live market: `SP1A27KFY4XERQCCRCARCYD1CC5N7M6688BSYADJ7.v0-8-market` (the `v0-market-vault` implementation at the fork).
- Public source: [`Zest-Protocol/zest-v2-contracts@f2fce52672bf5bca2c082a132b7ea6edd769b324`](https://github.com/Zest-Protocol/zest-v2-contracts/commit/f2fce52672bf5bca2c082a132b7ea6edd769b324), file [`mainnet/contracts/market/v0-8-market.clar`](https://github.com/Zest-Protocol/zest-v2-contracts/blob/f2fce52672bf5bca2c082a132b7ea6edd769b324/mainnet/contracts/market/v0-8-market.clar).
- On-chain source sha256: `0cbcded15244d35bf8a0bf8e567ea7c511ba98d3ba12ce6f4d78bcdd13312cc7`. After normalising contract-principal literals, comments, and whitespace, the residual against the file above was empty.
- Fork height: Stacks mainnet **9,590,000**.
- Line references below are to that public file.

What was modelled or exercised:

- Liquidation arithmetic in `liquidate-internal` and its helpers (`calc-liq-factor`, `calc-liq-factor-exp`, `calc-liq-factor-bound`, `calc-liq-debt-repay`, `calc-collateral-repay`, `calc-debt-repay-real`, `process-debt-asset`, `process-collateral-asset`, `calc-final-liquidation-amounts`, `scale-debt-for-liquidation`, dust sweep, `socialize-debt-asset`).
- Public liquidation entry points: `liquidate`, `liquidate-batch`, `liquidate-multi-with-feeds`.
- Borrow and `collateral-remove` health checks, including several such calls with different Lazer updates in one transaction.
- The market's Lazer path: `verify-lazer-update`, `collect-lazer-feed`, `load-price-feeds`, `resolve-pyth`, `normalize-pyth`, `check-confidence`, `price-resolve`, `oracle-timestamp-fresh`, `resolve-ztoken`.
- Deployed companions used by those paths: `v0-market-vault`, `v0-vault-sbtc`, `v0-vault-usdc`, `v0-vault-stx`, `v0-egroup`, `pyth-lazer-oracle`, `pyth-lazer-decoder-v1`.

Live configuration assumed, and re-read from the fork: egroups 0–19 each have one collateral bit (the multi-collateral branch of `no-collateral-left` is unreachable today; the Z3 model still allows a generic collateral set); `LIQ-CURVE-EXP = 1e4` (linear); maximum penalty 10% in every group; maximum confidence 1,000 bps; Lazer max-staleness 120 s for assets 0–7 and 10–13.

## Properties

| ID | Property |
|---|---|
| P-GATE | A liquidation commits only if the position's LTV is ≥ that egroup's `LTV-LIQ-PARTIAL`. |
| P-SEIZE | Collateral value seized ≤ debt repaid × (1 + penalty), plus at most `(2 + 2 · index)` debt base units × (1 + max penalty) and `4e-8` USD of rounding. For every live asset this slack is less than $0.001. |
| P-SWEEP | The dust sweep only takes leftover collateral worth less than `(1 + index)` debt base units × (1 + max penalty) + `2e-8` USD. |
| P-SOC | Debt is socialised only when collateral < debt × (1 + max penalty), i.e. LTV ≥ 1e4 / (1e4 + pmax) ≈ 90.9% at a 10% max penalty. |
| P-NO-STRAND | After a liquidation, a borrower with no collateral left has no debt left. |
| P-FLOW | The liquidator's token deltas equal the printed `debt-repaid` / `collateral-seized`. |
| P-DEBT / P-PEN | A liquidation does not remove more scaled debt than the borrower holds, does not repay more than is owed, and keeps the penalty inside `[LIQ-PENALTY-MIN, LIQ-PENALTY-MAX]`. |
| P-ATOMIC | A failed `liquidate` or `liquidate-multi-with-feeds` leaves the borrower position and the liquidator balances unchanged. |
| P-PRICE | The collateral price used equals the signed BTC feed, normalised to 8 decimals, multiplied by the cached `lindex` for zsBTC. |
| P-ORACLE | An update is accepted only if: there is exactly one update; the channel is 3 or 4; the signature is trusted; for each known feed id in {1, 7, 45}, all required fields are present and `conf > 0`; there are at least 3 publishers; feed timestamp ≤ envelope timestamp; no duplicate feed id; `p > 0`; `expo + 8 ∈ [−18, 18]`; `conf ≤ 10%` of price; timestamp ≤ now + 60 s; age ≤ 120 s; timestamp ≥ the last accepted timestamp for that feed key. On accept, the stored last-update is the maximum. |
| P-COMBO | Several `borrow` / `collateral-remove` calls with different Lazer updates in one transaction leave the position healthy at the prices of the last health-checked call. |

## Method

1. **Z3** (`z3-solver` 5.4.1) over a line-by-line integer model of one liquidation (`liq_model.py`). Floors are encoded as `q·b ≤ a < (q+1)·b`. Bounds: prices in `[1, 1e16]` as 8-decimal USD per whole token, index in `[1, 10]`, decimals in `{6, 8}` for collateral and for debt, and all products `< 2^128` (overflow aborts the transaction). The integer solver proved P-DEBT, P-PEN, and P-SWEEP, and timed out on the full seizure bound. The seizure bound was proved with a real relaxation (sound for unsatisfiable) on a four-way branch split (collateral-cap × scaled-debt-cap), then composed linearly: P-CORE + P-SWEEP ⇒ P-SEIZE, and P-SEIZE + P-DEBT + notional rounding ⇒ P-SOC. A real relaxation is not used as evidence of a counterexample; a `SAT` result in real mode is re-checked with the integer solver.
2. **Property tests** on the deployed bytecode with `fast-check`, `@stacks/clarinet-sdk` 4.1.0, and vitest 4.0.18, on a mainnet-fork simnet at height 9,590,000. This is what covers vault index, egroup config, Lazer signature verification, and transaction atomicity.
3. **Mutation tests** on a scratch copy of the on-chain source, installed on the fork through the real DAO path (`dao-multisig` propose → three approvals → execute, with signers impersonated only inside the simnet). An unmutated copy was run first and matched the deployed outcome mix. Planted mutations had to be rejected by the corresponding property.

There is no TLA+ model. Batch atomicity and in-transaction update ordering follow from Clarity's all-or-nothing public-call semantics and were tested on the fork.

## Results

**Z3.** P-CORE and P-SWEEP were proved for all four decimal pairs and all four branches (16/16). P-DEBT and P-PEN were proved for all four decimal pairs. The P-SEIZE and P-SOC compositions were proved. No lemma in this set returned `UNKNOWN` or `VIOLATED` in the final run.

**Fork, liquidation.** 170 runs, 75 committed liquidations, 19 socialisations, 0 violations of P-GATE, P-SEIZE, P-SOC, P-NO-STRAND, P-FLOW, P-PRICE, or P-ATOMIC. The lowest socialisation LTV observed was 9,310 bps, which is above the 9,091 bps (≈ 90.9%) floor implied by P-SOC. A batch that repeats the same borrower after a successful item returns an error and reverts the whole transaction, which is P-ATOMIC.

**Fork, oracle.** 540 cases across 21 fault classes, 0 violations of P-ORACLE or P-PRICE. Every planted fault was rejected with an oracle error (`u400012`, `u400015`, or `u400022`). Valid edges (age = 120 s, future skew = 60 s, confidence = 10%, alternate exponents, an unknown extra feed id) were accepted at the exact normalised price. The monotonicity check is non-strict (`timestamp >= last accepted`). A second update with the same feed timestamp and a different price is accepted; using that would require the trusted Pyth signer to sign two different prices for one timestamp, which is a third-party trust assumption and was not treated as a market bug.

**Fork, same-transaction combination.** 18 successful multi-call sequences with different updates, 0 violations of P-COMBO. The highest post-transaction LTV observed was 5,996 bps, against an `LTV-BORROW` of 6,000 bps.

**Mutations.** Five planted bugs were caught, five for five:

| Mutation | What it breaks | Evidence |
|---|---|---|
| `pen10x` | Penalty scaled up | Fork: P-SEIZE × 4. Z3: P-CORE `VIOLATED`. |
| `sweep-always` | Dust sweep always takes remaining collateral | Fork: P-SEIZE × 11, P-SOC × 2. Z3: P-SWEEP `VIOLATED`. |
| `no-dup-feed` | Duplicate Lazer feed ids accepted | Fork: 6 cases. |
| `no-monotonic` | Older timestamps accepted | Fork, seed 3: 5 cases. Seed 1 drew no replay and is not evidence either way. |
| `no-borrow-health` | Borrow / remove skips the health check | Fork: P-COMBO × 5, max LTV 6,278 bps > 6,000. |

P-GATE held in every unmutated run, but **no planted mutation kills the P-GATE check itself**. Removing the LTV assert, and also the underflow that fires on a healthy position one step earlier, still caused every healthy liquidation to abort further down (`UnwrapFailure`). That is defence in depth. It also means the harness check for P-GATE is not mutation-proven.

No property in the table, other than the acknowledged P-GATE mutation gap, was left in a violated or failing state. This is not a statement about the untested paths listed next.

## What was not covered

- Other collateral assets: zSTX, zstSTX, zUSDC, and stBTC / zstBTC priced with the `data-stbtc-v1` ratio.
- USDH / DIA debt (and zUSDH, which is in no egroup at the fork).
- CLMM pool, router, and LP math.
- Disabled collateral, flashloans, DAO or registry changes, grace periods, and pause — several of these are out of the program's scope as well.
- Internals of the third-party `pyth-lazer-oracle` and `pyth-lazer-decoder-v1` contracts, beyond the market's acceptance checks.
- Interest accrual over long time horizons, and cross-transaction ordering beyond what a single Clarity public call already makes atomic.
- Any deploy or commit after `f2fce52`, or any state change after fork height 9,590,000.

## Reproduce

Requires Python 3, Node.js, `z3-solver` 5.4.1, and network access only to the Hiro API (read-only fork data) plus package registries. Do not point this at live Pyth, DIA, or mainnet.

```bash
cd zest-v2/poc
npm ci --ignore-scripts
python3 -m venv /tmp/zest-fv && /tmp/zest-fv/bin/pip install z3-solver==5.4.1
FV_PY=/tmp/zest-fv/bin/python scripts/fv-run.sh            # Z3 (about 3 s) then fork fuzz (about 25 min)
FV_PY=/tmp/zest-fv/bin/python scripts/fv-run.sh z3   # proofs only
```

Expected baseline: Z3 prints `P-SOC corollary: PROVED` and `P-SEIZE composition: PROVED`, and no `VIOLATED` or `UNKNOWN` lines. Each fork test prints an `FV-SUMMARY` with an empty `violations` object and the vitest file passes. Logs are written under `poc/logs/`.

Mutation commands, run against a copy installed through the DAO path on the fork, must fail as follows:

```bash
FV_MARKET=copy FV_RUNS=30 npx vitest run tests/fv-liq.test.ts                       # unmutated copy: pass
FV_MARKET=copy FV_MUT=pen10x       FV_RUNS=30 npx vitest run tests/fv-liq.test.ts    # fail P-SEIZE / P-SOC
FV_MARKET=copy FV_MUT=sweep-always FV_RUNS=30 npx vitest run tests/fv-liq.test.ts    # fail P-SEIZE / P-SOC
FV_MARKET=copy FV_MUT=no-monotonic FV_SEED=3 FV_RUNS=200 npx vitest run tests/fv-oracle.test.ts
FV_MARKET=copy FV_MUT=no-dup-feed  FV_RUNS=120 npx vitest run tests/fv-oracle.test.ts
FV_MARKET=copy FV_MUT=no-borrow-health FV_RUNS=25 npx vitest run tests/fv-combo.test.ts
```

The mutation runs need the market source. Before the first `FV_MARKET=copy` run, fetch it with `node scripts/fetch-market.mjs`. It downloads the on-chain `v0-8-market` source from the public Hiro API and checks it against the pinned sha256 `0cbcded15244d35bf8a0bf8e567ea7c511ba98d3ba12ce6f4d78bcdd13312cc7`. The unmutated tests against the deployed market do not need it.
