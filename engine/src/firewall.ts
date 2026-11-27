import { verifyMerkleProof } from "./canonical.ts";
import { hashNetLegLeaf } from "./netting.ts";
import type {
  HexAddress,
  HexHash,
  HspPreparePaymentReply,
  MerkleLeafProof,
  ObligationTicket,
  Verdict,
} from "./types.ts";

export interface FirewallExpectation {
  epochId: number;
  debtorAddress: HexAddress;
  expectedPayTo: HexAddress;
  expectedChainId: number;
  expectedTokenAddress: HexAddress;
  expectedProtocol: "eip3009" | "permit2";
  /** Maximum FX/fee tolerance above exact net debit (e.g. 50 bps = 0.5% for HSP usd_amount_rate) */
  maxRateToleranceBps: number;
  /** Payer wallet's verified balance of expectedTokenAddress in raw units */
  payerTokenBalanceRaw: bigint;
  /** The debtor's own locally signed/received tickets for this epoch (zero blind trust in coordinator!) */
  localTickets: ObligationTicket[];
  /** Proof supplied by coordinator against the on-chain committed epochRoot */
  committedEpochRoot: HexHash;
  merkleProof: MerkleLeafProof;
  nowUnix?: number;
}

function parseChainId(raw: number | string): number {
  if (typeof raw === "number") return raw;
  return raw.startsWith("0x") ? Number.parseInt(raw, 16) : Number.parseInt(raw, 10);
}

/**
 * Debtor Payment Agent Signing Firewall.
 * Runs BEFORE the human is ever prompted for HSP Confirmation #1 (signing).
 * Verifies:
 * 1. Debtor's local signed tickets agree with the claimed net debit (zero blind trust in coordinator!).
 * 2. Coordinator's Merkle proof verifies against the on-chain committed `epochRoot`.
 * 3. HSP `prepare_payment` reply matches expected `pay_to` (CREATE2 receiver), `payer`, `chainId`,
 *    `verifyingContract`/token, `primaryType`, quote expiry, and exact `token_total_raw` bounds.
 * 4. Payer wallet holds >= `token_total_raw` (HSP Guide §5 rule).
 */
export function verifyBeforeHspSigning(
  reply: HspPreparePaymentReply,
  exp: FirewallExpectation,
): Verdict<{ verifiedNetDebitRaw: bigint; verifiedTokenTotalRaw: bigint }> {
  const debtorLc = exp.debtorAddress.toLowerCase();

  // 1. Recompute debtor's net debit independently from its own local tickets (excluding DISPUTED)
  let localDelta = 0n;
  for (const t of exp.localTickets) {
    if (t.epochId !== exp.epochId || t.status === "DISPUTED") continue;
    if (t.payer.toLowerCase() === debtorLc) localDelta -= t.amountRaw;
    if (t.payee.toLowerCase() === debtorLc) localDelta += t.amountRaw;
  }
  const localNetDebit = localDelta < 0n ? -localDelta : 0n;

  // 2. Verify Merkle leaf & proof against the on-chain committed epochRoot
  const expectedLeaf = hashNetLegLeaf(exp.epochId, "DEBTOR", {
    account: exp.debtorAddress,
    amountRaw: localNetDebit,
  });

  if (
    exp.merkleProof.root.toLowerCase() !== exp.committedEpochRoot.toLowerCase() ||
    exp.merkleProof.leafHash.toLowerCase() !== expectedLeaf.toLowerCase() ||
    !verifyMerkleProof(exp.merkleProof)
  ) {
    return {
      ok: false,
      code: "MERKLE_PROOF_MISMATCH",
      reason: "Coordinator netting claim disagrees with debtor's locally signed tickets or on-chain epochRoot",
      details: {
        localNetDebitRaw: localNetDebit.toString(),
        expectedLeaf,
        suppliedLeaf: exp.merkleProof.leafHash,
        committedEpochRoot: exp.committedEpochRoot,
      },
    };
  }

  // 3. Check quote expiry (5-minute lock / Gateway 30043 guard)
  const nowMs = (exp.nowUnix ?? Math.floor(Date.now() / 1000)) * 1000;
  const expiresMs = Date.parse(reply.quote_expires_at);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    return {
      ok: false,
      code: "QUOTE_EXPIRED_30043",
      reason: `HSP quote expired at ${reply.quote_expires_at}; call prepare_payment again and re-sign`,
      details: { quote_expires_at: reply.quote_expires_at },
    };
  }

  // 4. Verify payer & recipient (CREATE2 receiver) unchanged
  if (reply.payer.toLowerCase() !== debtorLc) {
    return {
      ok: false,
      code: "CART_MANDATE_TAMPERED",
      reason: `HSP payer mismatch: expected ${exp.debtorAddress}, got ${reply.payer}`,
    };
  }
  if (reply.pay_to.toLowerCase() !== exp.expectedPayTo.toLowerCase()) {
    return {
      ok: false,
      code: "CART_MANDATE_TAMPERED",
      reason: `HSP pay_to mismatch: expected CREATE2 receiver ${exp.expectedPayTo}, got ${reply.pay_to}`,
      details: { expectedPayTo: exp.expectedPayTo, actualPayTo: reply.pay_to },
    };
  }

  // 5. Verify EIP-712 chainId, primaryType, verifyingContract/token, and embedded recipient/amount
  const actualChainId = parseChainId(reply.eip712.domain.chainId);
  if (actualChainId !== exp.expectedChainId) {
    return {
      ok: false,
      code: "CART_MANDATE_TAMPERED",
      reason: `EIP-712 chainId mismatch: expected ${exp.expectedChainId}, got ${actualChainId}`,
    };
  }

  const expectedPrimary =
    exp.expectedProtocol === "eip3009" ? "TransferWithAuthorization" : "PermitTransferFrom";
  if (reply.eip712.primaryType !== expectedPrimary) {
    return {
      ok: false,
      code: "CART_MANDATE_TAMPERED",
      reason: `EIP-712 primaryType mismatch: expected ${expectedPrimary}, got ${reply.eip712.primaryType}`,
    };
  }

  if (
    exp.expectedProtocol === "eip3009" &&
    reply.eip712.domain.verifyingContract.toLowerCase() !== exp.expectedTokenAddress.toLowerCase()
  ) {
    return {
      ok: false,
      code: "CART_MANDATE_TAMPERED",
      reason: `EIP-3009 verifyingContract mismatch: expected ${exp.expectedTokenAddress}, got ${reply.eip712.domain.verifyingContract}`,
    };
  }

  const tokenTotalRaw = BigInt(reply.token_total_raw);
  const maxAllowedRaw = localNetDebit + (localNetDebit * BigInt(exp.maxRateToleranceBps)) / 10_000n;
  if (tokenTotalRaw < localNetDebit || tokenTotalRaw > maxAllowedRaw) {
    return {
      ok: false,
      code: "CART_MANDATE_TAMPERED",
      reason: `HSP token_total_raw (${tokenTotalRaw}) outside allowed range [${localNetDebit}, ${maxAllowedRaw}]`,
      details: {
        token_total_raw: tokenTotalRaw.toString(),
        localNetDebitRaw: localNetDebit.toString(),
        maxAllowedRaw: maxAllowedRaw.toString(),
      },
    };
  }

  // Cross-check EIP-3009 embedded `to`, `from`, `value` directly against top-level fields
  if (exp.expectedProtocol === "eip3009") {
    const msg = reply.eip712.message;
    const msgTo = String(msg.to ?? "").toLowerCase();
    const msgFrom = String(msg.from ?? "").toLowerCase();
    const msgVal = BigInt(String(msg.value ?? "0"));
    if (msgTo !== exp.expectedPayTo.toLowerCase() || msgFrom !== debtorLc || msgVal !== tokenTotalRaw) {
      return {
        ok: false,
        code: "CART_MANDATE_TAMPERED",
        reason: "EIP-3009 signed message fields disagree with expected pay_to / payer / token_total_raw",
        details: { msgTo, msgFrom, msgVal: msgVal.toString() },
      };
    }
  }

  // 6. Verify payer wallet holds enough raw units (HSP Guide §5)
  if (exp.payerTokenBalanceRaw < tokenTotalRaw) {
    return {
      ok: false,
      code: "INSUFFICIENT_BALANCE",
      reason: `Payer balance (${exp.payerTokenBalanceRaw}) is below locked token_total_raw (${tokenTotalRaw})`,
      details: {
        payerTokenBalanceRaw: exp.payerTokenBalanceRaw.toString(),
        token_total_raw: tokenTotalRaw.toString(),
      },
    };
  }

  return {
    ok: true,
    data: {
      verifiedNetDebitRaw: localNetDebit,
      verifiedTokenTotalRaw: tokenTotalRaw,
    },
  };
}
