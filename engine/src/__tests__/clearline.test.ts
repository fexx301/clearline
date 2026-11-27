import assert from "node:assert/strict";
import test from "node:test";
import { admitObligationTicket, checkCover1Sizing, computeMarginSnapshot } from "../admission.ts";
import { buildMerkleTree, canonicalJSON, getMerkleProof, verifyMerkleProof } from "../canonical.ts";
import { buildCyclicAuditEpoch, buildSimulatedOperators } from "../desk.ts";
import { verifyBeforeHspSigning } from "../firewall.ts";
import { buildMockPreparePaymentReply, formatHspQaReport } from "../hspClient.ts";
import { computeMultilateralNetting } from "../netting.ts";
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
  assert.equal(epoch.netting.grossConfirmationClicks, 48);
  assert.equal(epoch.netting.clearlineConfirmationClicks, 2);
  assert.equal(epoch.cover1.totalDefaultFundRaw, 150_000n);
  assert.equal(epoch.cover1.largestSingleUncoveredCapRaw, 150_000n);
  assert.equal(epoch.cover1.cover1Satisfied, true);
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
