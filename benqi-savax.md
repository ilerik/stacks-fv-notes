# BENQI sAVAX FIFO withdrawals: a TLA+ model of the funding queue, checked against the live upgrade

Independent research note. Not an audit, not a bounty report, and not a guarantee that the contract is free of bugs.
It complements the two published audits of this upgrade (Cyfrin, "FIFO Withdrawals", 2026-11-23: 0 C/H/M, 2 Low;
BailSec, "Staking / Migration", Nov 2026). It does not repeat them; it checks one property they describe in prose,
"redeemable once contract liquidity covers its place in a first-in, first-out funding order", mechanically.

Work dates: model and fork tests 2026-11-30; re-run 2026-12-01 (MSK, UTC+3). Everything ran on a local machine:
TLC, and Foundry on a read-only fork of Avalanche C-Chain. Nothing was signed or broadcast.

## Scope and pin

- Proxy: sAVAX `StakedAvax` `0x2b2C81e08f1Af8835a78Bb2A90AE924ACE0eA4bE` (Avalanche C-Chain).
- Implementation: `0x97F85201c422FB5a4F229279b95Feb5057666c82`, set by `upgradeAndCall` from the timelock on
  2026-11-24 12:59 MSK (block 101,247,075). Still the live implementation at block 101,877,147 (2026-12-01 ~10:07 MSK).
- Source: the verified source of that implementation (`src/StakedAvax/StakedAvax.sol`,
  sha256 `64c645e3…a8a51`). Line numbers below refer to that file.
- Code in scope of the model: `outstandingWithdrawalAvax` / `fundedWithdrawalAvax` / `withdrawableAvax` (L283–306),
  `initializeMigration` (L374–405), `_createWithdrawal` / `_withdrawalData` (L568–597), `_isRedeemable` / `_redeem`
  (L626–666), warden `withdraw` (L708–716).

The mechanism in one paragraph: a request burns shares and records a fixed `avaxAmount` and a cumulative position
`cumulativeEnd = totalWithdrawalAvaxRequested` after adding it. The contract treats
`funded = claimed + min(balance, outstanding)` as the funding boundary. A post-migration request is payable once its
cooldown has passed and `cumulativeEnd ≤ funded`. Legacy requests migrated in the upgrade have `cumulativeEnd = 0`
and are paid from balance directly; their total was added to `totalWithdrawalAvaxRequested` at migration, so they sit
"in front of" every new request. The warden can only take `balance − outstanding`.

## Properties

| ID | Property |
|---|---|
| FifoCovered | If an unpaid post-migration request passes its funding check, the balance covers it **and every unpaid liability ahead of it** (all unpaid legacy claims plus earlier unpaid requests). No later claim order or warden withdrawal can strand it. |
| GuardImpliesPayable | Whenever a redeem check passes (legacy or new), the balance is at least the payout, so "funded but the transfer reverts" cannot happen. |
| Conservation | `requested − claimed` always equals the sum of unpaid fixed amounts. |
| FullFundingUnlocks | If `balance ≥ outstanding`, every matured unpaid request is redeemable. |
| FundedMonotone (action) | The funding boundary `claimed + min(balance, outstanding)` never decreases under any allowed step. |

## Method

1. **TLA+** (`SAvaxQueue.tla`, TLC 2026.11.28). State: legacy claims, post-migration requests (amount, cumulative end,
   paid), requested `R`, claimed `C`, balance `B`, matured prefix. Actions: inject AVAX (submit / deposit / accrual /
   donation, bounded), warden withdraw of any amount up to `withdrawableAvax`, new request, maturity (uniform
   cooldown, so requests mature in creation order), redeem legacy, redeem new, in any interleaving.
2. **Mutants**, to show the model can fail. Each is a one-line change to the modelled contract logic.
3. **Foundry fork tests** on the live implementation (`Queue.t.sol`, fork of Avalanche C-Chain at head), to check that
   the deployed code behaves like the model on the cases that matter.
4. **Migration input check**: the 395 live legacy requests at the upgrade block were re-enumerated from events and
   historical `eth_call`, and their Σ shares and Σ `floor(shares · rate / 1e18)` compared to the `initializeMigration`
   arguments.

## Results

**TLC, unmutated.** No invariant or property violated.

| Config | Bounds | Distinct states |
|---|---|---|
| `none.cfg` | 3 legacy claims (2,1,1), ≤3 requests of {1,2}, ≤6 injected, initial balance 0..5 | 29,826 |
| `big.cfg` | 3 legacy claims, ≤4 requests of {1,2,3}, ≤9 injected, initial balance 0..6 | 914,318 |

**Mutants.** Three of four are killed; the fourth is provably equivalent.

| Mutant | Change | Result |
|---|---|---|
| `noReserve` | warden may withdraw the whole balance | FifoCovered violated (and FundedMonotone) |
| `noFifo` | new request checked against balance only, not its FIFO position | FifoCovered violated |
| `legacyAsFifo0` | legacy claims use the FIFO check with `cumulativeEnd = 0` | GuardImpliesPayable violated in the initial state, which is why the code has a separate balance branch for legacy claims |
| `fundedNoMin` | `funded = claimed + balance` (drop the `min`) | all state invariants still hold (FundedMonotone, a property of the boundary itself, fails). Equivalent for the redeem check because `cumulativeEnd ≤ requested` always holds, so the `min` is cosmetic there. |

**Fork.** 4/4 pass on the live implementation: exact fixed payout after the 2-day cooldown; early redeem reverts; warden
`withdraw(withdrawable + 1)` reverts with `AVAX_RESERVED_FOR_WITHDRAWALS`; a later small request cannot be paid ahead of an
earlier underfunded one, and both are paid exactly once the balance covers them.

**Migration.** The 395 live legacy requests match `sharesToBurn` and `avaxToReserve` exactly, to the wei, and each
request is floor-consistent with the frozen rate. Separately, the sAVAX that the contract still holds for *expired*
legacy requests (reclaimable through `redeemOverdueShares`) covers the enumerated expired entries with a 3.099 sAVAX
surplus. Caveat: that enumeration came from an indexer log crawl that drops and invents rows; a second source (all sAVAX
transfers into the contract) added only 4 addresses, all with no requests.

## What this does not cover

- Reward accrual and the share price (`accrueRewards`, `totalPooledAvax`), beyond the observation that donations do not move
  the rate. Off-chain delegation and the P-Chain side.
- Role and governance actions other than the warden's `withdraw`: cooldown changes, pause, upgrades. A non-uniform
  cooldown (a cooldown change between requests) breaks the model's "mature in creation order" assumption; the FIFO
  check still orders payment, but this was not model-checked.
- `redeemOverdueShares` and expired legacy custody, beyond the balance check above.
- The finite bounds above. TLC explores small amounts exhaustively; it is not a proof for all `uint256` values.
- The governance-sequencing and no-cancellation points that BailSec already reports.
- Any implementation after `0x97F8…6c82` or any state after block 101,877,147.

## Reproduce

Requires Java 17, Foundry, Python 3, and read-only access to a public Avalanche C-Chain RPC.
Download `tla2tools.jar` from the TLA+ v1.8.0 (Clarke) release — the build that prints
`TLC ... Version 2026.11.28.004411` — and place it in `benqi-savax/tla/` (do not vendor the jar):

https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar

```bash
cd benqi-savax/tla
curl -L -o tla2tools.jar https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar
java -cp tla2tools.jar tlc2.TLC -deadlock -config none.cfg MC.tla        # No error; 29,826 distinct
java -cp tla2tools.jar tlc2.TLC -deadlock -config big.cfg  MC.tla        # No error; 914,318 distinct
for m in noReserveInv noFifo legacyAsFifo0; do java -cp tla2tools.jar tlc2.TLC -deadlock -config $m.cfg MC.tla; done  # each violates
java -cp tla2tools.jar tlc2.TLC -deadlock -config fundedNoMinInv.cfg MC.tla   # No error (equivalent mutant)
cd ../poc
forge install foundry-rs/forge-std --no-git
forge test                                                   # 4 passed (forks Avalanche C-Chain head)
# migration input check (read-only). Override the RPC with --rpc or AVAX_RPC.
python3 ../scripts/check_migration.py --rpc "${AVAX_RPC:-https://api.avax.network/ext/bc/C/rpc}"
```

The harness is `benqi-savax/tla/` (the model and configs), `benqi-savax/poc/` (`Queue.t.sol` and
`foundry.toml`), and `benqi-savax/scripts/check_migration.py`.
