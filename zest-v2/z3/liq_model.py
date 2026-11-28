"""Z3 model of v0-8-market `liquidate-internal` arithmetic.
Code: deployed SP1A27KFY4XERQCCRCARCYD1CC5N7M6688BSYADJ7.v0-8-market (sha256 0cbcded15244d35b...,
= Zest-Protocol/zest-v2-contracts@f2fce52 mainnet/contracts/market/v0-8-market.clar). Line refs = on-chain source.
Clarity uint semantics: [0, 2^128), `/` = floor; overflow / underflow / div-by-0 abort the tx, so they are
assumptions (that tx never commits), not cases. MUT=<name> reproduces a scratch change in the real code."""
import os, sys, json, time
from z3 import Int, IntVal, Real, Solver, And, Not, If, Implies, sat, unsat, unknown

MUT = os.environ.get("MUT", "")
# REAL=1: every variable (including each floor/ceil quotient) is a Real constrained only by q*b <= a < (q+1)*b.
# Any integer execution of the code is also a solution of this relaxation, so UNSAT (PROVED) is sound for the code;
# a SAT result may be a spurious non-integer model and must be re-checked with REAL=0 or on the fork.
REAL = os.environ.get("REAL") == "1"
def Int(n):  # noqa: shadow on purpose
    from z3 import Int as _I, Real as _R
    return _R(n) if REAL else _I(n)
U128, BPS, IP = 2**128, 10000, 10**12

def fdiv(s, a, b, n):  # q = floor(a/b)
    q = Int(n); s.add(q >= 0, q * b <= a, a < (q + 1) * b); return q
def cdiv(s, a, b, n):  # q = (a + b - 1) / b = ceil(a/b)
    q = Int(n); s.add(q >= 0, q * b >= a, a > (q - 1) * b); return q

def build(cd, dd, live):
    s = Solver(); s.set("timeout", int(os.environ.get("Z3_TIMEOUT_MS", "120000")))
    C10, D10 = 10**cd, 10**dd
    B, cp, dp, S, I, A, Oc, Od = (Int(n) for n in "B cp dp S I A Oc Od".split())
    lp, lf, pmin, pmax = Int("lp"), Int("lf"), Int("pmin"), Int("pmax")
    for x in (B, cp, dp, S, I, A, Oc, Od): s.add(x >= 0, x < U128)
    s.add(cp >= 1, cp <= 10**16, dp >= 1, dp <= 10**16)   # 8-dec USD price per whole token, <= $1e8
    s.add(I >= IP, I <= 10 * IP)                            # vault borrow index in [1.0, 10.0]
    s.add(B >= 1, S >= 1, A >= 1)                            # L1450 debt-amount > 0
    if live: s.add(lp == live[0], lf == live[1], pmin == live[2], pmax == live[3])
    else:    s.add(0 <= lp, lp < lf, lf <= BPS, 0 <= pmin, pmin <= pmax, pmax <= BPS)
    # L600-609 get-notional-evaluation: collateral floor; debt actual = ceil(S*I/1e12), usd ceil
    Bu = fdiv(s, B * cp, C10, "Bu"); Dt = cdiv(s, S * I, IP, "Dt"); Du = cdiv(s, Dt * dp, D10, "Du")
    C, D = Bu + Oc, Du + Od                                  # Oc/Od = other enabled collateral / other debts (usd)
    s.add(C >= 1)
    ltv = fdiv(s, D * BPS, C, "ltv")                        # L1393-1395
    s.add(ltv >= lp)                                        # L1400 ERR-HEALTHY
    f0 = fdiv(s, (ltv - lp) * BPS, lf - lp, "f0"); f = If(f0 < BPS, f0, BPS)   # L732 (L735: LIQ-CURVE-EXP = 1e4 live)
    pr = fdiv(s, f * (pmax - pmin), BPS, "pr"); p = If(pmin + pr < pmax, pmin + pr, pmax)  # L742
    maxd = fdiv(s, f * D, BPS, "maxd")                      # L745/L766
    du = fdiv(s, A * dp, D10, "du"); dau = If(du > maxd, maxd, du)           # L785-787
    pc = p * 10 if MUT == "pen10x" else p                   # scratch change S-1: L817 passes (* u10 liq-penalty)
    cue = fdiv(s, dau * (BPS + pc), BPS, "cue")             # L817 / L748
    ce = fdiv(s, cue * C10, cp, "ce"); ca = If(ce > B, B, ce)                # L828-832
    cau = fdiv(s, ca * cp, C10, "cau")                      # L850
    dfr = fdiv(s, cau * BPS, BPS + p, "dfr")                # L853 / L751
    dfu = If(ca < ce, dfr, dau); df = fdiv(s, dfu * D10, dp, "df")           # L852-855
    sd = fdiv(s, df * IP, I, "sd"); st = If(sd > S, S, sd)                   # L868-870 (curr-scaled = S)
    dtr = cdiv(s, st * I, IP, "dtr")                        # L871
    cfr = If(st < sd, fdiv(s, ca * st, If(sd == 0, 1, sd), "cfr0"), ca)      # L873-875
    crem = B - cfr                                          # L1436
    rcu = fdiv(s, crem * cp, C10, "rcu"); rdu = fdiv(s, rcu * BPS, BPS + pmax, "rdu")
    rdt = fdiv(s, rdu * D10, dp, "rdt"); rs = fdiv(s, rdt * IP, I, "rs"); rr = cdiv(s, rs * I, IP, "rr")
    rem = If(crem > 0, rr, 1)                               # L1437-1445
    if MUT == "sweep-always": rem = IntVal(0)                       # scratch change S-2
    cf = If(rem == 0, B, cfr)                               # L1446
    s.add(dtr > 0, cf > 0)                                  # L1452-1453
    for x in (B * cp, S * I, Dt * dp, D * BPS, A * dp, dau * (BPS + pc), cue * C10, ca * cp, cau * BPS,
              dfu * D10, df * IP, st * I, ca * st, crem * cp, rcu * BPS, rdu * D10, rdt * IP, rs * I):
        s.add(x < U128)                                     # any overflow aborts the tx
    return s, dict(B=B, cp=cp, dp=dp, S=S, I=I, A=A, Oc=Oc, Od=Od, C=C, D=D, Dt=Dt, ltv=ltv, f=f, p=p, pmin=pmin,
                   pmax=pmax, lp=lp, lf=lf, dau=dau, ca=ca, ce=ce, cf=cf, cfr=cfr, dtr=dtr, st=st, sd=sd, crem=crem, rem=rem,
                   C10=C10, D10=D10)

def props(v):
    C10, D10 = v["C10"], v["D10"]
    # Common unit: value x C10 x D10 x BPS (integral). 1 debt unit x (1+pmax), 1 coll unit, 1e-8 USD:
    one_debt = v["dp"] * C10 * (BPS + v["pmax"]); one_coll = v["cp"] * D10 * BPS; one_cent8 = C10 * D10 * BPS
    seized = v["cf"] * v["cp"] * D10 * BPS
    paid = v["dtr"] * v["dp"] * C10 * (BPS + v["p"])
    return {
      # Tolerances are derived from the code's rounding steps: each floor/ceil can move
      # value by one unit of the asset or 1e-8 USD, the index round trip by ceil(I/1e12) debt units.
      # P-SEIZE: value seized <= value repaid x (1+p) + (2 + 2*I/1e12) debt units x (1+pmax) + 4 x (1+pmax) x 1e-8 USD
      "P-SEIZE": seized * IP <= paid * IP + (2 * IP + 2 * v["I"]) * one_debt + IP * 4 * (BPS + v["pmax"]) * C10 * D10,
      # P-SWEEP: the dust sweep only takes leftovers worth < (1 + I/1e12) debt units x (1+pmax) + 2 x (1+pmax) x 1e-8 USD
      "P-SWEEP": Implies(And(v["rem"] == 0, v["crem"] > 0),
                         v["crem"] * v["cp"] * D10 * BPS * IP <= (IP + v["I"]) * one_debt + IP * 2 * (BPS + v["pmax"]) * C10 * D10),
      # P-CORE: the pre-sweep seizure (coll-final-raw, L873-875) <= repaid x (1+p) + (1 + I/1e12) debt units x (1+pmax) + 2 x (1+pmax) x 1e-8 USD
      "P-CORE": v["cfr"] * v["cp"] * D10 * BPS * IP <= paid * IP + (IP + v["I"]) * one_debt + IP * 2 * (BPS + v["pmax"]) * C10 * D10,
      "P-DEBT": And(v["st"] <= v["S"], v["dtr"] <= v["Dt"]),
      "P-PEN": And(v["p"] >= v["pmin"], v["p"] <= v["pmax"]),
    }

LIVE = {  # (LTV-LIQ-PARTIAL, LTV-LIQ-FULL, LIQ-PENALTY-MIN, LIQ-PENALTY-MAX), raw/config-snapshot-2026-11-27.txt
  "eg0,3,18": (7000, 7500, 750, 1000), "eg1,6,7,19": (4500, 5000, 750, 1000),
  "eg2,10,11,12,16,17": (8500, 9000, 750, 1000), "eg4,5,13,14": (6000, 6500, 750, 1000), "eg8,9,15": (5500, 6000, 750, 1000)}

if __name__ == "__main__":
    only = set(sys.argv[1:]); out = []
    sets = [("generic", None)] + ([] if os.environ.get("GENERIC_ONLY") else list(LIVE.items()))
    for pname, live in sets:
        combos = [(c, d) for c in (6, 8) for d in (6, 8)]
        if os.environ.get("DECIMALS"):   # e.g. DECIMALS="8,6;6,6"
            combos = [tuple(int(x) for x in c.split(",")) for c in os.environ["DECIMALS"].split(";")]
        for cd, dd in combos:
                s, v = build(cd, dd, live)
                vac = s.check()                       # non-vacuity: the liquidation model itself must be satisfiable
                rec0 = {"mut": MUT or "baseline", "params": pname, "cd": cd, "dd": dd, "prop": "NON-VACUOUS",
                        "result": "OK" if vac == sat else str(vac)}
                if vac == sat:
                    m = s.model(); rec0["witness"] = {k: str(m.eval(x, model_completion=True)) for k, x in v.items() if k in ("B","cp","dp","S","A","ltv","p","cf","dtr")}
                out.append(rec0); print(json.dumps(rec0), flush=True)
                for name, prop in props(v).items():
                  if only and name not in only: continue
                  # BRANCHES=1: split on the code's three branch points (collateral cap L830, scaled-debt cap L870,
                  # dust sweep L1446); the property holds iff it holds in every branch.
                  branches = [None]
                  if os.environ.get("BRANCHES") == "1":
                      branches = [(c1, c2, c3) for c1 in (0, 1) for c2 in (0, 1) for c3 in ((None,) if name in ("P-CORE", "P-SWEEP") else (0, 1))]
                  for br in branches:
                    s.push()
                    if br is not None:
                        s.add(v["ce"] > v["B"] if br[0] else v["ce"] <= v["B"])
                        s.add(v["sd"] > v["S"] if br[1] else v["sd"] <= v["S"])
                        if br[2] is not None: s.add(v["rem"] == 0 if br[2] else v["rem"] != 0)
                    s.add(Not(prop)); t = time.time(); r = s.check(); dt = round(time.time() - t, 1)
                    rec = {"mut": MUT or "baseline", "params": pname, "cd": cd, "dd": dd, "prop": name, "branch": br,
                           "real": REAL, "result": ("VIOLATED" if r == sat else "PROVED" if r == unsat else "UNKNOWN"), "sec": dt}
                    if r == sat:
                        m = s.model(); rec["cex"] = {k: str(m.eval(x, model_completion=True)) for k, x in v.items() if k not in ("C10", "D10")}
                    s.pop(); out.append(rec); print(json.dumps(rec), flush=True)
    tag = (("-" + MUT) if MUT else "") + ("-real" if REAL else "")
    json.dump(out, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), f"results{tag}.json"), "w"), indent=1)
