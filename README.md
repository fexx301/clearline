<p>
  <img src="./web/assets/clearline-logo.svg" alt="Clearline" height="44" />
</p>

# Clearline

**An AI vendor skipped its bill — and everyone still got paid.**

> **Clearline lets AI agents run tabs with each other all day and settle once through HSP. If one doesn't pay, its deposit covers the others.**

*Clearline isn't an AI feature; it's the payment rail AI agents need. Agents buy from each other thousands of times a day, and no human can approve every one of those HSP payments.*

Built for **HSK Chain Horizon Hackathon · Seoul (Track 2: Agent Payments & A2A Settlement on HSP)**.

---

## Paying Agents Later Is Easy. Paying Them Later Safely Is Clearline.

HSP requires **2 explicit human confirmations per payment** (sign + submit) and has **no refund API**. Across a 24-job cyclic due-diligence workflow, **2 bad jobs (`$0.0320`) fail verification** and **22 jobs (`$0.6220`) pass**. With the same quality check on both sides, paying those 22 verified jobs individually takes **44 approvals**. Clearline takes **2** (1 net debtor) and reduces settlement volume by **70.7%** (`$0.6220 → $0.1820`):

| | Pay every call | End-of-day tab | **Clearline** |
|---|---|---|---|
| **Approval clicks (verified jobs)** | 44 | 19 tabs (`38` clicks) | **2** |
| **Money moved** | `$0.6220` | `$0.6220` | **`$0.1820` (cycles cancel)** |
| **Bad work paid?** | Only if paid before check | Disputes handled manually | **Excluded before settlement (2 of 24 jobs)** |
| **A debtor skips paying** | n/a (paid up front) | Creditors lose `$0.1820` | **Creditors paid in full; deposit (`$0.050`) + shared safety fund (`$0.132`) cover shortfall** |

**Why approvals scale:** approvals stay at **2 per net debtor** however many jobs run, while paying every call costs **2 approvals per job**. Netting percentages scale linearly (`$0.182 → $1,820 → $182,000`; actual on-chain receipts remain at real micro-scale `$0.1820`).

### Plain-English Glossary (Mapped to Technical Implementation)
- **Deposit** *(25% initial margin bond)*: `$0.0500` posted once per wallet and reused every epoch; caps net debt at `4×` (`$0.2000`).
- **Shared safety fund** *(Cover-1 mutualized default fund)*: `5 × $0.0300 = $0.1500` pool across all operators. On a `$0.1820` default, creditors are paid `100%`, pool contributors absorb the `$0.1320` loss (`$0.1500 → $0.0180`; honest shares `$0.0300 → $0.0045` while deposits stay untouched), and Round 2 automatically throttles max net debt `$0.2000 → $0.0680` (`Cover1CapExceeded`) until replenished.
- **Tamper-proof receipt of the day's bills** *(SHA-256 `epochRoot`)*: order-independent Merkle root over all valid tickets and net balances.
- **HSP payment receipt** *(official §8 format)*: strictly separates `payment-safe` from `payment-finalized`.
- **Independent operator proof (Try it live):** Click **"Join as 6th operator"** in the Judge Console (`http://35.172.8.17`) to generate a non-extractable ECDSA key in your own browser, sign a ticket directly into the live netting graph and receipt, and watch **`FORGED_TICKET_SIGNATURE`** reject the clearinghouse if it tries to alter your bill.

### Does Clearline bypass HSP's human-in-the-loop rule?
**No.** Clearline doesn't remove the human — it moves them to the **three decisions that matter**:
1. **How much risk:** the human approves the reusable performance bond, which is a hard on-chain cap on what the agent can owe (`MARGIN_CAP_EXCEEDED`).
2. **With whom:** the human approves the counterparty allowlist (`COUNTERPARTY_NOT_ALLOWED`).
3. **The final payment:** the human completes **both** official HSP confirmations (sign EIP-712 + `submit_payment`) on the single net settlement.

### Peak Working Capital vs. Settlement Volume (Kept Distinct)
- **Settlement volume reduction:** `$0.6220 → $0.1820` is a **70.7% reduction in settlement volume** driven by cyclic netting across the 5 wallets.
- **Peak working capital (separate measurement):** `$0.4000` is posted up front across all 5 wallets (`5 × $0.0500` reusable Initial Margin bonds = `$0.2500`, plus `5 × $0.0300` shared Cover-1 Default Fund = `$0.1500`). Bonds are posted once and reused every epoch; when HSP settles on time, the debtor's `$0.0500` bond stays untouched for Epoch #2+. And because `$0.0500 < $0.1820`, **HSP is genuinely required to move the net settlement delta** at epoch close.

### Who Bears the Loss on Default — And What Happens in Round 2?
When Desk Broker skips its `$0.1820` HSP settlement:
1. **Creditors receive 100% of their invoices:** AuditScan `+$0.0660`, DepthSight `+$0.0580`, ChainFeed `+$0.0350`, VeriCheck `+$0.0230`.
2. **Who absorbs the shortfall:** Desk Broker's `$0.0500` bond is slashed 100% (plus its `$0.0300` default fund share is forfeited and its wallet is frozen), and the shared Default Fund pays the remaining `$0.1320` — **dropping the fund balance from `$0.1500 → $0.0180`**. Each honest pool contributor's fund share drops from `$0.0300 → $0.0045` (absorbing the mutualized pool loss), while their `$0.0500` Initial Margin bonds remain **100% untouched**.
3. **Automatic Round 2 Exposure Throttle (`Cover1CapExceeded`):** With only `$0.0180` left in the Default Fund, `ClearlineClearinghouse.openEpoch()` and `maxNetDebitOf()` **automatically throttle** every remaining member's max net debit from `$0.2000` down to **`$0.0680`** (`$0.0500` bond + `$0.0180` remaining fund) — refusing larger exposure on-chain until operators replenish the fund back to `$0.1500`.

---

## Honest Setup, Live Data & Current Status

- **Simulated vendor mesh:** Our demo uses **5 separate operator wallets, run by us to simulate independent vendors** (`Desk Broker`, `AuditScan Labs`, `DepthSight Quant`, `ChainFeed Index`, `VeriCheck Compliance`) with genuine cyclic vendor-to-vendor purchases (AuditScan buys data from ChainFeed, ChainFeed buys liquidity snapshots from DepthSight, DepthSight buys safety scores from AuditScan, Desk Broker receives SLA rebates).
- **Real live chain data:** The data each agent reads (**HashKey Chain Mainnet `177` JSON-RPC**, **Blockscout**, and **HSKSwap `WHSK/USDT` `slot0`**) is real and live.
- **Receipt status (explicit tense):** All settlement figures are engineered 1:1 to exact 6-decimal raw units (`654000` attempted, `32000` struck, `622000` valid, `182000` net) and are **verified today on a live HashKey Chain Mainnet (`177`) fork**. Live HSP QA receipts (`merchant_name: "Clearline"`, `attribution_verified: true`) and live Mainnet `177` deployment tx hashes **will be embedded here as soon as HSP QA IP allowlisting clears and our end-to-end probe completes**.

---

## Architecture (2 Core Contracts + Clearing Engine + Zero-Wallet Console)

```text
clearline/
├── contracts/
│   ├── src/ClearlineClearinghouse.sol    # Reusable 25% bonds, allowlist, Cover-1 auto-throttle, 3-tier waterfall
│   ├── src/ClearlineReceiverFactory.sol  # Deterministic CREATE2 per-(epochId, debtor) HSP pay_to receiver
│   ├── test/ClearlineClearinghouse.t.sol # 9 unit + 256-run fuzz tests (incl. post-default auto-throttle)
│   ├── test/ClearlineInvariant.t.sol     # 5 stateful solvency invariants (20,480 randomized calls)
│   ├── test/ClearlineMainnetFork.t.sol   # Live HashKey Chain Mainnet (177) fork tests on real USDT & USDC.e
│   └── script/DeployClearline.s.sol      # Guarded deployment script
├── engine/
│   └── src/
│       ├── admission.ts                  # Serialized CapacityReservationLedger (monotonic debtorSeq), Cover-1 auto-throttle
│       ├── canonical.ts                  # HSP Appendix canonical JSON + SHA-256 binary Merkle tree & proofs
│       ├── netting.ts                    # Order-independent multilateral netting + conservation check
│       ├── firewall.ts                   # Debtor signing firewall + participant verifyEpochCompleteness() anti-omission check
│       ├── hspClient.ts                  # Strict 8-tool Streamable HTTP HSP MCP client + §8 QA Report
│       ├── hskReader.ts                  # Live HashKey Chain Mainnet (177) RPC + Blockscout + HSKSwap reader
│       ├── liveDesk.ts                   # Live 5-wallet audit runner against real Chain 177 RPC/Blockscout/HSKSwap
│       ├── settleRunner.ts               # End-to-end live HSP 8-tool payment + CREATE2 sweep + creditor reconciliation
│       ├── desk.ts                       # 5-wallet cyclic due-diligence epoch generator (exact 1:1 raw units)
│       └── cli.ts                        # `demo:epoch`, `live:desk`, `probe:hsp`, and `hsp:settle` CLI entrypoints
└── web/
    ├── index.html                        # Zero-wallet interactive Judge Console
    ├── styles.css                        # Crisp institutional clearing UI
    ├── app.js                            # Gross→Net graph, HSP 2-step checkout, Tab vs Clearline default & drawdown meter
    └── server.ts                         # Zero-dependency Node 24 server wiring live engine & chain APIs
```

### Integrity Rules Under Real Use
1. **Concurrent Capacity Reservation (`CONCURRENT_CAPACITY_CONFLICT`):** `CapacityReservationLedger` enforces a strict per-debtor monotonic sequence (`debtorSeq`) and pessimistic debit reservations. Two concurrent tickets racing for the same debtor's margin cannot both commit — the second fails deterministically.
2. **Anti-Omission Completeness Proof (`TICKET_OMITTED_FROM_EPOCH`):** Every accepted ticket emits a hash-chained `AdmissionReceipt` held by **both payer and payee**. At epoch close, both debtors and creditors run `verifyEpochCompleteness()` to verify every accepted receipt is either included in `epochRoot` or carries a deterministic SLA dispute reason in `excludedRoot`. A coordinator silently dropping a valid invoice is caught immediately before settlement.
3. **Post-Default Cover-1 Auto-Throttle (`Cover1CapExceeded` / `COVER1_POOL_UNDERFUNDED`):** Enforced both in `ClearlineClearinghouse.sol` (`openEpoch`, `maxNetDebitOf`) and in the engine (`CapacityReservationLedger`): `effectiveCap = min(4 * initialMargin, initialMargin + totalDefaultFund)`.
4. **Counterfactual CREATE2 HSP Attribution (`ClearlineReceiverFactory.sol`):** Each `(clearinghouse, epochId, debtor, token)` maps to a deterministic `pay_to = CREATE2(factory, salt)` address so HSP's raw transfer requires zero calldata hook for permissionless `sweepDebtor()` and `settleEpoch()`.

---

## 60-Second Judge Walkthrough (Zero Wallet Required)

```bash
# Start the interactive Zero-Wallet Judge Console (Node 24+, zero npm installs required)
cd clearline/web
npm run serve
# Open http://127.0.0.1:4177
```

Inside the Console:
1. Toggle **`Pay Every Call (24)` → `End-of-Day Tab (19)` → `Clearline Net (1)`** to watch 22 verified cyclic calls (`24` attempted, `2` struck) collapse from **`44 → 2` HSP approval clicks** and cut settlement volume by **`70.7%`** (`$0.6220 → $0.1820`).
2. Click **`Confirm #1: Sign EIP-712 Mandate`** and **`Confirm #2: Submit to HSP Relayer`** to inspect the 6-check Local Signing Firewall and the official §8 QA Report (`payment-safe` strictly separated from `payment-finalized`).
3. Scroll to **Default & Attacks** and flip the **`[ End-of-Day Tab Mode ]` vs. `[ Clearline Mode ]`** toggle on Scenario 4: see the **4 creditor payouts (`100%`)** alongside the **Default Fund dropping `$0.1500 → $0.0180`** and Round 2 auto-throttling `$0.2000 → $0.0680`.

---

## Reproducing All Automated Tests

```bash
# 1. Clearing engine, serialized reservations, anti-omission, firewall & reconciliation tests (8/8)
cd clearline/engine && npm ci && npm test && npm run demo:epoch

# 2. Live 5-wallet due-diligence audit against real HashKey Chain Mainnet (177) RPC, Blockscout & HSKSwap
cd clearline/engine && npm run live:desk -- --persist

# 3. Foundry unit (9), 256-run fuzz, and 5 stateful solvency invariants (20,480 calls)
forge test --root clearline/contracts -vv

# 4. Live HashKey Chain Mainnet (177) fork against REAL USDT (0xf1b5...) and USDC.e (0x054e...)
forge test --root clearline/contracts --match-contract ClearlineMainnetForkTest --fork-url https://mainnet.hsk.xyz -vv

# 5. Day-1 Live HSP QA probe & end-to-end settlement + CREATE2 sweep + creditor reconciliation (once IP allowlisted)
cd clearline/engine && npm run probe:hsp
# Then with SETTLEMENT_RPC_URL, CLEARINGHOUSE_ADDRESS, DEBTOR_PRIVATE_KEY:
# npm run hsp:settle
```

---

## Verified Evidence & Status

| Check | Status | Details |
|---|---|---|
| Foundry Unit + Fuzz Tests | **PASS (10/10)** | `ClearlineClearinghouseTest` incl. 256-run Cover-1 fuzz, post-default Cover-1 auto-throttle, mid-epoch Default Fund lock, and `freezeSelf` exit |
| Foundry Stateful Invariants | **PASS (6/6)** | **24,576 calls** (`solvency`, `initialMarginConservation`, `honestMemberBondUntouched`, `activeNetDebitWithinMarginCap`, `maxNetDebitRespectsCover1Throttle`, `defaultFundAccountingAndEpochCount`) |
| Live HashKey Mainnet (`177`) Fork Test | **PASS (2/2)** | Real mainnet USDT (`0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029`) clearing + default waterfall + real USDC.e (`0x054ed45810DbBAb8B27668922D110669c9D88D0a`) |
| Clearing Engine & Integrity Tests | **PASS (12/12)** | Canonical JSON, Merkle proofs, 1,000-shuffle order independence, per-operator ECDSA ticket signing & `FORGED_TICKET_SIGNATURE` refusal, `CONCURRENT_CAPACITY_CONFLICT`, `COVER1_POOL_UNDERFUNDED`, `TICKET_OMITTED_FROM_EPOCH`, EIP-3009 & Permit2 firewall, viem EIP-712 signing & verification, invalid-ticket guards, §8 QA Report, creditor balance reconciliation |
| Live 5-Wallet Chain `177` Audit | **PASS (live)** | [evidence/live-desk-run.json](./evidence/live-desk-run.json) — live block `#30,751,362`, verified Blockscout USDT ABI (21 functions), live HSKSwap `WHSK/USDT` pool reserves, real `T23`/`T24` SLA checks, 5/5 anti-omission checks passed |
| Live HSP QA Payment + Sweep + Reconcile | **Pending IP allowlist (`35.172.8.17`)** | `settleRunner.ts` armed on `35.172.8.17`; awaiting HSP QA Cloudflare allowlist for Row 20 (`35.172.8.17`) |

---

## License

MIT — see [LICENSE](./LICENSE).
