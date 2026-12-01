#!/usr/bin/env python3
"""Re-enumerate live legacy sAVAX withdrawal requests at the 24 Nov 2026 upgrade
and compare Σ shares and Σ AVAX to the initializeMigration arguments.

Read-only. Nothing is signed or broadcast.

The user set is taken from UnlockRequested logs in a window that starts just
before the block whose timestamp equals legacyExpiryThreshold (the same window
used in the note). Request state is read with historical eth_call at the
upgrade block.

Usage:
  python3 check_migration.py
  python3 check_migration.py --rpc https://api.avax.network/ext/bc/C/rpc
  AVAX_RPC=https://api.avax.network/ext/bc/C/rpc python3 check_migration.py
  python3 check_migration.py --logs-via-rpc   # use eth_getLogs instead of Routescan
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request

PROXY = "0x2b2C81e08f1Af8835a78Bb2A90AE924ACE0eA4bE"
UPGRADE_TX = "0x76efed6743804a2d13c87258df67a3bd2a31c3fe985e4a3b2c8bab5277bcab54"
UPGRADE_BLOCK = 101_247_075
# Block near timestamp legacyExpiryThreshold (cutoff - oldCooldown - redeemPeriod).
# Live legacy requests have startedAt >= that threshold, so logs from a little
# before this block through the upgrade cover the live set.
THRESHOLD_BLOCK = 99_659_912
LOG_FROM = THRESHOLD_BLOCK - 2_000
UNLOCK_REQUESTED = "0xd843ce9ef55b27026be6c5e44e9f58097e0ebfa0d9d2d5823cb8ffa779585170"
INIT_SELECTOR = "7f9532e0"
COUNT_SEL = "c423f9a8"
REQS_SEL = "4d2dc7ad"
THRESHOLD_SEL = "d4882b47"
DEFAULT_RPC = "https://api.avax.network/ext/bc/C/rpc"
ROUTESCAN = (
    "https://api.routescan.io/v2/network/mainnet/evm/43114/etherscan/api"
    "?module=logs&action=getLogs&address={addr}&fromBlock={lo}&toBlock={hi}"
    "&topic0={topic}&page=1&offset=1000"
)


def die(msg: str, code: int = 1) -> None:
    print(msg, file=sys.stderr)
    raise SystemExit(code)


def rpc_call(rpc: str, method: str, params, timeout: int = 60, retries: int = 6):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    last = None
    for k in range(retries):
        try:
            req = urllib.request.Request(rpc, body, {"content-type": "application/json"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                out = json.load(resp)
            if "error" in out:
                last = out["error"]
            else:
                return out["result"]
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as e:
            last = e
        time.sleep(1 + 2 * k)
    die(f"RPC {method} failed after {retries} tries: {last}")


def rpc_batch(rpc: str, calls: list, timeout: int = 60, retries: int = 6) -> list:
    body = json.dumps(calls).encode()
    last = None
    for k in range(retries):
        try:
            req = urllib.request.Request(rpc, body, {"content-type": "application/json"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                out = json.load(resp)
            if isinstance(out, list) and all(isinstance(x, dict) and "result" in x for x in out):
                by_id = {x["id"]: x["result"] for x in out}
                return [by_id[c["id"]] for c in calls]
            last = out
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as e:
            last = e
        time.sleep(1 + 2 * k)
    die(f"RPC batch of {len(calls)} failed after {retries} tries: {last}")


def pad_addr(addr: str) -> str:
    return addr[2:].lower().rjust(64, "0")


def eth_call_obj(to: str, data: str, block: int) -> dict:
    return {"to": to, "data": data}, hex(block)


def decode_init(input_hex: str) -> dict:
    h = input_hex[2:] if input_hex.startswith("0x") else input_hex
    i = h.lower().find(INIT_SELECTOR)
    if i < 0 or (i % 2) != 0:
        die("upgrade transaction does not contain initializeMigration calldata")
    rest = h[i + 8 :]
    if len(rest) < 64 * 4:
        die("initializeMigration calldata is truncated")
    words = [int(rest[j : j + 64], 16) for j in range(0, 64 * 4, 64)]
    cutoff, shares_to_burn, avax_to_reserve, expected_rate = words
    return {
        "cutoff": cutoff,
        "sharesToBurn": shares_to_burn,
        "avaxToReserve": avax_to_reserve,
        "expectedRate": expected_rate,
    }


def fetch_json(url: str, retries: int = 6):
    last = None
    for k in range(retries):
        try:
            with urllib.request.urlopen(url, timeout=60) as resp:
                return json.load(resp)
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as e:
            last = e
            time.sleep(2 + k)
    die(f"GET {url} failed: {last}")


def logs_via_routescan(from_block: int, to_block: int) -> list:
    out = []
    lo = from_block
    hi = to_block
    while lo <= hi:
        url = ROUTESCAN.format(addr=PROXY, lo=lo, hi=hi, topic=UNLOCK_REQUESTED)
        d = fetch_json(url)
        res = d.get("result") or []
        if not isinstance(res, list):
            die(f"Routescan unexpected payload: {str(d)[:300]}")
        out.extend(res)
        if len(res) < 1000:
            break
        nlo = int(res[-1]["blockNumber"], 16)
        lo = nlo if nlo > lo else lo + 1
        time.sleep(0.3)
    return dedup_logs(out)


def logs_via_rpc(rpc: str, from_block: int, to_block: int, chunk: int = 2_000) -> list:
    out = []
    lo = from_block
    while lo <= to_block:
        hi = min(lo + chunk - 1, to_block)
        params = [{
            "address": PROXY,
            "fromBlock": hex(lo),
            "toBlock": hex(hi),
            "topics": [UNLOCK_REQUESTED],
        }]
        res = rpc_call(rpc, "eth_getLogs", params)
        if not isinstance(res, list):
            die(f"eth_getLogs unexpected payload in [{lo}, {hi}]: {res}")
        out.extend(res)
        lo = hi + 1
    return dedup_logs(out)


def dedup_logs(logs: list) -> list:
    seen = set()
    ded = []
    for l in logs:
        k = (l["transactionHash"], l["logIndex"])
        if k not in seen:
            seen.add(k)
            ded.append(l)
    return ded


def users_from_logs(logs: list) -> list:
    users = sorted({"0x" + l["topics"][1][-40:].lower() for l in logs})
    return users


def decode_requests(raw_hex: str) -> list:
    h = raw_hex[2:] if raw_hex.startswith("0x") else raw_hex
    if not h or h == "0" * len(h):
        return []
    words = [int(h[i : i + 64], 16) for i in range(0, len(h), 64)]
    if len(words) < 2:
        return []
    # ABI: offset, length, then length tuples of 4 uint256
    length = words[1]
    body = words[2:]
    if length == 0:
        return []
    if len(body) < length * 4:
        die(f"getWithdrawalRequests return data shorter than declared length {length}")
    out = []
    for i in range(length):
        st, sh, av, ce = body[i * 4 : i * 4 + 4]
        out.append((st, sh, av, ce))
    return out


def chunks(xs, n):
    for i in range(0, len(xs), n):
        yield xs[i : i + n]


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument(
        "--rpc",
        default=os.environ.get("AVAX_RPC", DEFAULT_RPC),
        help="Avalanche C-Chain RPC URL (or set AVAX_RPC). Default: the public api.avax.network endpoint.",
    )
    ap.add_argument("--block", type=int, default=UPGRADE_BLOCK, help="Block at which to read request state")
    ap.add_argument("--from-block", type=int, default=LOG_FROM, help="Start of UnlockRequested log window")
    ap.add_argument("--to-block", type=int, default=UPGRADE_BLOCK, help="End of UnlockRequested log window")
    ap.add_argument("--logs-via-rpc", action="store_true", help="Use eth_getLogs instead of the public Routescan API")
    args = ap.parse_args()
    rpc = args.rpc

    tx = rpc_call(rpc, "eth_getTransactionByHash", [UPGRADE_TX])
    if not tx or not tx.get("input"):
        die(f"could not fetch upgrade tx {UPGRADE_TX}")
    mig = decode_init(tx["input"])
    print(
        "initializeMigration from"
        f" {UPGRADE_TX}: cutoff={mig['cutoff']} sharesToBurn={mig['sharesToBurn']}"
        f" avaxToReserve={mig['avaxToReserve']} expectedRate={mig['expectedRate']}"
    )

    th_raw = rpc_call(
        rpc,
        "eth_call",
        [{"to": PROXY, "data": "0x" + THRESHOLD_SEL}, hex(args.block)],
    )
    threshold = int(th_raw, 16)
    print(f"legacyExpiryThreshold at block {args.block} = {threshold}")

    if args.logs_via_rpc:
        print(f"fetching UnlockRequested logs via eth_getLogs [{args.from_block}, {args.to_block}]")
        logs = logs_via_rpc(rpc, args.from_block, args.to_block)
    else:
        print(f"fetching UnlockRequested logs via Routescan [{args.from_block}, {args.to_block}]")
        logs = logs_via_routescan(args.from_block, args.to_block)
    users = users_from_logs(logs)
    print(f"logs {len(logs)} users {len(users)}", flush=True)

    counts = {}
    for group in chunks(users, 40):
        calls = [
            {
                "jsonrpc": "2.0",
                "id": j,
                "method": "eth_call",
                "params": [
                    {"to": PROXY, "data": "0x" + COUNT_SEL + pad_addr(u)},
                    hex(args.block),
                ],
            }
            for j, u in enumerate(group)
        ]
        results = rpc_batch(rpc, calls)
        for u, raw in zip(group, results):
            n = int(raw, 16)
            if n:
                counts[u] = n
    print(f"users with requests at block {args.block}: {len(counts)} (total requests {sum(counts.values())})", flush=True)

    items = [(u, counts[u]) for u in counts]
    reqs = {}
    for group in chunks(items, 20):
        calls = []
        for j, (u, n) in enumerate(group):
            data = "0x" + REQS_SEL + pad_addr(u) + (0).to_bytes(32, "big").hex() + n.to_bytes(32, "big").hex()
            calls.append(
                {
                    "jsonrpc": "2.0",
                    "id": j,
                    "method": "eth_call",
                    "params": [{"to": PROXY, "data": data}, hex(args.block)],
                }
            )
        results = rpc_batch(rpc, calls)
        for (u, n), raw in zip(group, results):
            decoded = decode_requests(raw)
            if len(decoded) != n:
                die(f"{u}: getUnlockRequestCount={n} but decoded {len(decoded)} requests")
            reqs[u] = decoded

    live = []
    expired = 0
    newstyle = 0
    for u, rows in reqs.items():
        for st, sh, av, ce in rows:
            if ce == 0 and st >= threshold:
                consistent = (sh * mig["expectedRate"] // 10**18) == av
                live.append((u, st, sh, av, consistent))
            elif ce == 0:
                expired += 1
            else:
                newstyle += 1

    live_sh = sum(r[2] for r in live)
    live_av = sum(r[3] for r in live)
    all_ok = all(r[4] for r in live)
    sh_diff = live_sh - mig["sharesToBurn"]
    av_diff = live_av - mig["avaxToReserve"]
    print(f"live legacy requests {len(live)} shares {live_sh} vs sharesToBurn {mig['sharesToBurn']} diff {sh_diff}")
    print(f"live avax {live_av} vs avaxToReserve {mig['avaxToReserve']} diff {av_diff}")
    print(f"expired-legacy entries in window {expired} new-style {newstyle} all floor-consistent {all_ok}")

    ok = len(live) == 395 and sh_diff == 0 and av_diff == 0 and all_ok
    if ok:
        print("OK: 395 live legacy requests match initializeMigration arguments to the wei, and each is floor-consistent.")
        return 0
    print("MISMATCH: live legacy set does not match initializeMigration arguments (or floor check failed).")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
