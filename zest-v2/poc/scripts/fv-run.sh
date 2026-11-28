#!/usr/bin/env bash
# One-command rerun of the Zest v2 FV suite (LOCAL only). Usage:
#   scripts/fv-run.sh                 # baseline: Z3 lemmas + fork fuzz on the deployed market
#   FV_MARKET=copy FV_MUT=pen10x scripts/fv-run.sh fork   # a scratch mutation (must FAIL)
set -uo pipefail
cd "$(dirname "$0")/.."
WHAT=${1:-all}
RUNS=${FV_RUNS:-60}; SEEDS=${FV_SEEDS:-"1 2"}
PY=${FV_PY:-python3}   # python with z3-solver installed (see README)
rc=0
if [[ "$WHAT" == all || "$WHAT" == z3 ]]; then
  ( cd ../z3 && $PY soc_corollary.py && $PY seize_compose.py && \
    REAL=1 Z3_TIMEOUT_MS=${Z3_TIMEOUT_MS:-240000} GENERIC_ONLY=1 BRANCHES=1 $PY liq_model.py P-CORE P-SWEEP && \
    REAL=0 Z3_TIMEOUT_MS=${Z3_TIMEOUT_MS:-240000} GENERIC_ONLY=1 $PY liq_model.py P-DEBT P-PEN ) \
    | tee logs/fv-z3-$(date +%Y%m%d-%H%M).log | grep -E 'VIOLATED|UNKNOWN|corollary|composition' ; true
fi
if [[ "$WHAT" == all || "$WHAT" == fork ]]; then
  for seed in $SEEDS; do
    for t in fv-liq fv-oracle fv-combo; do
      FV_RUNS=$RUNS FV_SEED=$seed npx vitest run tests/$t.test.ts > logs/run-$t-${FV_MARKET:-deployed}-${FV_MUT:-base}-s$seed.txt 2>&1 || rc=1
      grep -h 'FV-SUMMARY' logs/run-$t-${FV_MARKET:-deployed}-${FV_MUT:-base}-s$seed.txt || echo "$t seed $seed: no summary (see log)"
    done
  done
fi
exit $rc
