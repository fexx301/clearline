#!/usr/bin/env bash
# One-command Clearline verification for judges and CI: requires zero private keys, accounts, or funded wallets.
# Exits 0 with "ALL CHECKS PASSED" only if every active step succeeds.
# Optional: Foundry (`forge`) for Solidity contract & invariant tests; network for live Mainnet 177 fork test.
set -u
cd "$(dirname "$0")/.."

fail=0
step() { printf '\n== %s\n' "$1"; }

step "1/5 Judge Console JavaScript syntax check"
node --check web/app.js && echo "ok   web/app.js syntax valid" || fail=1

step "2/5 Clearing engine protocol tests & doc-count drift guards (18/18)"
(cd engine && npm test) || fail=1

step "3/5 Browser-vs-engine parity check (roots, 24 tickets, margin cap, raw units)"
node scripts/check_parity.mjs || fail=1

step "4/5 Foundry contracts: unit, 256-run fuzz, and 6 stateful invariants (24,576 calls)"
FORGE_BIN=""
if command -v forge >/dev/null 2>&1; then
  FORGE_BIN="forge"
elif [ -x "$HOME/.foundry/bin/forge" ]; then
  FORGE_BIN="$HOME/.foundry/bin/forge"
fi

if [ -n "$FORGE_BIN" ]; then
  "$FORGE_BIN" test --root contracts --no-match-contract ClearlineMainnetForkTest -vv || fail=1
else
  echo "skipped: forge not installed (install Foundry from https://getfoundry.sh to run contract & invariant tests)"
fi

step "5/5 Live HashKey Chain Mainnet (177) fork test against real USDT & USDC.e"
if [ -n "$FORGE_BIN" ]; then
  if curl -fsS --max-time 6 -X POST https://mainnet.hsk.xyz \
    -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' | grep -q '0xb1'; then
    "$FORGE_BIN" test --root contracts --match-contract ClearlineMainnetForkTest --fork-url https://mainnet.hsk.xyz -vv || fail=1
  else
    echo "skipped: https://mainnet.hsk.xyz unreachable from this environment (network/offline)"
  fi
else
  echo "skipped: forge not installed"
fi

printf '\n== %s\n' "$([ "$fail" -eq 0 ] && echo 'ALL CHECKS PASSED' || echo 'SOME CHECKS FAILED')"
exit "$fail"
