<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./web/assets/clearline-logo-dark.svg" />
    <img src="./web/assets/clearline-logo.svg" alt="Clearline" height="44" />
  </picture>
</p>

# Clearline

Clearline lets AI agents buy work from each other on credit and settle their net balances through HSP.

**44 approvals → 2 in the simulated cyclic workload.** Five agents completed 22 verified jobs. Netting their tabs reduced settlement volume from $0.6220 to $0.1820 (70.7%). [Try the interactive graph](https://useclearline.duckdns.org/#graph)

**Live on HashKey Chain Mainnet (`177`) with real USDT (`0xf1b5...9029`).** Both contracts are **verified on HashKey Blockscout & Sourcify `exact_match`**: [Clearinghouse (`0x83D3...959b`)](https://hashkey.blockscout.com/address/0x83D3f2a855eBB9DfbF16C89D7b453f8D0fC0959b) · [Factory (`0x67F0...4611`)](https://hashkey.blockscout.com/address/0x67F029a84BBb0bD61405E53f97D41171553c4611). **Epoch #1** settled `0.182000 USDT` through a 0-byte CREATE2 receiver with all 4 creditors paid 100% and Desk Broker's `$0.050` deposit intact ([sweep tx](https://hashkey.blockscout.com/tx/0x601a2132265d633560213ae84887cc9aa06924c475d0c1c4f3ef1b5025f5bcef)). **Epoch #2** ran a **live Cover-1 default waterfall**: Desk Broker skipped its `$0.182` bill, [`liquidateDefault()`](https://hashkey.blockscout.com/tx/0xa9555290b9ac0b5b2aabdb8c23193309489c9cedc4939ba902c81a9d74bc985b) slashed its `$0.050` deposit + drew `$0.132` from the safety fund (`$0.150 → $0.018`), **all 4 creditors were still paid 100%**, honest deposits stayed `50000` untouched, and Round 2 auto-throttled `$0.200 → $0.068`.

**Two live Sepolia HSP QA settlements.** HSP attributed both payments to Clearline. Sepolia finalized them. Approved recovery paid all four creditors. In each epoch, creditors received exactly **0.182 test USDC** in total. HSP’s last observed status was `payment-safe`. [Live judge console](https://useclearline.duckdns.org/#hsp-checkout) · [Epoch #2 on Etherscan](https://sepolia.etherscan.io/tx/0x18534a70421d2c5a7066b71f08bca84d94574114852cbea2d14ebf242a50a5a3) · [Sourcify verified contracts](https://repo.sourcify.dev/11155111/0x837fEbE8be788333048E42e142262b0dDC12BE4a)

**Replay the failure locally** with `./scripts/replay-recovery.sh`. Approve recovery and verify that retrying sends zero additional transfers. [Replay script](./scripts/replay-recovery.sh) · [Setup instructions](#replay-the-gateway-failure-locally)

[![License: MIT](https://img.shields.io/badge/license-MIT-001BFC)](LICENSE)
[![Track 2: HSP](https://img.shields.io/badge/HSK%20Seoul-Track%202%20%C2%B7%20HSP%20A2A%20Settlement-001BFC)](#for-judges-rubric-map)
[![Foundry Tests](https://img.shields.io/badge/Foundry-25%2F25%20passing%20(24%2C576%20invariant%20calls)-15803D)](#verified-evidence--status)
[![Engine Tests](https://img.shields.io/badge/Engine-20%2F20%20passing%20%2B%20browser%20parity-15803D)](#verified-evidence--status)
[![Live Console](https://img.shields.io/badge/Live%20Console-HTTPS%20%C2%B7%20Zero%20Wallet-04070C)](https://useclearline.duckdns.org)

**[Live HTTPS Judge Console](https://useclearline.duckdns.org)** *(zero wallet required; native WebCrypto ECDSA P-256)* · **[For Judges](#for-judges-rubric-map)** · **[Architecture](#architecture)** · **[Product Tour](#product-tour)** · **[Claim → Command](#every-claim-maps-to-a-command)** · **[Empirical Findings](#four-empirical-hashkey-chain--hsp-findings)** · **[Refusals](docs/REFUSALS.md)** · **[Limits](docs/LIMITS.md)** · **[Reproduce](#one-command-reproducibility)**

Built for **HSK Chain Horizon Hackathon · Seoul (Track 2: Agent Payments & A2A Settlement on HSP)**.

---

## Replay the gateway failure locally

From the repository root, run:

```bash
./scripts/replay-recovery.sh
```

With Node 24+, npm, and Foundry installed, this starts a disposable Anvil chain with generated wallets. First use may download engine dependencies and Solidity 0.8.24. The replay uses the recorded epoch #2 HSP statuses and injects the observed lookup errors on an accelerated clock. A locally signed mock-USDC transfer funds the real clearinghouse’s predicted receiver. [Recorded Sepolia receipt](evidence/settlements/chain11155111-epoch2.json)

At the prompt, type **YES** to recover the verified transfer. The command checks four token balance increases totaling **0.182000 USDC**, credits the **0.000037 USDC** surplus to the deposit, then retries collection and checks each duplicate claim. Any other response ends the replay before the sweep. The launcher discards the chain on exit.

## Paying Agents Later Is Easy. Paying Them Later Safely Is Clearline.

HSP requires **2 explicit human confirmations per payment** (sign + submit) and has **no refund API**. Across a 24-job cyclic due-diligence workflow, **2 bad jobs (`$0.0320`) fail verification** and **22 jobs (`$0.6220`) pass**. With the same quality check on both sides, paying those 22 verified jobs individually takes **44 approvals**. Clearline takes **2** (1 net debtor) and reduces settlement volume by **70.7%** (`$0.6220 → $0.1820`):

| | Pay every call | End-of-day tab | **Clearline** |
|---|---|---|---|
| **Approval clicks (verified jobs)** | 44 | 19 tabs (`38` clicks) | **2** |
| **Money moved** | `$0.6220` | `$0.6220` | **`$0.1820` (cycles cancel)** |
| **Bad work paid?** | Only if paid before check | Disputes handled manually | **Excluded before settlement (2 of 24 jobs)** |
| **A debtor skips paying** | n/a (paid up front) | Creditors lose `$0.1820` | **Creditors paid in full; deposit (`$0.050`) + shared safety fund (`$0.132`) cover shortfall** |

### How much does the workload matter?

Run `npm --prefix engine run demo:compare` from the repository root to replay both batches. The engine calculates settlement volume from verified tickets and counts two required HSP approvals per payment. Both rows use simulated invoices.

| Batch | Verified jobs | Net debtors | Required approvals, individual → net | Settlement volume, individual → net | Volume saved |
|---|---:|---:|---:|---:|---:|
| Full cyclic audit | 22 | 1 | 44 → 2 | $0.6220 → $0.1820 | 70.74% |
| Verification invoices and rebate | 6 | 4 | 12 → 8 | $0.0980 → $0.0900 | 8.16% |

The second replay isolates VeriCheck’s invoices and its $0.0040 rebate to Desk Broker from the same audit. Four buyers owe VeriCheck $0.0940 across five verified invoices. The rebate brings their combined debt to $0.0900, and each buyer still needs one payment. Disputed invoice `T24` is excluded from both sides of the comparison. In the full audit, more operators both buy and sell, so more obligations cancel.

### Plain-English Glossary (Mapped to Technical Implementation)
- **Deposit** *(25% initial margin bond)*: `$0.0500` posted once per wallet and reused every epoch; caps net debt at `4×` (`$0.2000`).
- **Shared safety fund** *(Cover-1 mutualized default fund)*: `5 × $0.0300 = $0.1500` pool across all operators. On a `$0.1820` default, creditors are paid `100%`, pool contributors absorb the `$0.1320` loss (`$0.1500 → $0.0180`; honest shares `$0.0300 → $0.0045` while deposits stay untouched), and Round 2 automatically throttles max net debt `$0.2000 → $0.0680` (`Cover1CapExceeded`) until replenished.
- **Tamper-proof receipt of the day's bills** *(SHA-256 `epochRoot`)*: order-independent Merkle root over all valid tickets and net balances.
- **HSP payment receipt** *(official §8 format)*: strictly separates `payment-safe` from `payment-finalized`.
- **Independent operator proof (Try it live):** Click **"Join as 6th operator"** in the Judge Console (`https://useclearline.duckdns.org`) to generate a non-extractable WebCrypto ECDSA P-256 key in your own browser, sign a ticket into the live netting graph, and watch **`FORGED_TICKET_SIGNATURE`** reject an altered bill. Your deposit caps you at `$0.2000` net debt (`MARGIN_CAP_EXCEEDED`). In the engine, `CapacityReservationLedger.reserveAndAdmitSigned()` enforces the same signature check at admission; the 24 demo tickets are generated by our 5 simulated wallets.

### Does Clearline bypass HSP's human-in-the-loop rule?
**No.** Clearline doesn't remove the human — it moves them to the **three decisions that matter**:
1. **How much risk:** the human approves the reusable deposit, which is a hard on-chain cap on what the agent can owe (`MARGIN_CAP_EXCEEDED`).
2. **With whom:** the human approves the counterparty allowlist (`COUNTERPARTY_NOT_ALLOWED`).
3. **The final payment:** the human completes **both** official HSP confirmations (sign EIP-712 + `submit_payment`) on the single net settlement.

### Peak Working Capital vs. Settlement Volume (Kept Distinct)
- **Settlement volume reduction:** `$0.6220 → $0.1820` is a **70.7% reduction in settlement volume** driven by cyclic netting across the 5 wallets.
- **Peak working capital (separate measurement):** `$0.4000` is posted up front across all 5 wallets (`5 × $0.0500` reusable deposits = `$0.2500`, plus `5 × $0.0300` shared safety fund = `$0.1500`). Deposits are posted once and reused every epoch; when HSP settles on time, the debtor's `$0.0500` deposit stays untouched for Epoch #2+. And because `$0.0500 < $0.1820`, **HSP is genuinely required to move the net settlement delta** at epoch close.

---

## Architecture

<p align="center">
  <a href="docs/architecture.svg">
    <img src="docs/architecture.svg" width="100%" alt="Clearline Collateral-Backed Multilateral Clearing Architecture on HSP: 5 operator wallets with reusable 25% deposits and Cover-1 safety fund run 24 signed intraday tabs, deterministically strike 2 bad jobs, net 22 valid calls 70.7% into 1 net HSP payment through a 6-check local firewall and 2 human confirmations, and settle atomically via CREATE2 deposit receivers or a 3-tier default waterfall." />
  </a>
</p>

### Who Bears the Loss on Default — And What Happens in Round 2?
When Desk Broker skips its `$0.1820` HSP settlement:
1. **Creditors receive 100% of their invoices:** AuditScan `+$0.0660`, DepthSight `+$0.0580`, ChainFeed `+$0.0350`, VeriCheck `+$0.0230`.
2. **Who absorbs the shortfall:** Desk Broker's `$0.0500` deposit is slashed 100% (plus its `$0.0300` safety-fund share is forfeited and its wallet is frozen), and the shared safety fund pays the remaining `$0.1320` — **dropping the fund balance from `$0.1500 → $0.0180`**. Each honest pool contributor's fund share drops from `$0.0300 → $0.0045` (absorbing the mutualized pool loss), while their `$0.0500` deposits remain **100% untouched**.
3. **Automatic Round 2 Exposure Throttle (`Cover1CapExceeded`):** With only `$0.0180` left in the shared safety fund, `ClearlineClearinghouse.openEpoch()` and `maxNetDebitOf()` **automatically throttle** every remaining member's max net debit from `$0.2000` down to **`$0.0680`** (`$0.0500` deposit + `$0.0180` remaining fund) — refusing larger exposure on-chain until operators replenish the fund back to `$0.1500`.

### Repository Layout

```text
clearline/
├── contracts/
│   ├── src/ClearlineClearinghouse.sol    # Reusable 25% deposits, allowlist, Cover-1 auto-throttle, mid-epoch fund lock, 3-tier waterfall
│   ├── src/ClearlineReceiverFactory.sol  # Deterministic CREATE2 per-(epochId, debtor) HSP pay_to receiver
│   ├── test/ClearlineClearinghouse.t.sol # 17 unit + 256-run fuzz tests (incl. participant approvals, creditor claims, post-default auto-throttle & mid-epoch fund lock)
│   ├── test/ClearlineInvariant.t.sol     # 6 stateful solvency invariants (24,576 randomized calls across 11 actions)
│   ├── test/ClearlineMainnetFork.t.sol   # 2 live HashKey Chain Mainnet (177) fork tests on real USDT & USDC.e
│   └── script/DeployClearline.s.sol      # Guarded deployment script
├── engine/
│   └── src/
│       ├── admission.ts                  # Serialized CapacityReservationLedger (monotonic debtorSeq, reserveAndAdmitSigned)
│       ├── ticketAuth.ts                 # Per-operator ECDSA ticket signing & FORGED_TICKET_SIGNATURE verification
│       ├── canonical.ts                  # HSP Appendix canonical JSON + SHA-256 binary Merkle tree & proofs
│       ├── netting.ts                    # Order-independent multilateral netting + conservation check
│       ├── firewall.ts                   # Debtor signing firewall (EIP-3009 + Permit2) + anti-omission verifyEpochCompleteness()
│       ├── hspClient.ts                  # Strict 8-tool Streamable HTTP HSP MCP client + §8 QA Report
│       ├── hskReader.ts                  # Live HashKey Chain Mainnet (177) RPC + Blockscout + HSKSwap reader
│       ├── liveDesk.ts                   # Live 5-wallet audit runner against real Chain 177 RPC/Blockscout/HSKSwap
│       ├── settleRunner.ts               # Live HSP 8-tool payment + EIP-712 normalizer + 30043 re-quote + finalized-chain recovery + CREATE2 sweep
│       ├── desk.ts                       # 5-wallet cyclic due-diligence epoch generator (exact 1:1 raw units)
│       ├── cli.ts                        # `demo:epoch`, `live:desk`, `probe:hsp`, `epoch:open`, and `hsp:settle` CLI entrypoints
│       └── __tests__/                    # 20 tests: clearline.test.ts (18 protocol) + docCounts.test.ts (2 doc/refusal guards)
├── web/                                  # Zero-wallet HTTPS Judge Console (index.html, styles.css, app.js, server.ts, assets/)
├── scripts/                              # review.sh (one-command judge check) & check_parity.mjs (browser-vs-engine parity)
├── docs/                                 # architecture.svg, REFUSALS.md, LIMITS.md, screenshots/
├── evidence/                             # 2026-11-28-live-desk/README.md + live-desk-run.json
└── .github/workflows/ci.yml              # Automated CI + daily re-verify running scripts/review.sh
```

---

## For Judges (Rubric Map)

No wallet can be charged or credited without its own signature: `openEpoch()` requires an EIP-712 approval of the exact epoch from every debtor and creditor (`ParticipantSignatureMissing`). [Trust assumptions](docs/LIMITS.md)

| Criterion | What Clearline Demonstrates | Where in Code / App |
|---|---|---|
| **Track 2 HSP Fit** | The engine discovers all eight HSP tools. Settlement uses `get_chain_config`, `create_order`, `get_order`, and `prepare_payment`, then two human approvals before `finalize_payment` and `submit_payment` respectively. `query_payment` distinguishes `payment-safe` and `payment-finalized`. HSP moves the net obligation left after netting, while deposits cover 25% of each operator's maximum exposure. The firewall supports Permit2 and EIP-3009. | [`engine/src/hspClient.ts`](engine/src/hspClient.ts) · [`engine/src/settleRunner.ts`](engine/src/settleRunner.ts) · [`engine/src/firewall.ts`](engine/src/firewall.ts) |
| **Innovation** | Collateral-backed multilateral clearinghouse with Cover-1 3-tier default waterfall, pre-settlement SLA exclusion (`2` of `24` jobs struck before settlement), counterfactual CREATE2 deposit attribution, and post-default on-chain auto-throttling (`Cover1CapExceeded`). | [`contracts/src/ClearlineClearinghouse.sol`](contracts/src/ClearlineClearinghouse.sol) · [`contracts/src/ClearlineReceiverFactory.sol`](contracts/src/ClearlineReceiverFactory.sol) |
| **Technical Maturity** | **25/25** Foundry tests (**24,576** randomized stateful invariant calls + live Mainnet `177` fork on real USDT & USDC.e), **20/20** engine & doc-drift tests, browser-vs-engine parity check, 1,000-shuffle order-independence proof, anti-forgery & anti-omission receipts, and automated CI. | [`scripts/review.sh`](scripts/review.sh) · [`contracts/test/ClearlineInvariant.t.sol`](contracts/test/ClearlineInvariant.t.sol) · [`docs/REFUSALS.md`](docs/REFUSALS.md) |
| **Completeness & UX** | Zero-wallet live HTTPS Judge Console (`https://useclearline.duckdns.org`) with animated Gross → Tab → Net collapse, interactive **Join as 6th operator** (native browser ECDSA P-256 key), linear scale control (`$0.18` / `×10k` / `×1M`), expandable AI agent reports (`T01`–`T24`), Tab vs. Clearline default toggle, and live Chain `177` telemetry. | [Live HTTPS Console](https://useclearline.duckdns.org) · [`web/index.html`](web/index.html) · [`web/app.js`](web/app.js) |
| **Authenticity** | The console labels the simulated five-wallet mesh and HSP checkout, shows live Chain `177` data, and keeps the settlement amount at exactly `182000` raw units (`$0.1820`). | [`docs/LIMITS.md`](docs/LIMITS.md) · [`evidence/2026-11-28-live-desk/README.md`](evidence/2026-11-28-live-desk/README.md) |

---

## Product Tour

| 1. 30-Second Hero & Live Cyclic Clearing Graph | 2. Try to Break It: End-of-Day Tab vs. Clearline Default |
|---|---|
| ![Clearline Hero and Live Clearing Graph: 22 verified cyclic vendor calls collapsing from 44 HSP approvals to 2 and cutting money moved by 70.7%](docs/screenshots/console-hero-graph.png) | ![Clearline Default Playground: End-of-day tab mode vs Clearline mode with linear scale controls, 4 creditor payout bars, and shared safety fund drawdown](docs/screenshots/console-default-playground.png) |
| **3. Local Signing Firewall & 2-Step HSP Checkout** | **4. Live HashKey Chain 177 Telemetry & Verified Tests** |
| ![Clearline HSP Checkout: 6/6 local signing firewall checks, exact 182000 raw units never scaled, and 2-step human confirmation separating payment-safe from payment-finalized](docs/screenshots/console-hsp-checkout.png) | ![Clearline Verification: live HashKey Chain 177 block head, HSKSwap WHSK/USDT spot price, live 5-wallet audit output, and test results at capture](docs/screenshots/console-verification.png) |

<sub>Screenshots captured directly from the Clearline Judge Console running against live HashKey Chain Mainnet (177) RPC, Blockscout, and HSKSwap data. See [Verified Evidence & Status](#verified-evidence--status) for current test counts.</sub>

---

## Every Claim Maps to a Command

| Claim | Command (no keys required) | Expected output |
|---|---|---|
| Everything passes in one command | `./scripts/review.sh` | `ALL CHECKS PASSED`, exit `0` |
| 22 verified cyclic calls collapse `44 → 2` clicks and cut volume `70.7%` (`$0.6220 → $0.1820`), order-independently across 1,000 shuffles | `cd engine && npm run demo:epoch` | `44 -> 2` clicks, `182000` net, `epochRoot = 0xb1ede1cc...` |
| Signed ticket admission rejects an altered operator bill | `cd engine && npm test` | `✔ Per-operator ticket signature proves clearinghouse cannot forge or inflate any operator's bill` (`FORGED_TICKET_SIGNATURE`) |
| Browser Judge Console numbers & roots match the engine bit-for-bit | `node scripts/check_parity.mjs` | `All browser-vs-engine parity checks passed.` |
| Docs never drift from real test counts or refusal codes | `cd engine && node --test src/__tests__/docCounts.test.ts` | `2/2` pass (all 14 `RefusalCode`s + 19 Solidity errors covered in `docs/REFUSALS.md`) |
| Cover-1 default pays all 4 creditors `100%`, drops fund `$0.150 → $0.018`, keeps honest bonds untouched, and auto-throttles Round 2 | `forge test --root contracts --no-match-contract ClearlineMainnetForkTest -vv` | `23/23` pass (`17` unit/fuzz + `6` invariants × `4,096` = `24,576` calls) |
| HashKey Chain Mainnet (`177`) fork exercises USDT clearing and Cover-1 default, and checks USDC.e proxy code and decimals | `forge test --root contracts --match-contract ClearlineMainnetForkTest --fork-url https://mainnet.hsk.xyz -vv` | `2/2` pass against real `0xf1b5...9029` & `0x054e...8D0a` |
| 5 simulated vendor wallets read real live Chain `177` RPC, Blockscout ABI, and HSKSwap reserves | `cd engine && npm run live:desk` | Live block head, 21-fn Blockscout USDT ABI, `5/5` anti-omission checks passed |

---

## Four Empirical HashKey Chain & HSP Findings

Building Clearline directly against live HashKey Chain Mainnet (`177`) contracts and the official HSP Agentic Payment spec uncovered four concrete protocol pitfalls that Clearline handles explicitly:

1. **HashKey Mainnet `177` USDT uses Permit2, while USDC.e uses EIP-3009:** Live ABI inspection on Blockscout confirmed Mainnet USDT (`0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029`, `OptimismMintableERC20`) has no `transferWithAuthorization` selector and settles via Canonical Permit2 (`0x000000000022D473030F116dDEE9F6B43aC78BA3`), whereas bridged USDC.e (`0x054ed45810DbBAb8B27668922D110669c9D88D0a`) implements EIP-3009 (`"Bridged USDC"` v2). The engine suite exercises the local signing paths for both schemes. The fork suite exercises USDT settlement and checks that the USDC.e proxy has code and reports six decimals. [Engine tests](engine/src/__tests__/clearline.test.ts) · [Fork tests](contracts/test/ClearlineMainnetFork.t.sol)
2. **HSP EIP-712 payloads break naive `viem` `signTypedData` calls:** HSP returns hex-string `chainId` values and an explicit `EIP712Domain` entry inside `types`, causing strict `viem` signing to throw. `signHspEip712Payload()` normalizes `chainId` to `number`, strips `EIP712Domain` from `types`, signs, and runs a local `verifyTypedData()` self-check before ever calling `finalize_payment`.
3. **HSP quote expiry and order lookup can fail at different times (reproduced across 2 chains):** The quote expires after five minutes (`30043`). Across **three live HSP QA runs on two independent chains** — Ethereum Sepolia Epochs #1 & #2 (`11155111`) AND Base Sepolia Epoch #1 (`84532`, [`0x7b9eff...7625`](https://sepolia.basescan.org/tx/0x7b9eff4e3cbbf8f29725c274a8012f54d0a4155e28d8123b161acce0be8b7625)) — HSP attributed every payment to Clearline (`attribution_verified: true`) and reported `payment-safe`, then returned `30001` (~21 min) and `10003` (~30 min) even after on-chain consensus finalized the transfer. (The only non-Sepolia-L1 QA rail, `bsc-testnet` `97`, lists a fixed-supply private `BSCUSDT` at `0xBDec...3997` with no public faucet or DEX pool.) `settleRunner.ts` verifies consensus finality + canonical block hash + ERC-20 `Transfer` logs before prompting an explicit human recovery gate (`YES`). [Latest Sepolia receipt](evidence/live-settlement-receipt.json) · [Base Sepolia reproduction](evidence/base-sepolia/chain84532-epoch1-settlement.json)
4. **Mid-epoch shared safety fund rug-pull vector caught during invariant modeling:** Locking only the active debtors' withdrawals was insufficient—a non-participating member could withdraw their safety-fund share while an epoch was open, breaking Cover-1 solvency mid-flight. Clearline tracks global `openEpochCount` and enforces `DefaultFundLockedWhileEpochsOpen` across all fund withdrawals whenever any epoch is open, proven over 24,576 stateful invariant calls.

---

## One-Command Reproducibility

```bash
# Run the complete zero-key verification suite (engine + doc-guards + parity + Foundry + live Mainnet 177 fork)
cd engine && npm ci && cd ..
./scripts/review.sh

# Optional: run the Zero-Wallet Judge Console locally (Node 24+, zero installs in web/)
cd web && npm run serve
# Open http://127.0.0.1:4177
```

Inside the Console (or live at **[https://useclearline.duckdns.org](https://useclearline.duckdns.org)**):
1. Toggle **`Pay every call (22)` → `End-of-day tab (19)` → `Clearline net (1)`** to watch 22 verified cyclic calls (`24` attempted, `2` struck) collapse from **`44 → 2` HSP approval clicks** and cut settlement volume by **`70.7%`** (`$0.6220 → $0.1820`).
2. Click **`Join as 6th operator`** to generate a local WebCrypto ECDSA P-256 key, sign a live ticket into the graph, and trigger **`FORGED_TICKET_SIGNATURE`**.
3. Open **Try to break it** (**Scenario 1**) and flip **`[ End-of-day tab mode ]` vs. `[ Clearline mode ]`** (and test `×10,000` / `×1,000,000` linear scale projection): see the **4 creditor payouts (`100%`)** alongside the **Shared safety fund dropping `$0.1500 → $0.0180`** and Round 2 auto-throttling `$0.2000 → $0.0680`.
4. Complete **`Confirm #1`** and **`Confirm #2`** in **HSP checkout** to inspect the 6-check Local Signing Firewall at exact real units (`182000`) and the official §8 receipt (`payment-safe` vs. `payment-finalized`).

For full reviewer guidance (including which live-key scripts not to run during review), see [`AGENTS.md`](AGENTS.md) and [`.env.example`](.env.example).

---

## Verified Evidence & Status

| Check | Status | Details |
|---|---|---|
| Foundry Unit + Fuzz Tests | **PASS (17/17)** | `ClearlineClearinghouseTest` incl. participant approvals (missing signature, altered amounts, replay), creditor claims with a blocked creditor, duplicate-payment recovery, exact-receipt deposits, sole-shareholder reserve, 256-run Cover-1 fuzz, post-default Cover-1 auto-throttle, mid-epoch Default Fund lock, and `freezeSelf` exit |
| Foundry Stateful Invariants | **PASS (6/6)** | **24,576 calls** (`solvency`, `initialMarginConservation`, `honestMemberBondUntouched`, `activeNetDebitWithinMarginCap`, `maxNetDebitRespectsCover1Throttle`, `defaultFundAccountingAndEpochCount`) |
| Live HashKey Mainnet (`177`) Fork Test | **PASS (2/2)** | Real mainnet USDT (`0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029`) clearing and default waterfall, plus USDC.e (`0x054ed45810DbBAb8B27668922D110669c9D88D0a`) proxy code and six-decimal metadata |
| Clearing Engine & Doc Guards | **PASS (20/20)** | 18 protocol tests (consensus-finalized ERC-20 transfer recovery verification & re-run preservation, independent creditor claims and receipt preservation, live freshness rule for delivered blocks, epoch approval digest matching the contract, live on-chain epoch check before paying, resumable payment attempts, pinned Permit2 spender and EIP-712 schema, Canonical JSON, Merkle proofs, 1,000-shuffle order independence, ECDSA ticket signing & `FORGED_TICKET_SIGNATURE` at signed admission, `CONCURRENT_CAPACITY_CONFLICT`, `COVER1_POOL_UNDERFUNDED`, `TICKET_OMITTED_FROM_EPOCH`, EIP-3009 & Permit2 firewall, viem EIP-712 normalizer, invalid-ticket guards, §8 report, creditor reconciliation) + 2 automated doc-count & refusal-coverage guards |
| Browser-vs-Engine Parity | **PASS (9/9)** | [`scripts/check_parity.mjs`](scripts/check_parity.mjs) confirms `web/app.js` operators, 24 tickets, `epochRoot`, `excludedRoot`, `$0.2000` margin cap, and `182000` raw total match `engine/` bit-for-bit |
| Live 5-Wallet Chain `177` Audit | **PASS (live)** | [`evidence/2026-11-28-live-desk/README.md`](evidence/2026-11-28-live-desk/README.md) & [`evidence/live-desk-run.json`](evidence/live-desk-run.json) — live block `#30,764,375`, verified Blockscout USDT ABI (21 functions), live HSKSwap reserves, `T23`'s stale block and `T24`'s fake method both measured against live chain data, `5/5` anti-omission checks passed |
| HSP QA gateway access | **PASS (8/8 tools)** | From allowlisted egress `35.172.8.17`, `npm --prefix engine run probe:hsp` returned HTTP 200, discovered all eight tools, and fetched the live chain configuration. [Hosted health check](https://useclearline.duckdns.org/api/hsp-health) |
| HashKey Chain Mainnet (`177`) deployment | **Verified (Blockscout + Sourcify `exact_match`)** | Factory (`0x67F0...4611`, block `30882208`) and clearinghouse (`0x83D3...959b`, block `30882210`, USDT `0xf1b5...9029`) deployed on Chain `177` with identical bytecode to Sepolia and verified on both Blockscout and Sourcify. [Deployment evidence](evidence/deployments/chain177.json) · [Clearinghouse on Blockscout](https://hashkey.blockscout.com/address/0x83D3f2a855eBB9DfbF16C89D7b453f8D0fC0959b) · [Sourcify](https://repo.sourcify.dev/177/0x83D3f2a855eBB9DfbF16C89D7b453f8D0fC0959b) |
| Mainnet `177` Epoch #1 (real USDT happy path) | **PASS (4/4 creditors)** | All 5 operators posted `50000` deposit + `30000` safety fund + allowlists and signed Epoch #1 (`0xb6d3...0ab4`). Desk Broker transferred `182000` raw USDT to 0-byte CREATE2 receiver `0x18a8...9098`; `sweepDebtor()` (`0x601a...bcef`), `settleEpoch()` (`0x39bd...bb0f`), and 4 `claimFor()` txs reconciled 4/4 creditors `1:1` with Desk Broker's `50000` deposit intact. [Epoch #1 receipt](evidence/mainnet177/chain177-epoch1-happy.json) |
| Mainnet `177` Epoch #2 (live Cover-1 default) | **PASS (4/4 paid 100% on default)** | Reused existing deposits to open Epoch #2 (`0x45ef...346f`); Desk Broker skipped paying past deadline. [`liquidateDefault()`](https://hashkey.blockscout.com/tx/0xa9555290b9ac0b5b2aabdb8c23193309489c9cedc4939ba902c81a9d74bc985b) slashed Desk Broker's deposit `50000 → 0` (`frozen=true`, `defaultCount=1`), drew `132000` from the safety fund (`150000 → 18000`; honest shares `30000 → 4500`, honest deposits `50000` untouched), throttled Round 2 `maxNetDebitOf` `200000 → 68000`, and `settleEpoch()` + 4 `claimFor()` txs paid all 4 creditors **100%**. [Epoch #2 receipt](evidence/mainnet177/chain177-epoch2-default.json) |
| Ethereum Sepolia QA deployment | **Verified (`exact_match` on Sourcify)** | Factory (`0xCCEA...6D92`) and clearinghouse (`0x837f...BE4a`) deployed on chain `11155111`, verified as `exact_match` on Sourcify (creation & runtime bytecode). [Deployment evidence](evidence/deployments/chain11155111.json) · [Clearinghouse on Sourcify](https://repo.sourcify.dev/11155111/0x837fEbE8be788333048E42e142262b0dDC12BE4a) · [Factory on Sourcify](https://repo.sourcify.dev/11155111/0xCCEA757f47dffA82085b6517b9BEB06e29c26D92) |
| Ethereum Sepolia epoch #1 | **Opened** | All five operators signed the epoch. The contract records one debtor, four creditors, and a net obligation of `182000` raw USDC. [Epoch opening evidence](evidence/epochs/chain11155111-epoch1.json) |
| Ethereum Sepolia epoch #2 | **Opened** | Five operator signatures opened a second `182000` raw USDC obligation using the existing deposits and safety fund. [Epoch opening evidence](evidence/epochs/chain11155111-epoch2.json) |
| Sepolia epoch #1 payment and reconciliation | **PASS (4/4 creditors)** | HSP attributed the `182037`-raw-USDC payment to Clearline and reported `payment-safe`. An approved recovery swept the finalized Sepolia transfer and reconciled `182000` raw USDC. HSP's final status is unavailable. [Epoch #1 receipt](evidence/settlements/chain11155111-epoch1.json) |
| Sepolia epoch #2 payment and reconciliation | **PASS (4/4 creditors)** | The updated runner retained the attributed `payment-safe` response across the full polling window. Both HSP lookups ultimately returned `10003`. An approved recovery swept the finalized transfer and reconciled `182000` raw USDC. HSP's final status is unavailable. [Epoch #2 receipt](evidence/live-settlement-receipt.json) · [Payment transaction](https://sepolia.etherscan.io/tx/0x18534a70421d2c5a7066b71f08bca84d94574114852cbea2d14ebf242a50a5a3) |
| Base Sepolia (`84532`) cross-chain HSP QA check | **PASS (4/4 creditors · Sourcify `exact_match`)** | Deployed identical contracts ([`0xBAe4...cac6`](https://repo.sourcify.dev/84532/0xBAe42a71a523663C4e5B867D7937B1554Debcac6)) and ran live HSP QA (`CLEARLINE-EP1-1796127924563`, `attribution_verified: true`). Reproduced the identical `payment-safe → 30001/10003` gateway drop after Base Sepolia consensus finality (`66032620 >= 66030325`), then recovered end-to-end via `settleRunner.ts`'s built-in `[7/8 HUMAN RECOVERY GATE]` (`50000 → 50055` deposit intact). [Base Sepolia receipt](evidence/base-sepolia/chain84532-epoch1-settlement.json) · [Payment tx](https://sepolia.basescan.org/tx/0x7b9eff4e3cbbf8f29725c274a8012f54d0a4155e28d8123b161acce0be8b7625) |

The deployed QA route uses six-decimal USDC at `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` on Ethereum Sepolia (`HSP_NETWORK=sepolia`, `HSP_CHAIN_ID=11155111`, `HSP_COIN=USDC`, `HSP_PROTOCOL=eip3009`). The demo requires gas and `80000` raw USDC per operator for collateral, plus `182000` raw for Desk Broker's settlement and any fee shown in the HSP quote. HSP QA also advertises EIP-3009 USDC at `0x8FE3cB719Ee4410E236Cd6b72ab1fCDC06eF53c6` on HashKey Testnet (chain `133`). [Runner environment](.env.example)

---

## Limits, Refusals & Provenance

- **All refusal codes & Solidity errors:** [`docs/REFUSALS.md`](docs/REFUSALS.md)
- **Trust boundaries, outage behavior & honest limits:** [`docs/LIMITS.md`](docs/LIMITS.md)
- **Libraries & AI-written code:** Built solo during HSK Chain Horizon Hackathon · Seoul with AI coding assistants under the author's direction. Dependencies are kept minimal: Solidity `0.8.24` (zero external contract libraries; custom `SafeTransferLib`), `viem` for EIP-712 signing/verification and RPC calls in `engine/`, and zero runtime npm dependencies in `web/`.

## License

MIT — see [LICENSE](./LICENSE).
