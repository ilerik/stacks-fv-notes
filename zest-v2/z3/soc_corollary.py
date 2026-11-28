"""P-SOC as a corollary: (single collateral) cf == B  /\\  P-SEIZE  /\\  P-DEBT  /\\  notional rounding facts (L600-609)
=> C*1e4 <= D*(1e4+pmax) + tolerance.  Products are treated as opaque non-negative atoms, so this is linear."""
from z3 import Ints, Solver, And, Not, Implies, unsat
seized, paid, tol, C, D, BPS, pmax, p, CD = Ints("seized paid tol C D BPS pmax p CD")
s = Solver()
facts = And(BPS == 10000, p >= 0, p <= pmax, CD >= 1, tol >= 0, C >= 0, D >= 0,
            C * BPS * CD <= seized,                 # Bu = floor(B*cp/C10) and cf = B, Oc = 0
            seized <= paid + tol,                   # P-SEIZE (proved in liq_model.py)
            paid <= D * (BPS + p) * CD)              # P-DEBT dtr <= Dt, Dt*dp/D10 <= Du <= D (ceil)
s.add(Not(Implies(facts, C * BPS * CD <= D * (BPS + pmax) * CD + tol)))
r = s.check(); print("P-SOC corollary:", "PROVED" if r == unsat else r)
