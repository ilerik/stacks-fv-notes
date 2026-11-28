# Hermetica hBTC — formal verification of share-price and vault accounting

Independent research note. Not an audit, not a bounty report, and not a guarantee that the contracts are free of bugs.

Verification date: 2026-11-27 YEKT (UTC+5). This note describes work done on a local clarinet-sdk mainnet-fork simnet. Nothing was signed or broadcast, and no live third-party oracle or contract was exercised except as already-deployed state read into the local fork.

## Scope and pin

- Program: Hermetica hBTC vault on Stacks, Immunefi program [Hermetica](https://immunefi.com/bug-bounty/hermetica/information/).
- Public source: [`hermetica-fi/hermetica-contracts@4e473be781025ba43a13766fe8803a836a702713`](https://github.com/hermetica-fi/hermetica-contracts/commit/4e473be781025ba43a13766fe8803a836a702713) (`mainnet/` copies).
- Deployed contracts under `SP1S1HSFH0SQQGWKB69EYFNY0B1MHRMGXR3J1FH4D` were compared to that commit. After mapping Clarinet names to on-chain names and dropping comments, the residual was empty for every in-scope hBTC contract, including `state-hbtc-v1`, `vault-hbtc-v1-2`, and `controller-hbtc-v1`.
- Fork height: Stacks mainnet **9,566,000**.
- This note covers share-price and claim accounting on the vault / state / controller path. It does not cover `trading-hbtc-v2`, `zest-interface-hbtc-v2`, or third-party integrations (sBTC, Zest, Pyth, USDh).

Share price is `p = ⌊N · 1e8 / S⌋`, or `1e8` if `S = 0`, where `N = total-assets − pending-fees − pending-rf` and `S` is the hBTC total supply (including shares escrowed in the vault for unfunded claims). The writers of `total-assets`, `pending-fees`, `pending-rf`, and hBTC mint/burn are the private helpers behind `state.update-state`. The public callers of `update-state` in this version are `vault-hbtc-v1-2.{deposit, fund-claim, fund-claim-many}` and `controller-hbtc-v1.{log-reward, settle-pending}`.

## Properties

Stated as invariants of one successful transaction, unless noted.

| ID | Property |
|---|---|
| I1 | A deposit does not lower `p`. |
| I2 | The value of shares minted to the depositor, at both the pre- and post-deposit price, is ≤ the assets paid. |
| I3 | A 100-sat minimum deposit mints more than zero shares when `p ≤ 100×`. |
| I4 | A fund-claim pays `A = ⌊sh · p / 1e8⌋ ≤ N` and ≤ the claim's pro-rata share of `N`, and does not lower `p` for remaining holders. |
| I6 | `settle-pending` leaves `N` and `p` unchanged. |
| I7 | A profit log does not lower `p`. A loss that is fully covered by the reserve fund leaves `N`, and therefore `p`, unchanged. |
| I8 | Every successful `update-state` with post-supply > 0 satisfies `\|Δp\| · 1e4 < 8 · p` (the 7 bps max-deviation check, with one unit of truncation slack). A state update that would exceed that bound reverts. |
| I9 | An accepted reward log occurs only at `t ≥ last-log-ts + update-window` (79,200 s at the fork), and the logged amount is ≤ `max-reward · total-assets / 1e4` (5 bps of gross total assets at the fork). |
| I10 | `k` accepted logs require at least `(k − 1) · update-window` of elapsed time, so the price after `k` maximum logs is at most `p₀ · (1 + 7 bps)^k`. |
| I11 | Of the `update-state` call sites above, only `log-reward` can lower `p`. |
| I12 | `redeem` / `redeem-many` pay each claim at most once. A claim is deleted if and only if its net was paid. This uses the inductive vault invariant I-V: vault sBTC ≥ the sum of funded claim assets. |
| I13 | When the last claim is funded, `S = 0` and `p` resets to `1e8` without a deviation check. The first new depositor mints 1:1 and receives any residual `N`, which is at most dust (`< S/1e8 + 1` sats before the reset). |
| I14 | Vault hBTC ≥ the sum of unfunded claim shares. Express claims cannot be cancelled. Only unfunded claims can be cancelled. |
| I15 | A claim snapshots `fee-bps` and its timestamp at request time. Later owner changes to exit fee or cooldown do not apply to that claim. |
| I16 | `confirm-{mgmt,perf}-fee` is accepted only within one hour after a log, and only applies the owner's own request. |
| I17 | `redeem-peg-out` requires `tx-sender = contract-caller =` the claim user, and `assets ≥ max-fee`. `redeem-peg-out-many` is a `fold` with `try!` and is atomic. |

Identifiers follow the working spec's numbering, so the sequence is not contiguous.

## Method

1. **Z3** (`z3-solver`, unbounded integers with `[0, 2^128)` uints and Clarity floor division). Overflow, underflow, and division by zero abort the transaction and are treated as assumptions, not as cases. Eighteen lemmas are included in this release, encoded from the Clarity arithmetic. A lemma is counted as proved only when the solver returns unsatisfiable for the negation.
2. **Write-path case analysis** of every `var-set` / `ft-mint?` / `ft-burn?` on the accounting variables, to argue that the modelled helpers are the only writers (used for I11).
3. **Property tests** on the deployed bytecode, using `fast-check` and `@stacks/clarinet-sdk` 3.20.0 in a mainnet-fork simnet at height 9,566,000. Invariants were checked after every step. Privileged roles were impersonated only inside the simnet, to drive logs, settles, and fee changes. Seeds 1, 2, and 3, sixty runs each.

Boundary values included deposits of 99 / 100 / 101 / 1,000 sats, full, half, and random-fraction redeems, express on and off, log amounts 0 / 1 / max / max+1 / random of both signs, and time jumps around the update window and the cooldown. `redeem-many` was given duplicate claim ids.

## Results

Of the eighteen Z3 lemmas in this release, **seventeen were proved**. The one that was not:

- **D4** (unconstrained "minimum deposit always mints > 0 shares") has a counterexample only when `p > 100×`. **D4′**, the same claim under `p ≤ 100×`, is proved. At the fork, `p` was about 1.0218, and I8 caps each successful update at 7 bps, so the D4 region is not reachable on this deployment.

Two further exploratory checks from the working spec are not part of this release; no statement in this note depends on them.

Fork tests: **180 runs, 1,126 random steps, 0 invariant violations**. Accepted operations included 157 deposits, 103 redeem requests, 71 fund-claims, 28 redeems, 107 `redeem-many` calls, 42 logs, and 11 settles.

Supporting fork checks, all held:

- I9: a log one window early was rejected (`err u102011`); `max-reward + 1` was rejected in all 35 attempts (`err u102009`); no in-window log was accepted.
- I10: five back-to-back maximum logs each moved the price by +4.75 bps (5 bps gross less the 5% reserve-rate cut).
- I7: the largest negative log exercised (2,196,231 sats) was fully absorbed by the reserve fund (13.48M sats at the fork); `p` was unchanged.
- I12: `redeem-many` on `[id1, id1, id2, id2, id1]` paid two claims and returned `u103003` on the three duplicates. `redeem-peg-out-many` with a duplicate reverted atomically and left balances unchanged. I-V held at the fork (vault sBTC 208,197,594 sats equalled funded claims) and after every fuzz step.
- I15: after the owner raised the exit fee from 0 to 50 bps and the cooldown to 30 days (1-day timelock, then a permissionless confirm), an already-requested claim kept fee-bps 0 and its original timestamp, and redeemed 9,999,999 / 9,999,999.

No property in the table above was violated. This is not a statement about code outside the scope, and it is not a statement that every possible economic interaction is safe.

## What was not covered

- `trading-hbtc-v2` and `zest-interface-hbtc-v2` (trader-gated strategy execution).
- Third-party systems: sBTC, Zest markets, Pyth, USDh, and any live oracle feed. Program rules forbid testing against live third-party contracts or oracles; the fork only consumed already-deployed state.
- Admin and role changes except as used to check I15 and I16. Privileged actions were not treated as an attack surface in this pass.
- Long-horizon economic behaviour around the predictable reward-log window (a matured claim is priced at fund time). That is a design choice, bounded by the per-window cap, and was not modelled as a bug.
- Any later deploy or commit after `4e473be` / any state change after fork height 9,566,000.

## Reproduce

Requires Python 3 with a virtualenv, Node.js, and network access only to the Hiro API (read-only fork data) plus package registries. Do not point this at a live trading setup.

```bash
# Z3 lemmas, about 1 second
cd hermetica/z3
python3 -m venv /tmp/hbtc-fv && /tmp/hbtc-fv/bin/pip install z3-solver
/tmp/hbtc-fv/bin/python proofs.py

# Fork property tests, about 5 minutes per seed, three seeds
cd ../poc
npm ci --ignore-scripts
FV_RUNS=60 FV_SEED=1 npx vitest run --silent=true tests/fv-shareprice.test.ts
FV_RUNS=60 FV_SEED=2 npx vitest run --silent=true tests/fv-shareprice.test.ts
FV_RUNS=60 FV_SEED=3 npx vitest run --silent=true tests/fv-shareprice.test.ts
npx vitest run --silent=true tests/fv-boundaries.test.ts
```

The Z3 script prints `PROVED` or `COUNTEREXAMPLE` for each lemma. The fork tests write `hermetica/poc/logs/fv-fuzz-seed{1,2,3}.json` and `hermetica/poc/logs/fv-boundaries.json`. A clean reproduction should match 17 proved lemmas, the D4 counterexample, and zero fuzz violations.
