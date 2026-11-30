# Limits, Trust Assumptions & Failure Modes

Clearline is built to make its guarantees—and the exact edges of those guarantees—auditable without reading between the lines.

## What Clearline Does (and Does Not) Prove Today

1. **Simulated 5-wallet operator mesh vs. independent production operators:**
   - The 5 demo wallets (`Desk Broker`, `AuditScan Labs`, `DepthSight Quant`, `ChainFeed Index`, `VeriCheck Compliance`) are operated by us to simulate independent vendors. The blockchain data those agents read from HashKey Chain Mainnet (`177`) RPC, Blockscout, and HSKSwap is real and live.
   - Signed admission verifies each ticket against its payer’s ECDSA key. The Judge Console’s **Join as 6th operator** demo lets a visitor sign a ticket and see an altered amount rejected with `FORGED_TICKET_SIGNATURE`.
   - Note on browser preview digest: adding Operator #6 in the browser computes a live SHA-256 preview digest over the modified ticket set; the canonical binary Merkle root (`epochRoot`) for the 5-wallet audit epoch is computed in `engine/src/canonical.ts`.

   - The two bad vendors are staged: ChainFeed deliberately serves a real block from about 10 minutes earlier for `T23`, and AuditScan's `T24` claims a method that does not exist. The detection is live: every run, VeriCheck measures `T23`'s lag against the live head and checks `T24` against the live ABI, together with `T01`–`T22`. If live data is missing or disagrees, the live desk reports `UNVERIFIED` or `CONTRADICTED` instead of a pass. The demo epoch's ticket set and amounts stay fixed.

2. **Live HSP QA evidence and Mainnet `177` fork scope:**
   - The engine computes the 182000-unit net obligation from 622000 valid units. The Chain 177 fork test uses that obligation to exercise USDT receiver funding, clearing and the default waterfall. The separate USDC.e test checks deployed proxy code and six decimals. [Fork tests](../contracts/test/ClearlineMainnetFork.t.sol)
   - HSP QA allowlisted the runner's static egress IP `35.172.8.17`. The hosted console's health endpoint confirmed HTTP 200 from `mcp-qa.hashkeymerchant.com`. The checkout replay and live receipt each have their own display. Live attribution requires `merchant_name: "Clearline"` and `attribution_verified: true`. [HSP health](https://useclearline.duckdns.org/api/hsp-health)
   - In two Sepolia epochs, HSP reported `payment-safe` and later returned lookup errors. Epoch #2 reproduced the behavior through 30 minutes of polling the same order. Both recoveries had operator approval and used independently verified Sepolia consensus finality. The receipts record all four payouts for each epoch. Both HSP `payment-finalized` timestamps remain unavailable. [Epoch #1 receipt](../evidence/settlements/chain11155111-epoch1.json) · [Epoch #2 receipt](../evidence/live-settlement-receipt.json)
   - Before signing and again before submitting, `hsp:settle` checks the live chain (chain id, deployed clearinghouse, both epoch roots, the debtor leg's amount and status). The deadline buffer (`MIN_SECONDS_BEFORE_DEADLINE`) applies only to new authorizations and submissions; resuming a known order or sweeping a funded receiver proceeds regardless.
   - A lock file permits one active attempt per chain, clearinghouse, epoch and debtor. The runner records `authorizing` before sending a signature to HSP. For an unfunded leg, an authorization that was never submitted becomes replaceable after on-chain expiry. For an unsubmitted EIP-3009 authorization, it can also resume after verifying the token's cancellation event for that payer and nonce in a finalized block. Once submission is attempted, retries query the recorded order even after signature expiry or an HSP error. Duplicate funds arriving after settlement are recoverable with `recoverExcess()`.
   - The runner binds the checkout flow and payment request returned by HSP. Before `submit_payment`, it checks the finalized mandate against the recorded quote and forwards the gateway's JSON unchanged. For Permit2, it checks the debtor's token allowance to the Permit2 contract before signing.
   - Each creditor's claim runs independently: a failed claim leaves that payout claimable on-chain, later creditors are still paid, and the receipt (saved per attempt in `evidence/settlements/`) records the failure. A later claims-only run keeps the original HSP proof.
   - **Permit2 (Chain 177 USDT):** the signed `PermitTransferFrom` message names a spender but not the recipient; the spender picks the recipient when it executes. The firewall pins the spender to HSP's relayer (`HSP_PERMIT2_SPENDER`, default `0x1aaA…15Ea`) and the exact EIP-712 schema, so the residual trust is in that HSP relayer. EIP-3009 (USDC.e) signs the recipient directly.
   - **Second human approval:** HSP's own flow sends the signed authorization to the gateway at `finalize_payment`, before the second confirmation. Gate #2 controls when Clearline calls `submit_payment`, but with EIP-3009 the gateway already holds a usable authorization until it expires. Clearline cannot change HSP's flow, so the first confirmation is the one that authorizes the amount and recipient.

3. **Cover-1 vs. catastrophic multi-member defaults (`> Cover-1`):**
   - The shared safety fund is sized for **Cover-1** (100% creditor payout when the largest single net debtor defaults: `$0.0500` bond + `$0.1320` fund = `$0.1820`).
   - If two or more large debtors default simultaneously in the same epoch and combined shortfalls exceed Tier 1 + Tier 2, **Tier 3 pro-rata loss allocation** activates automatically in `settleEpoch()` so every creditor receives the exact pro-rata share of available funds, while honest members' 25% deposits remain 100% untouched.
   - If the defaulter held the last safety-fund shares, the unowned remainder becomes a locked reserve (`reserveDefaultFund`): it still covers future defaults, but no one can withdraw it and new depositors don't buy into it.
   - After a Cover-1 default drains the shared safety fund (`$0.1500 → $0.0180`), `ClearlineClearinghouse.openEpoch()` and `maxNetDebitOf()` automatically throttle Round 2 max net debt (`$0.2000 → $0.0680`) until operators replenish the fund.

4. **Coordinator authority and availability**
   - The coordinator cannot charge or credit a wallet on its own: `openEpoch()` requires an EIP-712 approval of the exact epoch (every leg, roots, deadline, `epochId`) from every debtor and creditor, and refuses with `ParticipantSignatureMissing` otherwise. Approvals cannot be replayed, because they bind `epochId = nextEpochId`. [Epoch opening](../contracts/src/ClearlineClearinghouse.sol) · [`epochApproval.ts`](../engine/src/epochApproval.ts)
   - The contract does not derive the legs from tickets on-chain. Each participant's software recomputes its net position from the signed tickets before approving.
   - Availability trade-off: one participant refusing to sign blocks that epoch from opening on-chain, so a debtor can stall instead of paying. Resolving refusals on-chain (a challenge window or on-chain ticket proofs) is out of scope for this build.
   - If the coordinator goes offline permanently, open epochs still resolve permissionlessly via `sweepDebtor()`, `liquidateDefault()`, and `settleEpoch()`, and members can withdraw deposits once `openEpochCount == 0`. Permissionless decentralized epoch opening is out of scope for this hackathon build.
   - Safety-fund withdrawals wait until no epoch is open (`openEpochCount == 0`), so overlapping epochs delay them. The wait is bounded: once an epoch passes its `settlementDeadline`, anyone can liquidate the unpaid debtor and settle it, so no epoch can stay open past its deadline unless nobody calls those functions.

5. **Creditor payouts and stray payments:**
   - `settleEpoch()` allocates each creditor's payout and releases the epoch locks without transferring tokens; each payout is collected with permissionless `claimFor()` (the settlement runner calls it for all creditors) or the creditor's own `claimTo()` to another address. One creditor that cannot receive the token never blocks settlement or the others. Allocated payouts are reserved apart from deposits and the safety fund (`totalClaimable`).
   - A duplicate or late HSP payment to a receiver whose leg is already settled or liquidated is returned to that debtor with permissionless `recoverExcess()`.
   - Deposits credit exactly what arrived; fee-on-transfer tokens are refused.

6. **Production hardening not in this build:**
   - Safety-fund withdrawals wait for every open epoch to close, and epochs can overlap; production needs a maximum epoch duration and a withdrawal queue that stops new epochs from reusing funds reserved for exits.
   - Exact-amount checks cover deposits; production should also verify the actual token movement on sweeps, claims and refunds, and pin the supported settlement assets.
   - Dispute reasons must name the failed SLA rule, but the evidence behind a dispute is not signed or committed; production should require a verified dispute artifact and commit its digest in `excludedRoot`.
   - The five operators' epoch approvals are produced from keys we hold; independent operators would build them from their own signed tickets and receipts.

7. **Scale projections vs. real micro-scale receipts:**
   - The console's `×10,000` and `×1,000,000` toggle is a **linear arithmetic projection** illustrating how multilateral netting percentages and the `2 approvals per net debtor` property hold at institutional scale. Real settlement quotes (`#hsp-checkout`) and on-chain receipts always stay at exact micro-scale raw units (`182000` = `$0.1820`), never rounded or scaled.

---

## Dependencies & Outage Matrix

| Dependency | Used for | What happens if it is down or slow |
|---|---|---|
| **HashKey Chain Mainnet (`177`) RPC** (`https://mainnet.hsk.xyz`) | Live block head, gas price, USDT `totalSupply`, HSKSwap `slot0`, on-chain settlement/fork tests | Judge Console falls back to cached snapshot and marks pill `Offline Snapshot`; `scripts/review.sh` skips live fork test with a clear note while all offline engine & Foundry invariant tests still run and enforce refusals. |
| **HashKey Blockscout API** (`https://hashkey.blockscout.com/api/v2`) | Live contract verification status and 21-function USDT ABI lookup for `AuditScan Labs` / `VeriCheck` | Console displays `Verification unavailable` instead of fabricating a verified badge; local clearing math is unaffected. |
| **HSP MCP Server** (`mcp-qa.hashkeymerchant.com`) | 8-tool Agentic Payment flow (`create_order` → `prepare_payment` → `finalize_payment` → `submit_payment` → `query_payment`) | `probe:hsp` reports the upstream HTTP status and exits with an error if the gateway is unhealthy. After `30043`, `settleRunner.ts` can re-quote within its retry limit once there is no active authorization. The epoch deadline leaves time for relayer recovery before `liquidateDefault()` becomes callable. |
| **HSP `query_payment`** | Tracking `payment-safe` and `payment-finalized` | The runner saves status changes and gateway lookup errors for the recorded order. It tries the alternate lookup after `30001` or `10003` and logs progress at ten minutes. One run polls for up to `HSP_POLL_TIMEOUT_SECONDS` (default 30 minutes). A restart resumes the same order, and a saved HSP final status with a transaction hash survives a later sweep or claim failure. |
| **Caddy + AWS EC2 (`35.172.8.17` / `useclearline.duckdns.org`)** | Hosted HTTPS Judge Console + static egress IP for HSP allowlisting | If the hosted server or DuckDNS is unreachable, judges can run the exact same console locally in 1 command (`cd web && npm run serve`) with zero external dependencies. |
