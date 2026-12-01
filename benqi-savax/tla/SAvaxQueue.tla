---------------------------- MODULE SAvaxQueue ----------------------------
\* Abstract model of the sAVAX (Benqi StakedAvax, impl 0x97f8…6c82) post-migration withdrawal queue.
\* Source refs: src/StakedAvax/StakedAvax.sol L283-306 (outstanding/funded/withdrawable),
\* L374-405 (initializeMigration), L568-583 (_createWithdrawal), L586-597 (_withdrawalData),
\* L626-666 (_isRedeemable/_redeem), L708-716 (withdraw).
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS LegacyAmts,  \* sequence of fixed legacy payouts (cumulativeEnd = 0, no FIFO position)
          MaxReq,      \* max number of post-migration requests
          ReqAmts,     \* possible request amounts
          MaxInj,      \* bound on total AVAX injected (submit/deposit/accrue/donation)
          InitBal,     \* possible balances at migration
          Mutant       \* "none" | "fundedNoMin" | "noReserve" | "legacyAsFifo0" | "noFifo"

VARIABLES lclaimed, reqs, R, C, B, inj, mat

vars == <<lclaimed, reqs, R, C, B, inj, mat>>
NL == Len(LegacyAmts)
Min(a, b) == IF a < b THEN a ELSE b
SumSeq(s) == LET F[i \in 0..Len(s)] == IF i = 0 THEN 0 ELSE F[i-1] + s[i] IN F[Len(s)]
SumL(S) == LET F[T \in SUBSET (1..NL)] == IF T = {} THEN 0
                                           ELSE LET x == CHOOSE y \in T : TRUE IN LegacyAmts[x] + F[T \ {x}]
           IN F[S]
O == R - C
Funded == IF Mutant = "fundedNoMin" THEN C + B ELSE C + Min(B, O)
Withdrawable == IF Mutant = "noReserve" THEN B ELSE IF B > O THEN B - O ELSE 0

Init ==
    /\ lclaimed = [i \in 1..NL |-> FALSE]
    /\ reqs = << >>
    /\ R = SumSeq(LegacyAmts)
    /\ C = 0
    /\ B \in InitBal
    /\ inj = 0
    /\ mat = 0

Inject ==
    \E x \in 1..2 :
        /\ inj + x <= MaxInj
        /\ B' = B + x
        /\ inj' = inj + x
        /\ UNCHANGED <<lclaimed, reqs, R, C, mat>>

Withdraw ==
    \E x \in 1..B :
        /\ x <= Withdrawable
        /\ B' = B - x
        /\ UNCHANGED <<lclaimed, reqs, R, C, inj, mat>>

Request ==
    \E a \in ReqAmts :
        /\ Len(reqs) < MaxReq
        /\ R' = R + a
        /\ reqs' = Append(reqs, [amt |-> a, cum |-> R + a, done |-> FALSE])
        /\ UNCHANGED <<lclaimed, C, B, inj, mat>>

\* uniform cooldown => requests mature in creation order
Mature ==
    /\ mat < Len(reqs)
    /\ mat' = mat + 1
    /\ UNCHANGED <<lclaimed, reqs, R, C, B, inj>>

LegacyGuard(i) ==
    /\ ~lclaimed[i]
    /\ LegacyAmts[i] <= O
    /\ IF Mutant = "legacyAsFifo0" THEN 0 <= Funded ELSE LegacyAmts[i] <= B

RedeemLegacy ==
    \E i \in 1..NL :
        /\ LegacyGuard(i)
        /\ B >= LegacyAmts[i]           \* the AVAX call itself
        /\ lclaimed' = [lclaimed EXCEPT ![i] = TRUE]
        /\ C' = C + LegacyAmts[i]
        /\ B' = B - LegacyAmts[i]
        /\ UNCHANGED <<reqs, R, inj, mat>>

NewGuard(k) ==
    /\ ~reqs[k].done
    /\ k <= mat
    /\ reqs[k].amt <= O
    /\ IF Mutant = "noFifo" THEN reqs[k].amt <= B ELSE reqs[k].cum <= Funded

RedeemNew ==
    \E k \in 1..Len(reqs) :
        /\ NewGuard(k)
        /\ B >= reqs[k].amt
        /\ reqs' = [reqs EXCEPT ![k].done = TRUE]
        /\ C' = C + reqs[k].amt
        /\ B' = B - reqs[k].amt
        /\ UNCHANGED <<lclaimed, R, inj, mat>>

Next == Inject \/ Withdraw \/ Request \/ Mature \/ RedeemLegacy \/ RedeemNew

Spec == Init /\ [][Next]_vars

\* ---------------- properties ----------------
UnclaimedLegacy == SumL({i \in 1..NL : ~lclaimed[i]})
AheadOf(k) == UnclaimedLegacy + SumSeq([j \in 1..k |-> IF reqs[j].done THEN 0 ELSE reqs[j].amt])

TypeOK == C <= R /\ B \in Nat

\* S1 (FIFO guarantee): once request k passes its funding guard, the balance covers it and every
\* unpaid liability ahead of it, so no ordering of other claims or warden withdrawals can strand it.
FifoCovered == \A k \in 1..Len(reqs) : (~reqs[k].done /\ reqs[k].cum <= Funded) => B >= AheadOf(k)

\* S2: a guard that passes never meets an insufficient balance (no "funded but reverts").
GuardImpliesPayable ==
    /\ \A k \in 1..Len(reqs) : NewGuard(k) => B >= reqs[k].amt
    /\ \A i \in 1..NL : LegacyGuard(i) => B >= LegacyAmts[i]

\* S3: conservation - claimed never exceeds requested; outstanding equals unpaid fixed amounts.
Conservation == O = UnclaimedLegacy + SumSeq([j \in 1..Len(reqs) |-> IF reqs[j].done THEN 0 ELSE reqs[j].amt])

\* S4: full funding unlocks everything matured.
FullFundingUnlocks == (B >= O) => \A k \in 1..mat : ~reqs[k].done => NewGuard(k)

\* S5: Funded boundary never decreases is checked as an action property.
FundedMonotone == [][Funded' >= Funded]_vars
=============================================================================
