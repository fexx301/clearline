# Live 5-Wallet Due-Diligence Audit Snapshot (2026-11-28)

Recorded output of running Clearline's 5 simulated operator wallets against **live HashKey Chain Mainnet (`177`)** data sources:
- HashKey Chain Mainnet JSON-RPC (`https://mainnet.hsk.xyz`)
- HashKey Blockscout API v2 (`https://hashkey.blockscout.com/api/v2`)
- HSKSwap V3 `WHSK/USDT` pool (`0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC`)

## Reproduce

```bash
cd engine && npm run live:desk -- --persist
```

Raw machine-readable artifact (also served live by `/api/live-desk`): [`../live-desk-run.json`](../live-desk-run.json).

## Observed Snapshot Highlights

| Check | Live Observed Result |
|---|---|
| Chain & Block Head | HashKey Chain Mainnet (`177`), block `#30,764,375` |
| Target Audited Token | USDT (`0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029`), `OptimismMintableERC20`, Blockscout verified (`v0.8.15+commit.e14f2714`, 21 ABI functions) |
| Live HSKSwap Pool | `0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC` (`slot0` spot price + live WHSK & USDT reserves read on-chain) |
| Attempted / Valid / Struck Tickets | `24` attempted (`$0.6540`) → `2` deterministically struck (`T23` stale block, `T24` hallucinated ABI method = `$0.0320`; both measured against live chain data) → `22` valid (`$0.6220`) |
| Multilateral Net Settlement | `1` net debtor (`Desk Broker`) pays **`182000`** raw units (**`$0.1820`**, `70.74%` volume cut, `44 → 2` HSP confirmations) |
| Tamper-Proof Receipt (`epochRoot`) | `0xb1ede1ccbca2e1d238d3c6ec56ff3f0978b2ae628b7e6dda71295df7bb531e7a` |
| Rejected Bills Receipt (`excludedRoot`) | `0x0771d10fe69fca895d508f4e45ce3ac4ad2b63a2a75187010eddba9cc25f217d` |
| VeriCheck Verdict Basis | All from live observations: `T01`–`T22` `FINALIZED` (head fresh, `transfer()` present); `T23` `DISPUTED` (the staged faulty replica delivered real block `#30,764,055`, measured `640s` behind the live head, limit `30s`); `T24` `DISPUTED` (`emergencyBackdoorMint` absent from the live ABI) |
| Anti-Omission Verification | `5 / 5` operator wallets verified all accepted `AdmissionReceipt` hashes against `epochRoot` / `excludedRoot` |
