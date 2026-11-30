#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$PATH:$HOME/.foundry/bin"
for tool in node forge anvil; do
  command -v "$tool" >/dev/null || { echo "Install Node 24+ and Foundry (missing $tool)." >&2; exit 1; }
done
if ! (cd engine && node --input-type=module -e 'await import("viem")') 2>/dev/null; then
  npm --prefix engine ci
fi
forge build --root contracts --quiet
tmp=$(mktemp -d)
pid=
cleanup() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
anvil --host 127.0.0.1 --port 0 --chain-id 31337 --slots-in-an-epoch 1 \
  --mnemonic-random --config-out "$tmp/accounts.json" >"$tmp/anvil.log" 2>&1 &
pid=$!
for ((i=0; i<100; i++)); do
  port=$(sed -nE 's/.*Listening on 127\.0\.0\.1:([0-9]+).*/\1/p' "$tmp/anvil.log")
  if [[ -n "$port" && -s "$tmp/accounts.json" ]]; then break; fi
  kill -0 "$pid" 2>/dev/null || { echo "Local Anvil failed to start." >&2; exit 1; }
  sleep 0.1
done
[[ -n "$port" && -s "$tmp/accounts.json" ]] || { echo "Local Anvil startup timed out." >&2; exit 1; }
node engine/scripts/replayRecovery.mjs "$port" "$tmp/accounts.json"
