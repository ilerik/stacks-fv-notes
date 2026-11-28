# stacks-fv-notes

Independent formal-verification research notes for live Stacks DeFi protocols: Z3 proofs plus property and mutation tests on a local mainnet fork.

These are research notes, **not audits**, and not a guarantee that the contracts are free of bugs. Each note is pinned to a public source commit and a fork height. A later deploy needs a new run. Everything runs locally in a `clarinet-sdk` simnet; nothing is signed or broadcast, and no live third-party contract or oracle is exercised beyond reading already-deployed state.

## Notes

| Note | Protocol | Pin | Result |
|---|---|---|---|
| [hermetica-hbtc.md](hermetica-hbtc.md) | Hermetica hBTC vault (share price and claim accounting) | [`hermetica-fi/hermetica-contracts@4e473be`](https://github.com/hermetica-fi/hermetica-contracts/commit/4e473be781025ba43a13766fe8803a836a702713), fork height 9,566,000 | 17 of 18 Z3 lemmas proved (the 18th is a documented precondition counterexample); 180 fork fuzz runs, 1,126 steps, 0 violations |
| [zest-v2.md](zest-v2.md) | Zest Protocol v2 `v0-8-market` (liquidation and oracle binding) | [`Zest-Protocol/zest-v2-contracts@f2fce52`](https://github.com/Zest-Protocol/zest-v2-contracts/commit/f2fce52672bf5bca2c082a132b7ea6edd769b324), fork height 9,590,000 | Liquidation and oracle properties proved or held on the fork; 5 of 5 planted mutations caught |

## Layout

```
hermetica-hbtc.md   zest-v2.md      the notes
hermetica/z3/       Z3 models, results.json, proofs.log
hermetica/poc/      clarinet-sdk fork tests (fast-check), captured logs
zest-v2/z3/         Z3 models and results
zest-v2/poc/        clarinet-sdk fork tests, mutation harness, captured logs
```

## Reproduce

Needs Python 3, Node.js and network access to the public Hiro API (read-only mainnet state for the fork) and to the package registries. A free Hiro API key is optional; Hiro may rate-limit unauthenticated reads. Use a throwaway machine or container.

### Hermetica hBTC (`@stacks/clarinet-sdk` 3.20.0)

```bash
python3 -m venv /tmp/hbtc-fv && /tmp/hbtc-fv/bin/pip install z3-solver
(cd hermetica/z3 && /tmp/hbtc-fv/bin/python proofs.py)      # ~1 s

cd hermetica/poc && npm ci --ignore-scripts
FV_RUNS=60 FV_SEED=1 npx vitest run --silent=true tests/fv-shareprice.test.ts   # ~5 min per seed; also seeds 2, 3
npx vitest run --silent=true tests/fv-boundaries.test.ts
```

### Zest v2 (`@stacks/clarinet-sdk` 4.1.0)

```bash
python3 -m venv /tmp/zest-fv && /tmp/zest-fv/bin/pip install z3-solver==5.4.1
cd zest-v2/poc && npm ci --ignore-scripts
FV_PY=/tmp/zest-fv/bin/python scripts/fv-run.sh z3         # ~3 s
FV_PY=/tmp/zest-fv/bin/python scripts/fv-run.sh            # Z3, then fork fuzz, ~25 min

# mutation tests (must FAIL); fetch the pinned market source first:
node scripts/fetch-market.mjs   # downloads v0-8-market from the public Hiro API, checks sha256 0cbcded1…12cc7
FV_MARKET=copy FV_MUT=pen10x FV_RUNS=30 npx vitest run tests/fv-liq.test.ts
```

The full list of mutation commands is at the end of [zest-v2.md](zest-v2.md). `fetch-market.mjs` replaces the earlier private-path source, so a clean checkout is self-contained.

## Notes on the files

- `settings/Devnet.toml` contains the standard public Clarinet devnet test mnemonics. They are not secrets.
- `zest-v2/poc/tests/lazer.ts` signs mock Pyth Lazer updates with a throwaway test key (`0x11…11`) that is installed as a trusted signer only inside the local simnet.
- `logs/` hold captured results from the runs described in the notes. Two very large verbose Zest run transcripts are omitted; the `fv-*.json` summaries are included.
- A passing rerun reproduces the stated proofs, counterexamples, zero fuzz violations and the mutation failures. It does not re-pin the chain if a contract was upgraded after the stated commit or fork height.

## Citing

> Eriklintsev, I. *stacks-fv-notes: independent formal-verification research notes for live Stacks DeFi protocols.* https://github.com/ilerik/stacks-fv-notes (commit hash of the version you read).

## License

MIT, see [LICENSE](LICENSE).
