import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, encodeEventTopics, parseAbi, recoverAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  CapacityReservationLedger,
  admitObligationTicket,
  checkCover1Sizing,
  computeMarginSnapshot,
} from "../admission.ts";
import { buildMerkleTree, canonicalJSON, getMerkleProof, verifyMerkleProof } from "../canonical.ts";
import { buildCyclicAuditEpoch, buildSimulatedOperators } from "../desk.ts";
import { verifyBeforeHspSigning, verifyEpochCompleteness } from "../firewall.ts";
import { buildMockPreparePaymentReply, formatHspQaReport } from "../hspClient.ts";
import { pollHspPayment, recordedHspFinality, type HspPaymentTracking } from "../hspPolling.ts";
import { computeMultilateralNetting } from "../netting.ts";
import {
  buildSubmitPaymentArgs,
  collectClaims,
  findRecoverableHspContext,
  matchesFinalizedCancellation,
  mergeSettlementReceipt,
  reconcileCreditorDeltas,
  signHspEip712Payload,
  verifyFinalizedTransferToReceiver,
  type FinalizedTransferReader,
  type LiveSettlementEvidence,
} from "../settleRunner.ts";
import { signObligationTicket, verifyObligationTicketSignature } from "../ticketAuth.ts";
import { collectEpochApprovals, epochApprovalDigest, type EpochApprovalParams } from "../epochApproval.ts";
import { verifyOnChainEpoch, type EpochReader } from "../onChainEpoch.ts";
import { judgeFreshness } from "../liveDesk.ts";
import { PaymentAttemptStore, attemptKey, planPayment } from "../paymentAttempts.ts";
import type { HspPreparePaymentReply } from "../types.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HexAddress, ObligationTicket } from "../types.ts";

test("canonicalJSON matches HSP Appendix sorting rules", () => {
  const out = canonicalJSON({ b: 2, a: 1, nested: { z: "last", m: "middle" } });
  assert.equal(out, '{"a":1,"b":2,"nested":{"m":"middle","z":"last"}}');
});

test("Merkle tree builds and verifies proofs cleanly, rejects tampered leaf", () => {
  const leaves = ["0x" + "11".repeat(32), "0x" + "22".repeat(32), "0x" + "33".repeat(32)] as const;
  const { root } = buildMerkleTree([...leaves]);
  for (let i = 0; i < leaves.length; i++) {
    const proof = getMerkleProof([...leaves], i);
    assert.equal(proof.root, root);
    assert.equal(verifyMerkleProof(proof), true);
  }
  const bad = getMerkleProof([...leaves], 0);
  bad.leafHash = ("0x" + "ff".repeat(32)) as `0x${string}`;
  assert.equal(verifyMerkleProof(bad), false);
});

test("Cyclic 5-wallet audit epoch hits exact 1:1 numbers, Cover-1 sizing, and 1000-shuffle order-independence", () => {
  const epoch = buildCyclicAuditEpoch(1, 1_800_000_000);
  assert.equal(epoch.netting.attemptedCount, 24);
  assert.equal(epoch.netting.attemptedGrossRaw, 654_000n);
  assert.equal(epoch.netting.disputedCount, 2);
  assert.equal(epoch.netting.disputedGrossRaw, 32_000n);
  assert.equal(epoch.netting.validCount, 22);
  assert.equal(epoch.netting.validGrossRaw, 622_000n);
  assert.equal(epoch.netting.debtors.length, 1);
  assert.equal(epoch.netting.netVolumeRaw, 182_000n);
  assert.equal(epoch.netting.verifiedGrossConfirmationClicks, 44);
  assert.equal(epoch.netting.grossConfirmationClicks, 48);
  assert.equal(epoch.netting.clearlineConfirmationClicks, 2);
  assert.equal(epoch.netting.settlementVolumeReductionPct, 70.74);
  assert.equal(epoch.cover1.totalDefaultFundRaw, 150_000n);
  assert.equal(epoch.cover1.largestSingleUncoveredCapRaw, 150_000n);
  assert.equal(epoch.cover1.peakWorkingCapitalRaw, 400_000n);
  assert.equal(epoch.cover1.cover1Satisfied, true);
  assert.equal(epoch.receipts.length, 24);
  assert.ok(epoch.endOfDayTabPairs > 10, "cyclic mesh must have many bilateral pairs so netting beats batching");

  // 1,000 random shuffles must yield the bit-for-bit identical epochRoot & excludedRoot
  const refRoot = epoch.netting.epochRoot;
  const refExcluded = epoch.netting.excludedRoot;
  for (let run = 0; run < 1000; run++) {
    const copy = epoch.tickets.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    const { result } = computeMultilateralNetting(1, copy);
    assert.equal(result.epochRoot, refRoot);
    assert.equal(result.excludedRoot, refExcluded);
    assert.equal(result.netVolumeRaw, 182_000n);
  }
});

test("Refusal #1 (MARGIN_CAP_EXCEEDED) & Refusal #2 (COUNTERPARTY_NOT_ALLOWED) & pessimistic-debit theorem", () => {
  const ops = buildSimulatedOperators();
  const byAddr = new Map(ops.map((o) => [o.address.toLowerCase(), o]));
  const desk = ops[0];
  const audit = ops[1];

  // Unverified PENDING inflow MUST NOT let desk exceed its 4x bond cap ($0.2000)!
  const pendingInflow: ObligationTicket = {
    id: "IN1",
    epochId: 1,
    payer: audit.address,
    payee: desk.address,
    amountRaw: 100_000n,
    nonce: 1,
    slaHash: ("0x" + "01".repeat(32)) as `0x${string}`,
    taskSummary: "pending inflow",
    expiryUnix: 1_800_003_600,
    status: "PENDING",
  };
  const oversizeOutflow: ObligationTicket = {
    id: "OUT1",
    epochId: 1,
    payer: desk.address,
    payee: audit.address,
    amountRaw: 200_001n, // > 4 * 50_000
    nonce: 2,
    slaHash: ("0x" + "02".repeat(32)) as `0x${string}`,
    taskSummary: "oversize outflow",
    expiryUnix: 1_800_003_600,
    status: "PENDING",
  };
  const v1 = admitObligationTicket(oversizeOutflow, byAddr, [pendingInflow]);
  assert.equal(v1.ok, false);
  if (!v1.ok) assert.equal(v1.code, "MARGIN_CAP_EXCEEDED");

  // Once inflow is FINALIZED, intraday capacity recycles cleanly!
  const finalizedInflow: ObligationTicket = { ...pendingInflow, status: "FINALIZED" };
  const snap = computeMarginSnapshot(desk, [finalizedInflow]);
  assert.equal(snap.finalizedInflowsRaw, 100_000n);
  const v2 = admitObligationTicket(oversizeOutflow, byAddr, [finalizedInflow]);
  assert.equal(v2.ok, true);

  // Revoking counterparty triggers COUNTERPARTY_NOT_ALLOWED
  desk.allowedCounterparties = desk.allowedCounterparties.filter((a) => a !== audit.address);
  const v3 = admitObligationTicket({ ...oversizeOutflow, amountRaw: 10_000n }, byAddr, []);
  assert.equal(v3.ok, false);
  if (!v3.ok) assert.equal(v3.code, "COUNTERPARTY_NOT_ALLOWED");
});

test("Debtor signing firewall accepts exact quote and refuses Merkle mismatch, pay_to swap, amount inflation, expired quote (30043), and low balance", () => {
  const epoch = buildCyclicAuditEpoch(1, 1_800_000_000);
  const debtor = epoch.netting.debtors[0];
  const proof = epoch.debtorProofs.get(debtor.account.toLowerCase())!;
  const receiver = "0x9999999999999999999999999999999999999999" as HexAddress;
  const usdc = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as HexAddress;
  const nowUnix = Math.floor(Date.now() / 1000);

  const baseReply = buildMockPreparePaymentReply({
    paymentRequestId: "PR-EP1",
    payTo: receiver,
    payer: debtor.account,
    chainId: 84532,
    tokenAddress: usdc,
    tokenTotalRaw: debtor.amountRaw,
    expiresInSec: 300,
  });

  const baseExp = {
    epochId: 1,
    debtorAddress: debtor.account,
    expectedPayTo: receiver,
    expectedChainId: 84532,
    expectedTokenAddress: usdc,
    expectedProtocol: "eip3009" as const,
    maxRateToleranceBps: 50,
    payerTokenBalanceRaw: 500_000n,
    localTickets: epoch.tickets,
    committedEpochRoot: epoch.netting.epochRoot,
    merkleProof: proof,
    nowUnix,
  };

  // Happy path passes
  const ok = verifyBeforeHspSigning(baseReply, baseExp);
  assert.equal(ok.ok, true);

  // Refusal: tampered pay_to (attacker redirects HSP settlement)
  const badPayTo = verifyBeforeHspSigning(
    { ...baseReply, pay_to: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef" },
    baseExp,
  );
  assert.equal(badPayTo.ok, false);
  if (!badPayTo.ok) assert.equal(badPayTo.code, "CART_MANDATE_TAMPERED");

  // Refusal: inflated token_total_raw above FX tolerance
  const inflated = verifyBeforeHspSigning(
    {
      ...baseReply,
      token_total_raw: "250000",
      eip712: { ...baseReply.eip712, message: { ...baseReply.eip712.message, value: "250000" } },
    },
    baseExp,
  );
  assert.equal(inflated.ok, false);
  if (!inflated.ok) assert.equal(inflated.code, "CART_MANDATE_TAMPERED");

  // Refusal: coordinator includes a disputed ticket -> Merkle mismatch against debtor's local tickets
  const badRoot = verifyBeforeHspSigning(baseReply, {
    ...baseExp,
    committedEpochRoot: ("0x" + "aa".repeat(32)) as `0x${string}`,
  });
  assert.equal(badRoot.ok, false);
  if (!badRoot.ok) assert.equal(badRoot.code, "MERKLE_PROOF_MISMATCH");

  // Refusal: expired 5-minute HSP quote (30043)
  const expired = verifyBeforeHspSigning(
    { ...baseReply, quote_expires_at: new Date((nowUnix - 5) * 1000).toISOString() },
    baseExp,
  );
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.code, "QUOTE_EXPIRED_30043");

  // Refusal: payer balance < token_total_raw (HSP Guide §5)
  const lowBal = verifyBeforeHspSigning(baseReply, { ...baseExp, payerTokenBalanceRaw: 100_000n });
  assert.equal(lowBal.ok, false);
  if (!lowBal.ok) assert.equal(lowBal.code, "INSUFFICIENT_BALANCE");
});

test("HSP QA Report strictly distinguishes payment-safe from payment-finalized", () => {
  const safeRep = formatHspQaReport({
    status: "payment-safe",
    merchantName: "Clearline",
    attributionVerified: true,
    network: "base-sepolia",
    tokenTotalRaw: "182000",
    toPayAddress: "0x9999999999999999999999999999999999999999",
    payerAddress: "0x1000000000000000000000000000000000000001",
    txSignature: "0xabc",
  });
  assert.match(safeRep.statusNote, /not yet finalized/i);
  assert.equal(safeRep.teamAttributionVerified, true);
});

test("Post-default Cover-1 auto-throttle, concurrent capacity reservation, and anti-omission completeness proof", () => {
  const ops = buildSimulatedOperators();
  const desk = ops[0];
  const audit = ops[1];

  // 1. Concurrent capacity reservation: two tickets racing on debtorSeq=1 cannot both book capacity
  const ledger = new CapacityReservationLedger(ops, 150_000n);
  const t1: ObligationTicket = {
    id: "RACE-1",
    epochId: 2,
    payer: desk.address,
    payee: audit.address,
    amountRaw: 120_000n,
    nonce: 1,
    slaHash: ("0x" + "11".repeat(32)) as `0x${string}`,
    taskSummary: "Concurrent request A",
    expiryUnix: 1_800_003_600,
    status: "PENDING",
  };
  const t2: ObligationTicket = { ...t1, id: "RACE-2", nonce: 2, taskSummary: "Concurrent request B" };

  const ok1 = ledger.reserveAndAdmit(t1, 1);
  assert.equal(ok1.ok, true);
  // Racing ticket reusing stale debtorSeq=1 is rejected cleanly with CONCURRENT_CAPACITY_CONFLICT
  const raceFail = ledger.reserveAndAdmit(t2, 1);
  assert.equal(raceFail.ok, false);
  if (!raceFail.ok) assert.equal(raceFail.code, "CONCURRENT_CAPACITY_CONFLICT");

  // 2. Post-default Cover-1 Auto-Throttle: after default drops DF from $0.1500 -> $0.0180,
  //    effective Round 2 cap drops from $0.2000 -> $0.0680 ($0.0500 bond + $0.0180 remaining DF)
  const postDefaultLedger = new CapacityReservationLedger(ops, 18_000n);
  const overThrottled: ObligationTicket = {
    ...t1,
    id: "POST-DEF-OVER",
    payer: audit.address,
    payee: ops[2].address,
    amountRaw: 100_000n, // <= 200k bond cap, but uncovered 50k > 18k remaining DF!
  };
  const throttled = postDefaultLedger.reserveAndAdmit(overThrottled, 1);
  assert.equal(throttled.ok, false);
  if (!throttled.ok) assert.equal(throttled.code, "COVER1_POOL_UNDERFUNDED");

  // Throttled ticket <= $0.0680 ($0.0180 uncovered) succeeds safely!
  const safeThrottled = postDefaultLedger.reserveAndAdmit({ ...overThrottled, id: "POST-DEF-OK", amountRaw: 68_000n }, 1);
  assert.equal(safeThrottled.ok, true);

  // 3. Anti-omission completeness proof: creditor detects coordinator silently dropping a valid accepted ticket
  const epoch = buildCyclicAuditEpoch(1, 1_800_000_000);
  const auditReceipts = epoch.ledger.getReceiptsFor(audit.address);
  const fullCheck = verifyEpochCompleteness({
    epochId: 1,
    participantAddress: audit.address,
    heldReceipts: auditReceipts,
    publishedTickets: epoch.tickets,
    committedEpochRoot: epoch.netting.epochRoot,
    committedExcludedRoot: epoch.netting.excludedRoot,
  });
  assert.equal(fullCheck.ok, true);

  // Malicious coordinator omits T01 ($0.0600 owed to AuditScan) and recomputes a forged epochRoot
  const tamperedTickets = epoch.tickets.filter((t) => t.id !== "T01");
  const { result: forgedNet } = computeMultilateralNetting(1, tamperedTickets);
  const omissionCheck = verifyEpochCompleteness({
    epochId: 1,
    participantAddress: audit.address,
    heldReceipts: auditReceipts,
    publishedTickets: tamperedTickets,
    committedEpochRoot: forgedNet.epochRoot,
    committedExcludedRoot: forgedNet.excludedRoot,
  });
  assert.equal(omissionCheck.ok, false);
  if (!omissionCheck.ok) {
    assert.equal(omissionCheck.code, "TICKET_OMITTED_FROM_EPOCH");
    assert.equal(omissionCheck.details?.missingTicketId, "T01");
  }
});

test("Creditor balance reconciliation verifies exact 1:1 on-chain deltas and flags any 1-unit shortfall", () => {
  const epoch = buildCyclicAuditEpoch(1, 1_800_000_000);
  const before = new Map<string, bigint>();
  const afterExact = new Map<string, bigint>();
  const afterShort = new Map<string, bigint>();

  for (const c of epoch.netting.creditors) {
    const key = c.account.toLowerCase();
    before.set(key, 1_000_000n);
    afterExact.set(key, 1_000_000n + c.amountRaw);
    afterShort.set(key, 1_000_000n + c.amountRaw);
  }
  const exact = reconcileCreditorDeltas(epoch.netting.creditors, before, afterExact);
  assert.equal(exact.allMatched, true);
  assert.equal(exact.rows.length, 4);

  const firstKey = epoch.netting.creditors[0].account.toLowerCase();
  afterShort.set(firstKey, afterShort.get(firstKey)! - 1n);
  const shortRes = reconcileCreditorDeltas(epoch.netting.creditors, before, afterShort);
  assert.equal(shortRes.allMatched, false);
  assert.equal(shortRes.rows[0].matched, false);
});

test("viem EIP-712 signer normalizes hex chainId and strips EIP712Domain for both EIP-3009 and Permit2", async () => {
  const testAccount = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000000000000a11ce");
  const receiver = "0x9999999999999999999999999999999999999999" as HexAddress;
  const usdc = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as HexAddress;
  const hskUsdt = "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029" as HexAddress;

  // 1. EIP-3009 on Base Sepolia (hex chainId "0x14a34" + EIP712Domain included in types)
  const eip3009Reply = buildMockPreparePaymentReply({
    paymentRequestId: "PR-SIGN-3009",
    payTo: receiver,
    payer: testAccount.address,
    chainId: 84532,
    tokenAddress: usdc,
    tokenTotalRaw: 182_000n,
    protocol: "eip3009",
  });
  const sig3009 = await signHspEip712Payload(testAccount, eip3009Reply.eip712);
  assert.equal(sig3009.verified, true);
  assert.match(sig3009.signature, /^0x[0-9a-f]{130}$/i);

  // 2. Permit2 on HashKey Chain Mainnet (177) USDT (hex chainId "0xb1" + EIP712Domain included in types)
  const permit2Reply = buildMockPreparePaymentReply({
    paymentRequestId: "PR-SIGN-PERMIT2",
    payTo: receiver,
    payer: testAccount.address,
    chainId: 177,
    tokenAddress: hskUsdt,
    tokenTotalRaw: 182_000n,
    protocol: "permit2",
  });
  const sigPermit2 = await signHspEip712Payload(testAccount, permit2Reply.eip712);
  assert.equal(sigPermit2.verified, true);
  assert.match(sigPermit2.signature, /^0x[0-9a-f]{130}$/i);
});

test("Permit2 Signing Firewall validates USDT on Chain 177 and rejects tampered token, amount, and deadline", () => {
  const testAccount = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000000000000a11ce");
  const nowUnix = Math.floor(Date.now() / 1000);
  const epoch = buildCyclicAuditEpoch(1, nowUnix, { desk: testAccount.address });
  const proof = epoch.debtorProofs.get(testAccount.address.toLowerCase())!;
  const receiver = "0x9999999999999999999999999999999999999999" as HexAddress;
  const hskUsdt = "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029" as HexAddress;

  const reply = buildMockPreparePaymentReply({
    paymentRequestId: "PR-HSK177",
    payTo: receiver,
    payer: testAccount.address,
    chainId: 177,
    tokenAddress: hskUsdt,
    tokenTotalRaw: 182_000n,
    protocol: "permit2",
  });
  const exp = {
    epochId: 1,
    debtorAddress: testAccount.address,
    expectedPayTo: receiver,
    expectedChainId: 177,
    expectedTokenAddress: hskUsdt,
    expectedProtocol: "permit2" as const,
    maxRateToleranceBps: 50,
    payerTokenBalanceRaw: 500_000n,
    localTickets: epoch.tickets,
    committedEpochRoot: epoch.netting.epochRoot,
    merkleProof: proof,
    nowUnix,
  };

  assert.equal(verifyBeforeHspSigning(reply, exp).ok, true);

  // Tampered Permit2 token address rejected
  const badToken = verifyBeforeHspSigning(
    {
      ...reply,
      eip712: {
        ...reply.eip712,
        message: { ...reply.eip712.message, permitted: { token: "0xdead00000000000000000000000000000000beef", amount: "182000" } },
      },
    },
    exp,
  );
  assert.equal(badToken.ok, false);
  if (!badToken.ok) assert.equal(badToken.code, "CART_MANDATE_TAMPERED");

  // Expired Permit2 deadline rejected
  const badDeadline = verifyBeforeHspSigning(
    {
      ...reply,
      eip712: { ...reply.eip712, message: { ...reply.eip712.message, deadline: String(nowUnix - 1) } },
    },
    exp,
  );
  assert.equal(badDeadline.ok, false);
  if (!badDeadline.ok) assert.equal(badDeadline.code, "QUOTE_EXPIRED_30043");

  // Permit2 does not sign the recipient, so any spender other than the pinned HSP one is refused
  const badSpender = verifyBeforeHspSigning(
    { ...reply, eip712: { ...reply.eip712, message: { ...reply.eip712.message, spender: "0x000000000000000000000000000000000000beef" } } },
    exp,
  );
  assert.equal(badSpender.ok, false);
  if (!badSpender.ok) assert.equal(badSpender.code, "CART_MANDATE_TAMPERED");

  // A server-supplied schema that differs from the canonical one is refused before signing
  const badTypes = verifyBeforeHspSigning(
    {
      ...reply,
      eip712: {
        ...reply.eip712,
        types: { ...reply.eip712.types, PermitTransferFrom: [{ name: "permitted", type: "TokenPermissions" }, { name: "nonce", type: "uint256" }] },
      },
    },
    exp,
  );
  assert.equal(badTypes.ok, false);
  if (!badTypes.ok) assert.equal(badTypes.code, "CART_MANDATE_TAMPERED");
});

test("Admission gate rejects zero/negative amounts, self-payments, and duplicate ticket IDs", () => {
  const ops = buildSimulatedOperators();
  const byAddr = new Map(ops.map((o) => [o.address.toLowerCase(), o]));
  const base: ObligationTicket = {
    id: "VAL-1",
    epochId: 1,
    payer: ops[0].address,
    payee: ops[1].address,
    amountRaw: 0n,
    nonce: 1,
    slaHash: ("0x" + "01".repeat(32)) as `0x${string}`,
    taskSummary: "zero amount",
    expiryUnix: 1_900_000_000,
    status: "PENDING",
  };

  const zeroRes = admitObligationTicket(base, byAddr, []);
  assert.equal(zeroRes.ok, false);
  if (!zeroRes.ok) assert.equal(zeroRes.code, "INVALID_TICKET");

  const selfRes = admitObligationTicket({ ...base, amountRaw: 1_000n, payee: ops[0].address }, byAddr, []);
  assert.equal(selfRes.ok, false);
  if (!selfRes.ok) assert.equal(selfRes.code, "INVALID_TICKET");

  const valid = { ...base, amountRaw: 1_000n };
  const dupRes = admitObligationTicket(valid, byAddr, [valid]);
  assert.equal(dupRes.ok, false);
  if (!dupRes.ok) assert.equal(dupRes.code, "INVALID_TICKET");

  // Signed expiry is enforced at admission
  const expiredRes = admitObligationTicket({ ...valid, expiryUnix: 1_000 }, byAddr, [], undefined, 2_000);
  assert.equal(expiredRes.ok, false);
  if (!expiredRes.ok) assert.equal(expiredRes.code, "INVALID_TICKET");

  // Only unique tickets in a terminal state can be netted or published
  const epoch = buildCyclicAuditEpoch(1, 1_800_000_000);
  assert.throws(() => computeMultilateralNetting(1, [...epoch.tickets, { ...epoch.tickets[0], status: "PENDING", id: "T99" }]), /PENDING/);
  assert.throws(() => computeMultilateralNetting(1, [...epoch.tickets, epoch.tickets[0]]), /Duplicate ticket id T01/);
  const completenessBase = {
    epochId: 1,
    participantAddress: epoch.operators[0].address,
    heldReceipts: epoch.ledger.getReceiptsFor(epoch.operators[0].address),
    committedEpochRoot: epoch.netting.epochRoot,
    committedExcludedRoot: epoch.netting.excludedRoot,
  };
  const dupBundle = verifyEpochCompleteness({ ...completenessBase, publishedTickets: [...epoch.tickets, epoch.tickets[0]] });
  assert.equal(dupBundle.ok, false);
  if (!dupBundle.ok) assert.equal(dupBundle.code, "INVALID_TICKET");

  // An exclusion must name the SLA rule it failed
  const vague = epoch.tickets.map((t) => (t.id === "T23" ? { ...t, disputeReason: "bad" } : t));
  const vagueRes = verifyEpochCompleteness({ ...completenessBase, publishedTickets: vague });
  assert.equal(vagueRes.ok, false);
  if (!vagueRes.ok) assert.match(vagueRes.reason, /SLA dispute reason/);

  // Terminal tickets are immutable in the ledger
  assert.throws(() => epoch.ledger.disputeTicket("T01", "SLA_LATE: after the fact"), /already FINALIZED/);
  assert.throws(() => epoch.ledger.finalizeTicket("T23"), /already DISPUTED/);
});

test("Per-operator ticket signature proves clearinghouse cannot forge or inflate any operator's bill", async () => {
  const operatorKey = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000000000000b0b01");
  const clearinghouseKey = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000000000000c00d1");
  const payee = "0x2000000000000000000000000000000000000002" as HexAddress;

  const ticket: ObligationTicket = {
    id: "OP6-T1",
    epochId: 1,
    payer: operatorKey.address,
    payee,
    amountRaw: 25_000n,
    nonce: 1,
    slaHash: ("0x" + "55".repeat(32)) as `0x${string}`,
    taskSummary: "Independent operator audit query",
    expiryUnix: 1_900_000_000,
    status: "FINALIZED",
  };

  // Authentic operator signature verifies cleanly
  const authentic = await signObligationTicket(operatorKey, ticket);
  const okRes = await verifyObligationTicketSignature(authentic);
  assert.equal(okRes.ok, true);

  // Clearinghouse inflates the amount on an already-signed ticket -> FORGED_TICKET_SIGNATURE
  const inflated = await verifyObligationTicketSignature({
    ...authentic,
    ticket: { ...ticket, amountRaw: 125_000n },
  });
  assert.equal(inflated.ok, false);
  if (!inflated.ok) assert.equal(inflated.code, "FORGED_TICKET_SIGNATURE");

  // Clearinghouse signs a fake ticket with its own key pretending to be operator -> FORGED_TICKET_SIGNATURE
  const forged = await signObligationTicket(clearinghouseKey, ticket);
  const forgedRes = await verifyObligationTicketSignature(forged);
  assert.equal(forgedRes.ok, false);
  if (!forgedRes.ok) assert.equal(forgedRes.code, "FORGED_TICKET_SIGNATURE");

  // Signed admission path: ledger refuses the forged ticket and admits the authentic one
  const ledger = new CapacityReservationLedger(buildSimulatedOperators({ desk: operatorKey.address }));
  const refused = await ledger.reserveAndAdmitSigned(forged, 1);
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "FORGED_TICKET_SIGNATURE");
  assert.equal(ledger.getTickets().length, 0);
  const admitted = await ledger.reserveAndAdmitSigned(authentic, 1);
  assert.equal(admitted.ok, true);
});

test("Epoch approval digest matches ClearlineClearinghouse.epochApprovalDigest and every participant's signature recovers", async () => {
  const debtorKey = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000000000c1ea0010");
  const creditorKey = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000000000c1ea0002");
  const fixture: EpochApprovalParams = {
    chainId: 31337,
    clearinghouse: "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512",
    epochId: 1n,
    epochRoot: `0x${"11".repeat(32)}`,
    excludedRoot: `0x${"22".repeat(32)}`,
    debtors: [{ account: "0x1000000000000000000000000000000000000001", amount: 182_000n }],
    creditors: [
      { account: "0x2000000000000000000000000000000000000002", amount: 66_000n },
      { account: "0x3000000000000000000000000000000000000003", amount: 116_000n },
    ],
    settlementDeadline: 1_900_000_000n,
    enforceAllowlist: true,
  };
  // Value returned by the deployed contract (anvil, chain 31337) for exactly these inputs.
  assert.equal(epochApprovalDigest(fixture), "0xe0ee4be4dd344b5aa81f2628f4b6c24f478d9c12e224911c3ee9f4547e19cc30");

  const p: EpochApprovalParams = {
    ...fixture,
    debtors: [{ account: debtorKey.address, amount: 66_000n }],
    creditors: [{ account: creditorKey.address, amount: 66_000n }],
  };
  const byAddr = new Map([debtorKey, creditorKey].map((a) => [a.address.toLowerCase(), a]));
  const sigs = await collectEpochApprovals(byAddr, p);
  const digest = epochApprovalDigest(p);
  assert.equal(await recoverAddress({ hash: digest, signature: sigs[0] }), debtorKey.address);
  assert.equal(await recoverAddress({ hash: digest, signature: sigs[1] }), creditorKey.address);

  // A participant without a key cannot be silently skipped
  await assert.rejects(collectEpochApprovals(new Map([[debtorKey.address.toLowerCase(), debtorKey]]), p), /No signing key/);
});

test("Live epoch check refuses wrong chain, unopened epoch, root or amount mismatch, and a near deadline", async () => {
  const ch = "0x00000000000000000000000000000000000000c1" as HexAddress;
  const debtor = "0x1000000000000000000000000000000000000001" as HexAddress;
  const root = `0x${"aa".repeat(32)}`;
  const excluded = `0x${"bb".repeat(32)}`;
  const stub = (o: { chainId?: number; openedAt?: bigint; root?: string; amount?: bigint; deadline?: bigint; code?: string } = {}): EpochReader => ({
    getChainId: async () => o.chainId ?? 177,
    getBlock: async () => ({ timestamp: 1_000_000n }),
    getCode: async () => o.code ?? "0x6080",
    readContract: async ({ functionName }) => {
      if (functionName === "token") return "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029";
      if (functionName === "epochs") {
        return [o.root ?? root, excluded, 182_000n, 0n, 0n, 0n, 1n, 4n, o.openedAt ?? 999_000n, o.deadline ?? 1_010_000n, false];
      }
      return [{ debtor, amount: o.amount ?? 182_000n, paidAmount: 0n, settled: false, defaulted: false }];
    },
  });
  const exp = {
    clearinghouse: ch,
    chainId: 177,
    epochId: 1,
    debtor,
    expectedEpochRoot: root,
    expectedExcludedRoot: excluded,
    expectedNetDebitRaw: 182_000n,
  };

  const ok = await verifyOnChainEpoch(stub(), exp);
  assert.equal(ok.legAmountRaw, 182_000n);
  assert.equal(ok.secondsLeft, 10_000);

  await assert.rejects(verifyOnChainEpoch(stub({ chainId: 84532 }), exp), /RPC is chain 84532/);
  await assert.rejects(verifyOnChainEpoch(stub({ code: "0x" }), exp), /No contract deployed/);
  await assert.rejects(verifyOnChainEpoch(stub({ openedAt: 0n }), exp), /never opened/);
  await assert.rejects(verifyOnChainEpoch(stub({ root: `0x${"cc".repeat(32)}` }), exp), /epochRoot/);
  await assert.rejects(verifyOnChainEpoch(stub({ amount: 182_001n }), exp), /On-chain leg is 182001/);
  // The deadline is reported, not enforced here: the runner applies its buffer only to new authorizations
  assert.equal((await verifyOnChainEpoch(stub({ deadline: 1_000_500n }), exp)).secondsLeft, 500);
});

test("Payment attempts retain the same submitted order and save late HSP finality across polling runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "clearline-attempts-"));
  const store = new PaymentAttemptStore(dir);
  const key = attemptKey(177, "0x00000000000000000000000000000000000000C1", 1, "0x1000000000000000000000000000000000000001");
  const prepared = { eip712: { message: { validBefore: "1000" } } } as unknown as HspPreparePaymentReply;
  const base = { legSettled: false, receiverBalanceRaw: 0n, legAmountRaw: 182_000n, chainNowUnix: 900, authorizationCanceled: false };
  const plan = (stage?: "ordering" | "authorizing" | "authorized" | "submitting" | "paid", extra: Partial<typeof base> = {}) => {
    if (stage) store.save({ key, stage, orderId: "O1", prepared, finalized: stage === "authorized" ? { ok: true } : undefined });
    return planPayment({ ...base, ...extra, attempt: stage ? store.load(key) : undefined });
  };

  assert.equal(plan(), "pay");
  assert.equal(plan("ordering"), "pay", "no signature sent yet");
  assert.equal(plan("authorizing"), "await-authorization-expiry", "signature may have reached HSP");
  assert.equal(plan("authorized"), "resume-submit");
  assert.equal(plan("submitting"), "resume-poll");
  assert.equal(store.load(key)?.orderId, "O1", "same order is resumed");
  assert.equal(plan("authorizing", { chainNowUnix: 1001 }), "pay", "expired authorization was never submitted");
  assert.equal(plan("submitting", { chainNowUnix: 1001 }), "resume-poll", "an expired signature is not proof that a submitted transfer did not land");
  assert.equal(plan("authorized", { authorizationCanceled: true }), "pay", "a finalized cancellation permits re-quoting an unfunded leg");
  assert.equal(plan("submitting", { authorizationCanceled: true }), "resume-poll");
  assert.throws(() => plan("authorized", { authorizationCanceled: true, receiverBalanceRaw: 1n }), /partially funded/);
  assert.equal(plan("authorizing", { receiverBalanceRaw: 182_000n }), "sweep-only");
  assert.equal(plan(undefined, { legSettled: true }), "already-settled");
  assert.throws(() => plan("paid"), /receiver is not funded/);
  assert.throws(() => plan("paid", { chainNowUnix: 1001 }), /receiver is not funded/);

  const release = store.acquireLock(key);
  assert.throws(() => store.acquireLock(key, process.pid + 1), /Another run/);
  release();
  store.acquireLock(key)();

  const token = "0x0000000000000000000000000000000000000001" as HexAddress;
  const authorizer = "0x1000000000000000000000000000000000000001" as HexAddress;
  const nonce = `0x${"12".repeat(32)}` as const;
  const topics = encodeEventTopics({
    abi: parseAbi(["event AuthorizationCanceled(address indexed authorizer,bytes32 indexed nonce)"]),
    eventName: "AuthorizationCanceled", args: { authorizer, nonce },
  });
  const cancellation = { status: "success", blockNumber: 100n, logs: [{ address: token, data: "0x", topics }] } as unknown as Parameters<typeof matchesFinalizedCancellation>[0];
  const expected = { token, authorizer, nonce };
  assert.equal(matchesFinalizedCancellation(cancellation, 100n, expected), true);
  assert.equal(matchesFinalizedCancellation(cancellation, 99n, expected), false);
  assert.equal(matchesFinalizedCancellation(cancellation, 100n, { ...expected, nonce: `0x${"13".repeat(32)}` }), false);
  assert.equal(matchesFinalizedCancellation(cancellation, 100n, { ...expected, token: authorizer }), false);

  let now = 100_000;
  const startedAt = now;
  const hash = `0x${"ab".repeat(32)}`;
  const logs: string[] = [];
  const savedAttempt = store.save({ key, stage: "submitting", orderId: "O1", prepared });
  const options = {
    paymentRequestId: "PR1", flowId: "F1", merchantName: "Clearline",
    now: () => now,
    wait: async (ms: number) => { now += ms; },
    log: (message: string) => { logs.push(message); },
    save: (tracking: HspPaymentTracking) => store.save({ ...savedAttempt, tracking, stage: recordedHspFinality(tracking) ? "paid" : "submitting" }),
    query: async (args: Record<string, string>) => {
      assert.equal(args.expected_merchant_name, "Clearline");
      assert.equal(Object.keys(args).length, 2, "both lookups identify the same order without mixing ids");
      const elapsed = now - startedAt;
      if (args.payment_request_id) {
        assert.equal(args.payment_request_id, "PR1");
        if (elapsed >= 645_000) throw new Error("gateway code 30001: payment invalid");
      } else {
        assert.equal(args.flow_id, "F1");
        if (elapsed < 720_000) throw new Error("gateway code 10003: payment timeout");
      }
      const status = elapsed >= 720_000 ? "payment-finalized" : elapsed >= 15_000 ? "payment-safe" : "payment-included";
      return { status, payment_request_id: "PR1", flow_id: "F1", attribution_verified: true, payment: { tx_signature: hash } };
    },
  };
  await assert.rejects(pollHspPayment({ ...options, timeoutSeconds: 650 }), /finality is pending.*last lookup code=10003/);
  assert.equal(store.load(key)?.stage, "submitting");
  const tracking = store.load(key)?.tracking;
  assert.deepEqual(tracking?.observations.map((row) => row.status), ["payment-included", "payment-safe"]);
  assert.equal(tracking?.observations[1].observedAtIso, new Date(startedAt + 15_000).toISOString());
  assert.equal(logs.filter((line) => line.includes("Ten-minute checkpoint")).length, 1);
  await pollHspPayment({ ...options, timeoutSeconds: 120, tracking });
  const resumed = store.load(key);
  assert.equal(resumed?.stage, "paid");
  assert.deepEqual(resumed?.tracking?.observations.slice(0, 2), tracking?.observations);
  assert.equal(recordedHspFinality(resumed?.tracking)?.transactionHash, hash);
  assert.equal(recordedHspFinality(resumed?.tracking)?.attributionVerified, true);
  await assert.rejects(pollHspPayment({
    ...options, timeoutSeconds: 1, query: async () => ({ status: "payment-finalized", payment_request_id: "OTHER", flow_id: "F1" }),
  }), /different payment request or flow/);
  assert.equal(store.load(key)?.stage, "paid");
});

test("VeriCheck freshness: a delivered block more than 30s behind the live head is struck; missing data is unverified", () => {
  const head = 1_795_875_475;
  assert.deepEqual(judgeFreshness(head, { timestampUnix: head - 640 }), { verdict: "DISPUTED", lagSec: 640 });
  assert.deepEqual(judgeFreshness(head, { timestampUnix: head - 30 }), { verdict: "FINALIZED", lagSec: 30 });
  assert.deepEqual(judgeFreshness(head, { timestampUnix: head - 31 }), { verdict: "DISPUTED", lagSec: 31 });
  assert.deepEqual(judgeFreshness(head, null), { verdict: "UNVERIFIED", lagSec: null });
});

test("Settlement runner: a failed middle claim never stops later creditors, a re-run keeps the HSP proof, submit ids can't be overridden", async () => {
  const A = "0x000000000000000000000000000000000000000a" as HexAddress;
  const B = "0x000000000000000000000000000000000000000b" as HexAddress;
  const C = "0x000000000000000000000000000000000000000c" as HexAddress;
  const legs = new Map([A, B, C].map((c) => [c, { creditor: c, allocated: 100n, paidOut: 0n }]));
  const readLegs = async () => [...legs.values()].map((l) => ({ ...l }));
  const claimed = await collectClaims(readLegs, async (creditor) => {
    if (creditor === B) throw new Error("execution reverted: BLOCKED");
    legs.get(creditor)!.paidOut = 100n;
    return `0x${"11".repeat(32)}`;
  });
  assert.deepEqual([...claimed.claimedThisRun], [A.toLowerCase(), C.toLowerCase()], "C still collected after B failed");
  assert.equal(claimed.claimFailures.length, 1);
  assert.equal(claimed.claimFailures[0].creditor, B);

  // B's claim "fails" because someone else already collected it: not a failure
  legs.get(B)!.paidOut = 0n;
  const raced = await collectClaims(readLegs, async () => {
    legs.get(B)!.paidOut = 100n;
    throw new Error("NothingToClaim");
  });
  assert.equal(raced.claimFailures.length, 0);

  const live = { mode: "LIVE_HSP_QA_AND_ONCHAIN", orderId: "O1", attributionReported: "true", hspQaReport: { paymentStatus: "payment-finalized" }, paymentFinalizedObservedAtIso: "t", claimTxHashes: ["0x1"], sweepTxHash: "0xs", settleTxHash: "0xe", debtorBondBeforeRaw: "50000" } as unknown as LiveSettlementEvidence;
  const rerun = { mode: "ONCHAIN_SETTLEMENT_ONLY", orderId: "none", attributionReported: "not-queried", claimTxHashes: ["0x2"], sweepTxHash: "not-needed", settleTxHash: "not-needed", debtorBondAfterRaw: "50000" } as unknown as LiveSettlementEvidence;
  const merged = mergeSettlementReceipt(live, rerun);
  assert.equal(merged.mode, "LIVE_HSP_QA_AND_ONCHAIN");
  assert.equal(merged.orderId, "O1");
  assert.equal(merged.attributionReported, "true");
  assert.deepEqual(merged.claimTxHashes, ["0x1", "0x2"]);
  assert.equal(merged.sweepTxHash, "0xs");
  assert.equal(mergeSettlementReceipt(live, { ...rerun, debtorBondAfterRaw: "50037" }).reusableBondIntact, true);
  assert.equal(mergeSettlementReceipt(live, { ...rerun, debtorBondAfterRaw: "49999" }).reusableBondIntact, false);

  const prepared = buildMockPreparePaymentReply({ paymentRequestId: "PR1", payTo: A, payer: B, chainId: 133, tokenAddress: C, tokenTotalRaw: 182000n });
  prepared.payment_details_id = "DETAIL1";
  const accepted = { network: "eip155:133", asset: C, payTo: A, amount: "182000" };
  const authorization = { from: B, to: A, value: "182000" };
  prepared.payment_payload = { x402Version: 2, accepted, payload: { authorization, signature: "" } };
  const finalized = (requestId: string, signedValue: string, detailsId = "DETAIL1") => ({
    cart_hash: prepared.cart_hash,
    payment_mandate_json: JSON.stringify({ payment_mandate: {
      user_authorization: "fixture-jwt",
      payment_mandate_contents: {
        payment_mandate_id: "PR1",
        payment_details_id: detailsId,
        payment_response: {
          request_id: requestId,
          details: { payment_payload: Buffer.from(JSON.stringify({
            x402Version: 2, accepted, payload: { authorization: { ...authorization, value: signedValue }, signature: `0x${"11".repeat(65)}` },
          })).toString("base64") },
        },
      },
    } }),
  });
  const recorded = { orderId: "O1", payTo: A };
  const valid = finalized("PR1", "182000");
  assert.deepEqual(buildSubmitPaymentArgs(prepared, valid, recorded), { payment_mandate_json: valid.payment_mandate_json });
  assert.throws(() => buildSubmitPaymentArgs(prepared, finalized("PR2", "182000"), recorded), /different payment request/);
  assert.throws(() => buildSubmitPaymentArgs(prepared, finalized("PR1", "182000", "DETAIL2"), recorded), /different payment request/);
  assert.throws(() => buildSubmitPaymentArgs(prepared, finalized("PR1", "182001"), recorded), /changed the quoted x402 payload/);
});

test("On-chain recovery verifies consensus-finalized ERC-20 transfer, rejects unfinalized/reorged/mismatched receipts, and preserves recovery metadata on re-runs", async () => {
  const token = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as HexAddress;
  const debtor = "0xd87e8046e2417e5DB00Ac14E45bF52B7Ce824Ae0" as HexAddress;
  const receiver = "0x0bbb17277CC15855c1507DF34e2FF8Deda79fDC1" as HexAddress;
  const other = "0x0000000000000000000000000000000000000bad" as HexAddress;
  const txHash = `0x${"ab".repeat(32)}` as const;
  const blockHash = `0x${"cd".repeat(32)}` as const;

  assert.equal(findRecoverableHspContext(undefined), undefined);
  assert.equal(
    findRecoverableHspContext({
      startedAtIso: "2026-11-30T17:28:30Z",
      observations: [{ observedAtIso: "2026-11-30T17:31:08Z", status: "payment-safe", attributionVerified: true, transactionHash: txHash }],
    }),
    undefined,
    "no lookup error recorded yet",
  );
  assert.equal(
    findRecoverableHspContext({
      startedAtIso: "2026-11-30T17:28:30Z",
      observations: [{ observedAtIso: "2026-11-30T17:28:31Z", status: "payment-submitted", attributionVerified: true }],
      lastLookupError: { observedAtIso: "2026-11-30T17:58:30Z", code: "10003" },
    }),
    undefined,
    "no on-chain tx hash observed",
  );
  const candidate = findRecoverableHspContext({
    startedAtIso: "2026-11-30T17:28:30Z",
    observations: [
      { observedAtIso: "2026-11-30T17:28:31Z", status: "payment-submitted", attributionVerified: true },
      { observedAtIso: "2026-11-30T17:31:08Z", status: "payment-safe", attributionVerified: true, transactionHash: txHash },
    ],
    lastLookupError: { observedAtIso: "2026-11-30T17:58:30Z", code: "10003" },
  });
  assert.deepEqual(candidate, {
    gatewayErrorCode: 10003,
    txHash,
    lastStatus: "payment-safe",
    attributionVerified: true,
  });

  const makeTransferLog = (logToken: HexAddress, from: HexAddress, to: HexAddress, value: bigint) => ({
    address: logToken,
    topics: encodeEventTopics({
      abi: parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]),
      eventName: "Transfer",
      args: { from, to },
    }),
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  });

  const makeReader = (overrides: {
    status?: "success" | "reverted";
    receiptBlock?: bigint;
    finalizedBlock?: bigint;
    canonicalHash?: `0x${string}`;
    logToken?: HexAddress;
    logFrom?: HexAddress;
    logTo?: HexAddress;
    logValue?: bigint;
    finalizedBalance?: bigint;
  } = {}): FinalizedTransferReader => ({
    getBlock: async (args) => {
      if ("blockTag" in args) return { number: overrides.finalizedBlock ?? 12_244_970n, hash: `0x${"ff".repeat(32)}` };
      return { number: args.blockNumber, hash: overrides.canonicalHash ?? blockHash };
    },
    getTransactionReceipt: async () =>
      ({
        status: overrides.status ?? "success",
        blockNumber: overrides.receiptBlock ?? 12_244_901n,
        blockHash,
        logs: [
          makeTransferLog(
            overrides.logToken ?? token,
            overrides.logFrom ?? debtor,
            overrides.logTo ?? receiver,
            overrides.logValue ?? 182_037n,
          ),
        ],
      }) as unknown as Awaited<ReturnType<FinalizedTransferReader["getTransactionReceipt"]>>,
    readContract: async () => overrides.finalizedBalance ?? 182_037n,
  });

  const expected = { token, debtor, receiver, minAmountRaw: 182_000n, txHash };
  const verified = await verifyFinalizedTransferToReceiver(makeReader(), expected);
  assert.equal(verified.paymentBlock, 12_244_901n);
  assert.equal(verified.verifiedFinalizedBlock, 12_244_970n);
  assert.equal(verified.transferredRaw, 182_037n);

  await assert.rejects(verifyFinalizedTransferToReceiver(makeReader({ status: "reverted" }), expected), /did not succeed/);
  await assert.rejects(verifyFinalizedTransferToReceiver(makeReader({ finalizedBlock: 12_244_900n }), expected), /not yet finalized/);
  await assert.rejects(
    verifyFinalizedTransferToReceiver(makeReader({ canonicalHash: `0x${"ee".repeat(32)}` }), expected),
    /does not match canonical block/,
  );
  await assert.rejects(verifyFinalizedTransferToReceiver(makeReader({ logToken: other }), expected), /below required/);
  await assert.rejects(verifyFinalizedTransferToReceiver(makeReader({ logTo: other }), expected), /below required/);
  await assert.rejects(verifyFinalizedTransferToReceiver(makeReader({ logValue: 181_999n }), expected), /below required/);
  await assert.rejects(verifyFinalizedTransferToReceiver(makeReader({ finalizedBalance: 181_999n }), expected), /finalized balance/);

  // Recovery evidence survives a subsequent claims-only ONCHAIN_SETTLEMENT_ONLY re-run
  const recoveredRun = {
    mode: "LIVE_HSP_QA_AND_ONCHAIN",
    orderId: "CLEARLINE-EP2-1",
    attributionReported: "true",
    hspQaReport: formatHspQaReport({
      status: "payment-safe",
      merchantName: "Clearline",
      attributionVerified: true,
      network: "sepolia",
      tokenTotalRaw: "182037",
      toPayAddress: receiver,
      payerAddress: debtor,
      txSignature: txHash,
      statusNote: "Recovered after 10003",
    }),
    onChainRecovery: {
      authorized: true,
      gatewayErrorCode: 10003,
      paymentBlock: "12244901",
      verifiedFinalizedBlock: "12244970",
      method: "sepolia consensus finality and ERC-20 transfer receipt",
    },
    claimTxHashes: ["0x1"],
    sweepTxHash: "0xs",
    settleTxHash: "0xe",
    debtorBondBeforeRaw: "50037",
    debtorBondAfterRaw: "50074",
  } as unknown as LiveSettlementEvidence;
  const claimsRerun = {
    mode: "ONCHAIN_SETTLEMENT_ONLY",
    orderId: "none",
    attributionReported: "not-queried",
    claimTxHashes: ["0x2"],
    sweepTxHash: "not-needed",
    settleTxHash: "not-needed",
    debtorBondAfterRaw: "50074",
  } as unknown as LiveSettlementEvidence;
  const merged = mergeSettlementReceipt(recoveredRun, claimsRerun);
  assert.equal(merged.mode, "LIVE_HSP_QA_AND_ONCHAIN");
  assert.equal(merged.attributionReported, "true");
  assert.equal(merged.hspQaReport.paymentStatus, "payment-safe");
  assert.equal(merged.onChainRecovery?.gatewayErrorCode, 10003);
  assert.equal(merged.onChainRecovery?.verifiedFinalizedBlock, "12244970");
});
