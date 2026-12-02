#!/usr/bin/env python3
"""Update the daily native staking APY snapshot for TailTerminal.

Fetches Solana RPC data (getInflationRate + getVoteAccounts) and writes
data/native-apy.json. Run daily from GitHub Actions (see
.github/workflows/update-apy.yml) because the public Solana RPC refuses
requests sent from a browser (HTTP 403 "Access forbidden" on an Origin
header), while a server-side call without an Origin header works.

APY formula — replicated EXACTLY from js/staking.js calcNativeApy():
    totalStake        = sum(activatedStake) over current vote accounts
    weightedCommission = sum(stake * commission / 100)
    avgCommissionPct  = weightedCommission / totalStake * 100
    apyPct            = inflationTotal * 100 * (1 - avgCommissionPct / 100)
    inflationPct      = inflationTotal * 100
    validators        = number of current vote accounts

Only the Python standard library is used (urllib, json, datetime, os, sys).
No API key is needed.
"""

import json
import os
import sys
import urllib.request
from datetime import datetime, timezone

RPC_URL = "https://api.mainnet-beta.solana.com"
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_PATH = os.path.join(REPO_ROOT, "data", "native-apy.json")
SOURCE = "Solana RPC (api.mainnet-beta.solana.com) via GitHub Actions daily update"


def rpc(method):
    """One JSON-RPC call, no params — same request shape as js/staking.js rpc()."""
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method}).encode("utf-8")
    req = urllib.request.Request(
        RPC_URL, data=body, headers={"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=30) as res:
        payload = json.load(res)
    if payload.get("error"):
        raise RuntimeError(f"Solana RPC {method}: {payload['error']}")
    return payload["result"]


def calc_native_apy(inflation_total, vote_accounts):
    """Exact replica of js/staking.js calcNativeApy()."""
    if not (inflation_total > 0) or not vote_accounts:
        return None
    total_stake = 0
    weighted_commission = 0.0
    for v in vote_accounts:
        stake = float(v.get("activatedStake") or 0)
        commission = float(v.get("commission") or 0)
        total_stake += stake
        weighted_commission += stake * commission / 100.0
    if total_stake <= 0:
        return None
    avg_commission_pct = weighted_commission / total_stake * 100.0
    apy_pct = inflation_total * 100.0 * (1.0 - avg_commission_pct / 100.0)
    return {
        "apyPct": round(apy_pct, 4),
        "inflationPct": round(inflation_total * 100.0, 4),
        "avgCommissionPct": round(avg_commission_pct, 4),
        "validators": len(vote_accounts),
    }


def main():
    inflation = rpc("getInflationRate")
    vote_accounts = rpc("getVoteAccounts")
    calc = calc_native_apy(inflation.get("total"), vote_accounts.get("current"))
    if calc is None:
        print("calc_native_apy returned null — unexpected RPC response shape",
              file=sys.stderr)
        return 1

    out = {
        **calc,
        "epoch": inflation.get("epoch"),
        "fetchedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "source": SOURCE,
    }
    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(out, f, indent=2)
        f.write("\n")
    print(f"Wrote {OUT_PATH}:")
    print(json.dumps(out, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
