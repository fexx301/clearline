# Notes for Judges & AI Reviewers

This repository is an entry for **HSK Chain Horizon Hackathon · Seoul (Track 2: Agent Payments & A2A Settlement on HSP)**. These notes explain how to verify every claim reproducibly without private keys, accounts, or funded wallets.

## Quick Reproduce (Offline + Optional Live Mainnet Fork)

Run the one-command review script from the repository root:

```bash
./scripts/review.sh
```

What `./scripts/review.sh` checks (exit code `0` and `ALL CHECKS PASSED` only if every active step passes):
1. **Console script syntax (`web/app.js`):** `node --check web/app.js`.
2. **Engine & doc-count tests (`engine/`):** `npm test` — **20/20** tests (`18` protocol, signing, firewall, recovery, and reconciliation tests + `2` doc-count and refusal-coverage guards).
3. **Browser-vs-engine parity (`scripts/check_parity.mjs`):** verifies `web/app.js` fallback operators, tickets, `epochRoot`, `excludedRoot`, `$0.2000` deposit cap, and `182000` raw settlement total match `engine/` bit-for-bit.
4. **Solidity contracts & stateful invariants (`contracts/`):** `forge test --root contracts --no-match-contract ClearlineMainnetForkTest -vv` — **23/23** offline tests (`17` unit/fuzz + `6` stateful invariants × `4,096` = `24,576` randomized calls). Skipped with a note only if `forge` is not installed.
5. **Live HashKey Chain Mainnet (`177`) fork test:** runs `ClearlineMainnetForkTest` (`2/2`) against real Mainnet USDT (`0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029`) and USDC.e (`0x054ed45810DbBAb8B27668922D110669c9D88D0a`) when `https://mainnet.hsk.xyz` is reachable (skipped with a note if offline).

## Running the Zero-Wallet Judge Console Locally

```bash
cd web && npm run serve
# Open http://127.0.0.1:4177
```

Or open the live HTTPS instance directly (no wallet extension required):
- **`https://useclearline.duckdns.org`**

## Where Each Claim Is Evidenced

- **`README.md`:** problem framing, architecture diagram, Judge Rubric Map, Claim → Command table, Product Tour, and Empirical HashKey Chain & HSP findings.
- **`docs/REFUSALS.md`:** every engine refusal code and Solidity custom error mapped to its trigger, enforcement layer, and automated test.
- **`docs/LIMITS.md`:** explicit scope boundaries, Cover-1 vs. Tier-3 pro-rata rules, and external dependency outage behavior.
- **`evidence/2026-11-28-live-desk/README.md` & `evidence/live-desk-run.json`:** live 5-wallet Chain `177` audit snapshot (block `#30,764,375`, Blockscout 21-function USDT ABI, live HSKSwap `WHSK/USDT` pool reserves, 5/5 anti-omission checks).

## Don't Run During Review

- `npm run epoch:open` (`engine/src/openEpochRunner.ts`), `npm run hsp:settle` (`engine/src/settleRunner.ts`) and `contracts/script/DeployClearline.s.sol` broadcast real transactions and require funded private keys (`DEBTOR_PRIVATE_KEY` / `DEPLOYER_PRIVATE_KEY`) plus HSP QA IP allowlisting. Reviewing does not require either script.
- `npm run probe:hsp` performs a read-only Streamable HTTP probe against `mcp-qa.hashkeymerchant.com` by default. Run it from the allowlisted runner at `35.172.8.17`. Use of the optional `--test-payto` argument creates an HSP order.
