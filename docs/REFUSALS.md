# Refusals & Enforcement Matrix

Clearline separates **AI research** from **money movement**: deterministic TypeScript code and Solidity contracts decide every admission, exclusion, quote check, and default liquidation. Every invalid action fails closed with a named machine-readable code.

Run all automated refusal tests locally with zero API keys:

```bash
./scripts/review.sh
```

## Engine & Firewall Refusal Codes (`engine/src/types.ts`)

| Code | What triggers it | Enforcement layer | Automated test |
|---|---|---|---|
| `INVALID_TICKET` | Zero/negative amount, self-payment (`payer == payee`), or duplicate ticket ID | `admission.ts` (`reserveAndAdmit`) | `clearline.test.ts` — Admission gate rejects zero/negative amounts, self-payments, and duplicate ticket IDs |
| `FORGED_TICKET_SIGNATURE` | Ticket ECDSA signature invalid, signed by another key, or amount inflated after signing | `ticketAuth.ts` + `admission.ts` (`reserveAndAdmitSigned`) + browser Operator #6 demo | `clearline.test.ts` — Per-operator ticket signature proves clearinghouse cannot forge or inflate any operator's bill |
| `MARGIN_CAP_EXCEEDED` | Projected worst-case net debit exceeds `4 × initialMargin` (`$0.2000` on `$0.0500` deposit); unverified inbound credits are never counted | `admission.ts` (`CapacityReservationLedger`) + browser Operator #6 cap | `clearline.test.ts` — Refusal #1 (`MARGIN_CAP_EXCEEDED`) & Refusal #2 (`COUNTERPARTY_NOT_ALLOWED`) |
| `COVER1_POOL_UNDERFUNDED` | Post-default Round 2 uncovered exposure exceeds remaining shared safety fund (`effectiveCap = min(4 × bond, bond + defaultFund)`) | `admission.ts` (`CapacityReservationLedger`) | `clearline.test.ts` — Post-default Cover-1 auto-throttle, concurrent capacity reservation, and anti-omission completeness proof |
| `CONCURRENT_CAPACITY_CONFLICT` | Two concurrent outbound tickets claim the same monotonic `debtorSeq` to double-book one deposit | `admission.ts` (`CapacityReservationLedger`) | `clearline.test.ts` — Post-default Cover-1 auto-throttle, concurrent capacity reservation, and anti-omission completeness proof |
| `COUNTERPARTY_NOT_ALLOWED` | Payer attempts to clear with a vendor not approved on their counterparty allowlist (Human Decision #2) | `admission.ts` (`CapacityReservationLedger`) | `clearline.test.ts` — Refusal #1 (`MARGIN_CAP_EXCEEDED`) & Refusal #2 (`COUNTERPARTY_NOT_ALLOWED`) |
| `OPERATOR_FROZEN` | Frozen operator (after default or `freezeSelf()`) attempts to admit a new ticket | `admission.ts` (`CapacityReservationLedger`) | `clearline.test.ts` — Refusal #1 & #2 + `ClearlineClearinghouse.t.sol` |
| `DISPUTED_TICKET_EXCLUDED` | Deliverable fails deterministic SLA verification (e.g. `T23` stale block >30s, `T24` hallucinated ABI method); struck before settlement and recorded in `excludedRoot` | `netting.ts` (`computeMultilateralNetting`) + `liveDesk.ts` | `clearline.test.ts` — Cyclic 5-wallet audit epoch hits exact 1:1 numbers |
| `TICKET_OMITTED_FROM_EPOCH` | Coordinator drops a previously accepted ticket (`AdmissionReceipt`) from the published `epochRoot` and `excludedRoot` | `firewall.ts` (`verifyEpochCompleteness`) | `clearline.test.ts` — Post-default Cover-1 auto-throttle, concurrent capacity reservation, and anti-omission completeness proof |
| `MERKLE_PROOF_MISMATCH` | Debtor's net-debit leaf proof does not verify against the published SHA-256 `epochRoot` | `firewall.ts` (`evaluateDebtorFirewall`) | `clearline.test.ts` — Debtor signing firewall accepts exact quote and refuses Merkle mismatch... |
| `CART_MANDATE_TAMPERED` | HSP quote swaps `pay_to` away from the CREATE2 deposit receiver, alters `payer`, inflates `token_total_raw`, or mismatches embedded EIP-3009 / Permit2 signed fields (`token`, `amount`, `spender`, `deadline`) | `firewall.ts` (`evaluateDebtorFirewall`) | `clearline.test.ts` — Debtor signing firewall + Permit2 Signing Firewall validates USDT on Chain 177 |
| `QUOTE_EXPIRED_30043` | HSP 5-minute quote lock elapsed (`quote_expires_at <= now`); runner aborts signature and re-quotes automatically | `firewall.ts` + `settleRunner.ts` (3-attempt `30043` loop) | `clearline.test.ts` — Debtor signing firewall accepts exact quote and refuses ... expired quote (30043) |
| `INSUFFICIENT_BALANCE` | Debtor's on-chain settlement token balance is lower than `token_total_raw` (`182000`) | `firewall.ts` (`evaluateDebtorFirewall`) | `clearline.test.ts` — Debtor signing firewall accepts exact quote and refuses ... low balance |
| `DEBTOR_DEFAULT_LIQUIDATED` | Debtor skips HSP settlement past `settlementDeadline`; triggers 3-tier waterfall (`$0.0500` bond + `$0.1320` shared safety fund -> 100% creditor payout) | `ClearlineClearinghouse.sol` (`liquidateDefault`) + console Playground | `ClearlineClearinghouse.t.sol` (`test_Cover1Default_CreditorsPaid100Percent`) + `ClearlineMainnetFork.t.sol` |

## On-Chain Solidity Custom Errors (`contracts/src/ClearlineClearinghouse.sol`)

| Custom Error | What it prevents on-chain | Test / Invariant |
|---|---|---|
| `ParticipantSignatureMissing` | The coordinator opening an epoch that any listed debtor or creditor did not sign (missing, altered amounts, or replayed approval) | `ClearlineClearinghouse.t.sol` (`test_approval_*`) |
| `SignatureCountMismatch` | Opening an epoch with fewer or more approvals than listed participants | `ClearlineClearinghouse.t.sol` (`test_approval_MissingCreditorSignatureRefused`) |
| `NothingToClaim` / `CreditorNotFound` | Collecting a payout twice, or for an address that is not a creditor of that epoch | `ClearlineClearinghouse.t.sol` (`test_claims_BlockedCreditorDoesNotBlockSettlement`) |
| `DebtorLegNotSettled` | Recovering receiver funds before the debtor's leg is settled or liquidated | `ClearlineClearinghouse.t.sol` (`test_recoverExcess_DuplicatePaymentReturnedToDebtor`) |
| `UnexpectedTransferAmount` / `TokenHasNoCode` | Crediting a deposit for more than actually arrived, or deploying against an address with no token code | `ClearlineClearinghouse.t.sol` (`test_deposit_ExactReceiptRequired`) |
| `MarginCapExceeded` | Opening an epoch where `activeNetDebit[debtor] + netDebit > initialMargin[debtor] * 4` (enforced across overlapping epochs) | `ClearlineClearinghouse.t.sol` + `invariant_activeNetDebitWithinMarginCap` |
| `Cover1CapExceeded` | Opening a post-default epoch whose uncovered exposure exceeds remaining `totalDefaultFund` | `ClearlineClearinghouse.t.sol` (`test_PostDefault_Cover1AutoThrottle`) + `invariant_maxNetDebitRespectsCover1Throttle` |
| `CounterpartyNotAllowed` | Clearing between a debtor and a creditor absent from `counterpartyAllowed[debtor][creditor]` | `ClearlineClearinghouse.t.sol` |
| `DefaultFundLockedWhileEpochsOpen` | Non-participating member withdrawing from the shared safety fund while any epoch is open (`openEpochCount > 0`) | `ClearlineClearinghouse.t.sol` + `invariant_defaultFundAccountingAndEpochCount` |
| `MemberHasOpenEpochs` | Member withdrawing their deposit while they have an unsettled open epoch | `ClearlineClearinghouse.t.sol` + `invariant_initialMarginConservation` |
| `MemberIsFrozen` | Defaulted or self-frozen wallet opening new epochs | `ClearlineClearinghouse.t.sol` (`test_FreezeSelf_BlocksNewEpochs`) |
| `ConservationViolated` | Opening a non-zero-sum epoch where `sum(debits) != sum(credits)` | `ClearlineClearinghouse.t.sol` + `invariant_solvency` |
| `UnsortedOrDuplicateAccount` | Duplicate debtor/creditor legs inflating payouts or double-counting exposure | `ClearlineClearinghouse.t.sol` |
| `InsufficientHSPDeposit` | Marking a debtor settled before the predicted CREATE2 receiver holds their exact net amount | `ClearlineClearinghouse.t.sol` + `ClearlineMainnetFork.t.sol` |
| `DeadlineNotReached` | Prematurely liquidating an honest debtor before `settlementDeadline` | `ClearlineClearinghouse.t.sol` |
| `EpochNotReady` / `EpochAlreadySettled` | Settling before every debtor is paid or defaulted, or settling the same epoch twice | `ClearlineClearinghouse.t.sol` + `ClearlineInvariant.t.sol` |
