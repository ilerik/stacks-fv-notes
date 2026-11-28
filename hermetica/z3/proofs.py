"""
Z3 proofs of the arithmetic lemmas behind the hBTC share-price invariants.
Model: Clarity uint = unbounded Int constrained to [0, 2^128); any overflow/underflow/div-by-zero
aborts the tx (runtime error => full rollback), so we may assume intermediates stay in range.
Clarity `/` on uints = floor division = Z3 Int `/` for non-negative operands.
Each lemma is checked by asking Z3 for a counterexample to (pre => post). `unsat` = PROVED.
Source refs are to the deployed contracts (= hermetica-contracts@4e473be mainnet/).
"""
from z3 import Ints, Solver, And, Or, Not, Implies, If, unsat, sat
import sys, json

U = 2**128
B = 10**8        # share-base
BPS = 10**4
results = {}

def rng(*xs):
    return And(*[And(x >= 0, x < U) for x in xs])

def price(N, S):          # state.get-share-price
    return If(S > 0, (N * B) / S, B)

def check(name, pre, post, extra=None):
    s = Solver()
    s.set("timeout", 120000)
    s.add(pre, Not(post))
    r = s.check()
    if r == unsat:
        status, cex = "PROVED", None
    elif r == sat:
        status = "COUNTEREXAMPLE"
        m = s.model()
        cex = {str(d): m[d].as_long() for d in m.decls() if d.arity() == 0}
    else:
        status, cex = "UNKNOWN(" + str(r) + ")", None
    results[name] = {"status": status, "cex": cex, "note": extra}
    print(f"[{status:14}] {name}" + (f"  cex={cex}" if cex else ""), flush=True)
    return r

# ---------- Deposit (vault.deposit -> state.update-state, total-assets += a, mint s) ----------
N, S, a = Ints("N S a")
s_ = (a * S) / N                     # convert-to-shares, S>0 branch (N=0 => div-by-zero abort)
pre_dep = And(rng(N, S, a), S > 0, N > 0, a >= 100)
p0 = price(N, S); p1 = price(N + a, S + s_)
check("D1 deposit never lowers share price", pre_dep, p1 >= p0,
      "vault.deposit L73-91; convert-to-shares state L201-211")
check("D2 deposit never favours depositor: value(minted shares at post-price) <= assets paid",
      pre_dep, (s_ * p1) / B <= a)
check("D2b deposit never favours depositor: value(minted shares at pre-price) <= assets paid",
      pre_dep, (s_ * p0) / B <= a)
check("D4 min-deposit (100 sats) always mints >0 shares (unconstrained price)", pre_dep, s_ > 0,
      "expected counterexample only when N/S > 100, i.e. share price > 100x")
check("D4' min-deposit always mints >0 shares when price <= 100x",
      And(pre_dep, N <= 100 * S), s_ > 0)
R = Ints("R")[0]
check("D5 zero-supply re-entry: first depositor's price >= 1.0 (captures residual)",
      And(rng(R, a), a >= 100), price(R + a, a) >= B)

# ---------- Fund-claim (vault.fund-claim / fund-claim-many; process-claim) ----------
sh = Ints("sh")[0]                   # claim shares (escrowed => counted in S, so sh <= S)
p = price(N, S)
A = (sh * p) / B
pre_f = And(rng(N, S, sh), S > 0, N > 0, sh > 0, sh <= S, A > 0)
check("F1 fund-claim assets never exceed net assets (no underflow, solvency)", pre_f, A <= N)
check("F2 fund-claim never lowers share price for remaining holders",
      And(pre_f, S - sh > 0), price(N - A, S - sh) >= p)
check("F2b fund-claim payout <= pro-rata share (rounding favours vault)", pre_f, A * S <= sh * N)

# ---------- settle-pending ----------
TA, PF, PR, f, r = Ints("TA PF PR f r")
pre_s = And(rng(TA, PF, PR, S), TA >= PF + PR, S > 0, f == PF, r == PR)
check("S1 settle-pending leaves net assets and share price unchanged",
      pre_s, price((TA - f - r) - (PF - f) - (PR - r), S) == price(TA - PF - PR, S))

# ---------- log-reward (controller) ----------
rw, mg, pf, rr = Ints("rw mg pf rr")
rf_part = ((rw - mg - pf) * rr) / BPS
pre_p = And(rng(rw, mg, pf, rr, TA, PF, PR, S), S > 0, rw >= mg + pf, rr <= 5000, TA >= PF + PR)
Nn = TA - PF - PR
check("R1 profit log never lowers share price", pre_p,
      price(TA + rw - PF - mg - pf - PR - rf_part, S) >= price(Nn, S))
prd = Ints("prd")[0]
pre_lc = And(rng(mg, prd, TA, PF, PR, S), S > 0, prd <= PR, TA >= PF + PR, TA + mg >= prd)
check("R2 covered loss: net assets (hence price) unchanged", pre_lc,
      (TA + mg - prd) - (PF + mg) - (PR - prd) == Nn)
pa, pb = Ints("pa pb")
check("R3 passing check-max-deviation(7) => |p'-p|*1e4 < 8*p",
      And(rng(pa, pb), pa > 0, (If(pb > pa, pb - pa, pa - pb) * BPS) / pa <= 7),
      If(pb > pa, pb - pa, pa - pb) * BPS < 8 * pa)
t0, t1, t2, t3, W = Ints("t0 t1 t2 t3 W")
check("R4 three accepted logs after t0 are spaced >= W each (no same-window compounding)",
      And(W >= 1, t1 >= t0 + W, t2 >= t1 + W, t3 >= t2 + W), t3 - t0 >= 3 * W)

# ---------- redeem-internal partial-commit ----------
V, Afd, fee, OTH = Ints("V Afd fee OTH")
pre_r = And(rng(V, Afd, fee, OTH), fee <= Afd, Afd > 0, V >= Afd + OTH)
net = Afd - fee
check("RM1 if net transfer succeeds, fee transfer cannot fail on balance (no half-redeem)",
      And(pre_r, net > 0, V >= net, fee > 0), V - net >= fee)
check("RM2 invariant I-V preserved by a full redeem", pre_r, V - Afd >= OTH)
check("RM3 invariant I-V preserved by fund (V += A, funded += A)", pre_r, V + Afd >= Afd + OTH + Afd)
bps_ = Ints("bps_")[0]
check("RM4 fee = assets*fee_bps/1e4 <= assets for fee_bps <= 200",
      And(rng(Afd, bps_), bps_ <= 200), (Afd * bps_) / BPS <= Afd)

json.dump(results, open(__file__.replace("proofs.py", "results.json"), "w"), indent=1)
print("\nnon-proved:", [k for k, v in results.items() if v["status"] != "PROVED"])
