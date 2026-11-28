"""P-SEIZE = P-CORE (pre-sweep seizure) + P-SWEEP (dust sweep), composed linearly.
cf = cfr when no sweep (L1446), cf = B = cfr + crem when the sweep fires. Products are opaque atoms."""
from z3 import Ints, Solver, And, Or, Not, Implies, unsat
Vcf, Vcfr, Vcrem, paid, tolCore, tolSweep, tolSeize = Ints("Vcf Vcfr Vcrem paid tolCore tolSweep tolSeize")
s = Solver()
facts = And(Vcfr >= 0, Vcrem >= 0, tolCore >= 0, tolSweep >= 0,
            Vcfr <= paid + tolCore,                       # P-CORE
            Or(Vcf == Vcfr, And(Vcf == Vcfr + Vcrem, Vcrem <= tolSweep)),   # L1446 + P-SWEEP
            tolSeize == tolCore + tolSweep)                # (IP+I)+(IP+I) = 2IP+2I debt units; 2+2 = 4 x (1+pmax) 1e-8 USD
s.add(Not(Implies(facts, Vcf <= paid + tolSeize)))
print("P-SEIZE composition:", "PROVED" if s.check() == unsat else s.check())
