# Clearline

**An AI vendor skipped its bill — and everyone still got paid.**

> **Clearline lets AI agents from different operators pay each other all day on HSP with 2 approval clicks instead of 48 — bad work is struck before money moves, and if an agent skips paying, everyone else still gets paid in full.**
>
> *Other Track 2 entries make one agent payment safe. Clearline makes a whole network of agent payments practical on HSP.*

Built for **HSK Chain Horizon Hackathon · Seoul (Track 2: Agent Payments & A2A Settlement on HSP)**.

---

## Why Clearline? (Stop Paying Every Call — And Don't Run an Unsecured Tab)

HSP's official Agentic Payment spec requires **2 explicit human confirmations per payment** (before signing and before broadcast) and has **no refund API**. When AI agents from different operators buy data, audits, and checks from one another, teams face three options:

| | Pay every call | End-of-day tab | **Clearline** |
|---|---|---|---|
| **Approval clicks** | 48 | 19 bilateral tabs (38 clicks) | **2** |
| **Money moved (valid work)** | `$0.6540` gross | `$0.6220` gross | **`$0.1820` (29.3% — cycles cancel out)** |
| **Bad work paid?** | Yes, irreversibly | Disputes are manual | **Struck automatically (~5% saved before money moves)** |
| **An agent skips paying** | n/a (paid up front) | Creditors lose `$0.1820` (0% recovered) | **Creditors paid 100% from bond + default fund** |

**Paying agents later is easy. Paying them later safely is Clearline.**

### Does Clearline bypass HSP's human-in-the-loop rule?
**No.** Clearline doesn't remove the human — it moves them to the **three decisions that matter**:
1. **How much risk:** the human approves the reusable performance bond, which is a hard on-chain cap on what the agent can owe (`MARGIN_CAP_EXCEEDED`).
2. **With whom:** the human approves the counterparty allowlist (`COUNTERPARTY_NOT_ALLOWED`).
3. **The final payment:** the human completes **both** official HSP confirmations (sign EIP-712 + `submit_payment`) on the single net settlement.

### Why lock `$0.40` (`$0.08` per wallet) to move `$0.18`?
**Bonds are posted once and reused every epoch**; gross settlement would need every payer pre-funded per call, every time. When HSP settles on time, the debtor's `$0.0500` bond stays untouched for Epoch #2, #3, and beyond — and because the `$0.0500` bond is strictly smaller than the `$0.1820` net debit, **HSP is genuinely required to move the settlement delta** at epoch close.

---

## Honest Setup & Live Data Disclosure

- **Simulated vendor mesh:** Our live demo uses **5 separate operator wallets, run by us to simulate independent vendors** (`Desk Broker`, `AuditScan Labs`, `DepthSight Quant`, `ChainFeed Index`, `VeriCheck Compliance`), with real cyclic vendor-to-vendor payments (e.g., AuditScan buys tx/ABI history from ChainFeed, DepthSight buys safety scores from AuditScan, Desk Broker receives SLA rebates back from vendors).
- **Real live chain data:** The data each agent reads (**HashKey Chain Mainnet `177` JSON-RPC**, **Blockscout**, and **HSKSwap `WHSK/USDT` `slot0`**) is real and live.
- **Exact 1:1 on-chain numbers:** Every metric in the console and demo matches exact 6-decimal ERC-20 raw units (`$0.6540` = `654000` attempted; `$0.0320` = `32000` disputed bad work struck pre-settlement; `$0.6220` = `622000` valid gross; `$0.1820` = `182000` net HSP payment; `$0.0500` = `50000` per-wallet bond; `$0.1500` = `150000` Cover-1 default fund).

---

## Architecture (2 Core Contracts + Clearing Engine + Zero-Wallet Console)

```text
clearline/
├── contracts/
│   ├── src/ClearlineClearinghouse.sol    # Reusable 25% bonds, counterparty allowlist, Cover-1 3-tier waterfall
│   ├── src/ClearlineReceiverFactory.sol  # Deterministic CREATE2 per-(epochId, debtor) HSP pay_to receiver
│   ├── test/ClearlineClearinghouse.t.sol # 8 unit + 256-run fuzz tests
│   ├── test/ClearlineInvariant.t.sol     # 4 stateful solvency invariants (16,384 randomized calls)
│   ├── test/ClearlineMainnetFork.t.sol   # Live HashKey Chain Mainnet (177) fork tests on real USDT & USDC.e
│   └── script/DeployClearline.s.sol      # Guarded deployment script
├── engine/
│   └── src/
│       ├── admission.ts                  # Pessimistic-debit / finalized-only-credit 25% margin gate + Cover-1 check
│       ├── canonical.ts                  # HSP Appendix canonical JSON + SHA-256 binary Merkle tree & proofs
│       ├── netting.ts                    # Order-independent multilateral netting + conservation check
│       ├── firewall.ts                   # Debtor local signing firewall (zero coordinator trust; 30043 expiry)
│       ├── hspClient.ts                  # Strict 8-tool Streamable HTTP HSP MCP client + §8 QA Report
│       ├── hskReader.ts                  # Live HashKey Chain Mainnet (177) RPC + Blockscout + HSKSwap reader
│       ├── desk.ts                       # 5-wallet cyclic due-diligence epoch generator (exact 1:1 numbers)
│       └── cli.ts                        # `demo:epoch` and `probe:hsp` CLI entrypoints
└── web/
    ├── index.html                        # Zero-wallet interactive Judge Console
    ├── styles.css                        # Crisp institutional clearing UI
    ├── app.js                            # Animated Gross→Net graph, HSP 2-step checkout, Tab vs Clearline default toggle
    └── server.ts                         # Zero-dependency Node 24 server wiring live engine & chain APIs
```

### Technical Safety Mechanisms (Under the Hood)
1. **Cover-1 Default Sizing & 3-Tier Waterfall (`ClearlineClearinghouse.sol`):**
   - Each member's `activeNetDebit <= 4 × initialMargin` (checked across concurrent overlapping epochs).
   - **Tier 1:** Slash 100% of defaulter's Initial Margin bond (`$0.0500`), forfeit their Default Fund shares first, increment `defaultCount`, emit `DebtorDefaulted`, and freeze their wallet.
   - **Tier 2:** Draw remaining shortfall (`$0.1320`) from the Cover-1 Mutualized Default Fund (`$0.1500` pool across 5 wallets) -> **100% of creditors paid in full**, `$0.0180` reserve left, honest members' Initial Margin bonds **never touched**.
   - **Tier 3:** Catastrophic multi-debtor defaults (`> Cover-1`) allocate loss cleanly pro-rata at `settleEpoch()` with `defaultFundEpoch` wipeout isolation so stale shares can never dilute fresh depositors.
2. **Counterfactual CREATE2 HSP Deposit Attribution (`ClearlineReceiverFactory.sol`):**
   - Each `(clearinghouse, epochId, debtor, token)` maps to a deterministic `pay_to = CREATE2(factory, salt)` address.
   - HSP's gasless relayer transfers exact `token_total_raw` straight to `pay_to` with zero calldata hook; anyone can permissionlessly call `sweepDebtor()` and `settleEpoch()`.
3. **Order-Independent Netting & Local Signing Firewall (`engine/src/`):**
   - Any permutation of the 24 signed obligation tickets yields the bit-for-bit identical net vector and SHA-256 `epochRoot` (verified across 1,000 random shuffles).
   - Every debtor Payment Agent independently recomputes its own net debit, verifies its Merkle proof against `epochRoot`, verifies `pay_to`, `payer`, exact unrounded `token_total_raw`, and quote lock expiry (`30043`) before presenting the EIP-712 prompt.

---

## 60-Second Judge Walkthrough (Zero Wallet Required)

```bash
# 1. Start the interactive Zero-Wallet Judge Console (Node 24+, zero npm installs required)
cd clearline/web
npm run serve
# Open http://127.0.0.1:4177
```

Inside the Console:
1. Toggle **`Pay Every Call (24)` → `End-of-Day Tab (19)` → `Clearline Net (1)`** to watch 24 cyclic calls collapse into 1 HSP net leg (`48 → 2` clicks, `29.3%` moved, `~5%` bad work struck).
2. Click **`Confirm #1: Sign EIP-712 Mandate`** and **`Confirm #2: Submit to HSP Relayer`** to inspect the 6-check Local Signing Firewall and the official §8 QA Report (`payment-safe` strictly separated from `payment-finalized`).
3. Scroll to **Default & Attacks** and flip the **`[ End-of-Day Tab Mode ]` vs. `[ Clearline Mode ]`** toggle on Scenario 4: same rogue agent, same skipped `$0.1820` bill — Tab Mode leaves creditors short `$0.1820` (`0%`), while Clearline Mode pays all 4 creditors **100%** via Tier 1 bond slash + Tier 2 Cover-1 Default Fund.

---

## Reproducing All Automated Tests

### 1. Clearing Engine & Signing Firewall (Node 24+, zero dependencies)
```bash
cd clearline/engine
npm test
npm run demo:epoch
```

### 2. Smart Contracts: Unit, Fuzz, Stateful Invariants & Live HashKey Mainnet `177` Fork
```bash
# Unit (8), 256-run fuzz, and 4 stateful solvency invariants (16,384 randomized calls)
forge test --root clearline/contracts -vv

# Live HashKey Chain Mainnet (177) fork against REAL USDT (0xf1b5...) and USDC.e (0x054e...)
forge test --root clearline/contracts --match-contract ClearlineMainnetForkTest --fork-url https://mainnet.hsk.xyz -vv
```

### 3. Live HSP QA MCP Probe (requires allowlisted egress IP)
```bash
cd clearline/engine
npm run probe:hsp
```

---

## Verified Evidence & Status

| Check | Status | Details |
|---|---|---|
| Foundry Unit + Fuzz Tests | **PASS (8/8)** | `ClearlineClearinghouseTest` incl. 256-run Cover-1 waterfall fuzz |
| Foundry Stateful Invariants | **PASS (4/4)** | 16,384 calls (`invariant_solvency`, `invariant_initialMarginConservation`, `invariant_honestMemberBondUntouched`, `invariant_activeNetDebitWithinMarginCap`) |
| Live HashKey Mainnet (`177`) Fork Test | **PASS (2/2)** | Real mainnet USDT (`0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029`) clearing + default waterfall + real USDC.e (`0x054ed45810DbBAb8B27668922D110669c9D88D0a`) |
| Clearing Engine & Firewall Tests | **PASS (6/6)** | Canonical JSON, Merkle proof, 1,000-shuffle order independence, 4 refusals, §8 QA Report |
| Live HSP QA MCP Settlement | **Pending IP allowlist** | Row 20 submitted to official HSP QA Access Request sheet; live `probe:hsp` + QA/Mainnet `177` deployments next |

---

## License

MIT — see [LICENSE](./LICENSE).
