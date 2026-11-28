import { hashCanonical, verifyMerkleProof } from "./canonical.ts";
import { computeMultilateralNetting, hashNetLegLeaf } from "./netting.ts";
import type {
  AdmissionReceipt,
  HexAddress,
  HexHash,
  HspPreparePaymentReply,
  MerkleLeafProof,
  ObligationTicket,
  Verdict,
} from "./types.ts";

export const CANONICAL_PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
/** HSP's production relayer on HashKey Chain 177; the expected Permit2 spender unless overridden. */
export const HSP_PROD_RELAYER = "0x1aaA5E4371aAdf96bEfb5bd2Af4d896FD16915Ea";

/** The only EIP-712 schemas the debtor will sign. A reply with any other `types` is refused. */
export const CANONICAL_EIP712_TYPES: Record<
  "TransferWithAuthorization" | "PermitTransferFrom",
  Record<string, Array<{ name: string; type: string }>>
> = {
  TransferWithAuthorization: {
    TransferWithAuthorization: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
    ],
  },
  PermitTransferFrom: {
    TokenPermissions: [
      { name: "token", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    PermitTransferFrom: [
      { name: "permitted", type: "TokenPermissions" },
      { name: "spender", type: "address" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" },
    ],
  },
};

function typesMatchCanonical(
  primaryType: keyof typeof CANONICAL_EIP712_TYPES,
  types: Record<string, Array<{ name: string; type: string }>> | undefined,
): boolean {
  if (!types) return true; // signer falls back to the canonical schema
  const { EIP712Domain: _domain, ...rest } = types;
  return JSON.stringify(rest) === JSON.stringify(CANONICAL_EIP712_TYPES[primaryType]);
}

export interface FirewallExpectation {
  epochId: number;
  debtorAddress: HexAddress;
  expectedPayTo: HexAddress;
  expectedChainId: number;
  expectedTokenAddress: HexAddress;
  expectedProtocol: "eip3009" | "permit2";
  /** Optional override for Permit2 verifyingContract (defaults to Canonical Permit2) */
  expectedPermit2Address?: HexAddress;
  /**
   * Permit2 only: the one spender allowed to pull the funds (defaults to HSP's production relayer).
   * Permit2's signed message does not include the recipient; the spender picks it when executing,
   * so pinning the spender is what stops a valid signature from paying anyone else.
   */
  expectedPermit2Spender?: HexAddress;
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

  if (!typesMatchCanonical(expectedPrimary, reply.eip712.types)) {
    return {
      ok: false,
      code: "CART_MANDATE_TAMPERED",
      reason: `EIP-712 types for ${expectedPrimary} differ from the canonical schema the debtor signs`,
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

  // Cross-check EIP-3009 or Permit2 embedded signed message fields directly against top-level fields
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
  } else {
    // Permit2 (`PermitTransferFrom`) — used by HashKey Chain Mainnet (177) USDT
    const expectedPermit2 = (exp.expectedPermit2Address ?? CANONICAL_PERMIT2).toLowerCase();
    if (reply.eip712.domain.verifyingContract.toLowerCase() !== expectedPermit2) {
      return {
        ok: false,
        code: "CART_MANDATE_TAMPERED",
        reason: `Permit2 verifyingContract mismatch: expected ${expectedPermit2}, got ${reply.eip712.domain.verifyingContract}`,
      };
    }
    const msg = reply.eip712.message;
    const permitted = (msg.permitted ?? {}) as Record<string, unknown>;
    const permToken = String(permitted.token ?? "").toLowerCase();
    const permAmt = BigInt(String(permitted.amount ?? "0"));
    const deadline = BigInt(String(msg.deadline ?? "0"));
    const nowSec = BigInt(exp.nowUnix ?? Math.floor(Date.now() / 1000));
    const spender = String(msg.spender ?? "").toLowerCase();
    const expectedSpender = (exp.expectedPermit2Spender ?? HSP_PROD_RELAYER).toLowerCase();
    if (spender !== expectedSpender) {
      return {
        ok: false,
        code: "CART_MANDATE_TAMPERED",
        reason: `Permit2 spender ${msg.spender} is not the pinned HSP spender ${expectedSpender}`,
        details: { spender, expectedSpender },
      };
    }
    if (permToken !== exp.expectedTokenAddress.toLowerCase() || permAmt !== tokenTotalRaw) {
      return {
        ok: false,
        code: "CART_MANDATE_TAMPERED",
        reason: "Permit2 embedded permitted.token or permitted.amount disagrees with expected token / token_total_raw",
        details: { permToken, permAmt: permAmt.toString(), expectedToken: exp.expectedTokenAddress },
      };
    }
    if (deadline <= nowSec) {
      return {
        ok: false,
        code: "QUOTE_EXPIRED_30043",
        reason: `Permit2 deadline (${deadline}) already elapsed relative to now (${nowSec})`,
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

/**
 * Anti-Omission Completeness Verifier (run by BOTH debtors AND creditors before signing/accepting an epoch).
 * Every operator retains the coordinator-issued `AdmissionReceipt` for every ticket they sent or received.
 * Before accepting the coordinator's published epoch bundle, each operator independently checks:
 * 1. Recomputing canonical netting over `publishedTickets` reproduces the EXACT on-chain `epochRoot` & `excludedRoot`.
 * 2. Every `AdmissionReceipt` held by this participant is accounted for in `publishedTickets` with matching
 *    canonical `ticketHash` — either included in the finalized balance calculation OR carrying a deterministic
 *    SLA dispute reason inside `excludedRoot`.
 * If the coordinator silently drops even one accepted ticket (e.g. omitting a valid invoice owed to a creditor),
 * this verifier returns `TICKET_OMITTED_FROM_EPOCH` with the exact receipt evidence.
 */
export function verifyEpochCompleteness(params: {
  epochId: number;
  participantAddress: HexAddress;
  heldReceipts: AdmissionReceipt[];
  publishedTickets: ObligationTicket[];
  committedEpochRoot: HexHash;
  committedExcludedRoot: HexHash;
}): Verdict<{ verifiedReceiptsCount: number; validIncludedCount: number; disputedAccountedCount: number }> {
  const ids = new Set<string>();
  for (const t of params.publishedTickets) {
    if (ids.has(t.id)) {
      return { ok: false, code: "INVALID_TICKET", reason: `Published bundle lists ticket ${t.id} more than once` };
    }
    ids.add(t.id);
    if (t.epochId === params.epochId && t.status !== "FINALIZED" && t.status !== "DISPUTED") {
      return { ok: false, code: "INVALID_TICKET", reason: `Published ticket ${t.id} is ${t.status}, not a terminal state` };
    }
  }
  const { result } = computeMultilateralNetting(params.epochId, params.publishedTickets);
  if (
    result.epochRoot.toLowerCase() !== params.committedEpochRoot.toLowerCase() ||
    result.excludedRoot.toLowerCase() !== params.committedExcludedRoot.toLowerCase()
  ) {
    return {
      ok: false,
      code: "MERKLE_PROOF_MISMATCH",
      reason: "Published ticket bundle does not reproduce the on-chain committed epochRoot / excludedRoot",
      details: {
        computedEpochRoot: result.epochRoot,
        committedEpochRoot: params.committedEpochRoot,
        computedExcludedRoot: result.excludedRoot,
        committedExcludedRoot: params.committedExcludedRoot,
      },
    };
  }

  const byId = new Map(params.publishedTickets.map((t) => [t.id, t]));
  let validIncludedCount = 0;
  let disputedAccountedCount = 0;

  for (const r of params.heldReceipts) {
    if (r.epochId !== params.epochId) continue;
    const found = byId.get(r.ticketId);
    if (!found) {
      return {
        ok: false,
        code: "TICKET_OMITTED_FROM_EPOCH",
        reason: `Accepted ticket ${r.ticketId} (receiptSeq #${r.receiptSeq}) was silently omitted from epoch #${params.epochId}`,
        details: {
          participant: params.participantAddress,
          missingTicketId: r.ticketId,
          receiptSeq: r.receiptSeq,
          expectedTicketHash: r.ticketHash,
          chainedReceiptHash: r.chainedReceiptHash,
        },
      };
    }

    const foundHash = hashCanonical({
      id: found.id,
      epochId: found.epochId,
      payer: found.payer.toLowerCase(),
      payee: found.payee.toLowerCase(),
      amountRaw: found.amountRaw.toString(),
      nonce: found.nonce,
      slaHash: found.slaHash.toLowerCase(),
    });
    if (foundHash.toLowerCase() !== r.ticketHash.toLowerCase()) {
      return {
        ok: false,
        code: "TICKET_OMITTED_FROM_EPOCH",
        reason: `Ticket ${r.ticketId} in published bundle was altered relative to AdmissionReceipt #${r.receiptSeq}`,
        details: { ticketId: r.ticketId, expectedHash: r.ticketHash, foundHash },
      };
    }

    if (found.status === "DISPUTED") {
      // An exclusion must name the SLA rule it failed (e.g. "SLA_STALE_BLOCK: ..."), not just any text.
      if (!found.disputeReason || !/^SLA_[A-Z_]+: \S/.test(found.disputeReason)) {
        return {
          ok: false,
          code: "TICKET_OMITTED_FROM_EPOCH",
          reason: `Ticket ${r.ticketId} was excluded without a verifiable SLA dispute reason`,
        };
      }
      disputedAccountedCount += 1;
    } else {
      validIncludedCount += 1;
    }
  }

  return {
    ok: true,
    data: {
      verifiedReceiptsCount: validIncludedCount + disputedAccountedCount,
      validIncludedCount,
      disputedAccountedCount,
    },
  };
}
