import { hashCanonical } from "./canonical.ts";
import { type SignedObligationTicket, verifyObligationTicketSignature } from "./ticketAuth.ts";
import type { AdmissionReceipt, HexAddress, HexHash, ObligationTicket, OperatorProfile, Verdict } from "./types.ts";

export const MARGIN_MULTIPLIER = 4n; // 25% reusable Initial Margin bond: $0.05 bond backs up to $0.20 net clearing.

export interface MarginSnapshot {
  address: HexAddress;
  initialMarginRaw: bigint;
  /** 4x bond ceiling before Cover-1 pool throttling */
  bondCapRaw: bigint;
  /** Effective cap after post-default Cover-1 auto-throttle: min(4 * bond, bond + availableDefaultFund) */
  maxNetDebitRaw: bigint;
  /** Outflows counted immediately at PENDING or FINALIZED (pessimistic debit) */
  allOutflowsRaw: bigint;
  /** Inflows counted ONLY once FINALIZED (optimistic credit forbidden until verified) */
  finalizedInflowsRaw: bigint;
  worstCaseNetDebitRaw: bigint;
  remainingCapacityRaw: bigint;
  throttledByDefaultFund: boolean;
}

/**
 * Computes intraday pessimistic-debit / finalized-only-credit exposure for an operator,
 * incorporating the post-default Cover-1 auto-throttle:
 *   effectiveCap = min(4 * initialMargin, initialMargin + availableDefaultFundRaw).
 *
 * When availableDefaultFundRaw is omitted, assumes a fully funded Cover-1 pool (>= 3 * initialMargin).
 */
export function computeMarginSnapshot(
  operator: OperatorProfile,
  existingTickets: ObligationTicket[],
  availableDefaultFundRaw?: bigint,
): MarginSnapshot {
  const addr = operator.address.toLowerCase();
  let allOutflowsRaw = 0n;
  let finalizedInflowsRaw = 0n;

  for (const t of existingTickets) {
    if (t.status === "DISPUTED") continue;
    if (t.payer.toLowerCase() === addr) {
      // Pessimistic debit: PENDING and FINALIZED outflows reserve capacity immediately
      allOutflowsRaw += t.amountRaw;
    }
    if (t.payee.toLowerCase() === addr && t.status === "FINALIZED") {
      // Finalized-only credit: only SLA-verified FINALIZED inflows offset exposure
      finalizedInflowsRaw += t.amountRaw;
    }
  }

  const bondCapRaw = operator.frozen ? 0n : operator.initialMarginRaw * MARGIN_MULTIPLIER;
  const cover1CapRaw =
    operator.frozen
      ? 0n
      : availableDefaultFundRaw !== undefined
        ? operator.initialMarginRaw + availableDefaultFundRaw
        : bondCapRaw;
  const maxNetDebitRaw = bondCapRaw < cover1CapRaw ? bondCapRaw : cover1CapRaw;
  const throttledByDefaultFund = !operator.frozen && cover1CapRaw < bondCapRaw;

  const worstCaseNetDebitRaw =
    allOutflowsRaw > finalizedInflowsRaw ? allOutflowsRaw - finalizedInflowsRaw : 0n;
  const remainingCapacityRaw =
    maxNetDebitRaw > worstCaseNetDebitRaw ? maxNetDebitRaw - worstCaseNetDebitRaw : 0n;

  return {
    address: operator.address,
    initialMarginRaw: operator.initialMarginRaw,
    bondCapRaw,
    maxNetDebitRaw,
    allOutflowsRaw,
    finalizedInflowsRaw,
    worstCaseNetDebitRaw,
    remainingCapacityRaw,
    throttledByDefaultFund,
  };
}

/**
 * Deterministic pre-trade admission gate enforcing:
 * 1. Operator not frozen (e.g. prior default)
 * 2. Human Decision #2 ("With whom"): mutual counterparty allowlist
 * 3. Human Decision #1 ("How much risk"): 25% reusable bond cap under pessimistic-debit accounting
 * 4. Post-Default Cover-1 Auto-Throttle: rejects new uncovered exposure exceeding remaining Default Fund
 *    until operators replenish the pool.
 */
export function admitObligationTicket(
  candidate: ObligationTicket,
  operatorsByAddr: Map<string, OperatorProfile>,
  existingTickets: ObligationTicket[],
  availableDefaultFundRaw?: bigint,
  nowUnix: number = Math.floor(Date.now() / 1000),
): Verdict<MarginSnapshot> {
  if (candidate.expiryUnix <= nowUnix) {
    return {
      ok: false,
      code: "INVALID_TICKET",
      reason: `Ticket ${candidate.id} expired at ${candidate.expiryUnix} (now ${nowUnix})`,
    };
  }
  if (candidate.amountRaw <= 0n) {
    return {
      ok: false,
      code: "INVALID_TICKET",
      reason: `Ticket ${candidate.id} amountRaw must be strictly positive (got ${candidate.amountRaw})`,
    };
  }
  const payerKey = candidate.payer.toLowerCase();
  const payeeKey = candidate.payee.toLowerCase();
  if (payerKey === payeeKey) {
    return {
      ok: false,
      code: "INVALID_TICKET",
      reason: `Ticket ${candidate.id} cannot pay itself (${candidate.payer})`,
    };
  }
  if (existingTickets.some((t) => t.id === candidate.id)) {
    return {
      ok: false,
      code: "INVALID_TICKET",
      reason: `Duplicate ticket id ${candidate.id} already admitted`,
    };
  }
  const payer = operatorsByAddr.get(payerKey);
  const payee = operatorsByAddr.get(payeeKey);

  if (!payer || !payee) {
    return {
      ok: false,
      code: "COUNTERPARTY_NOT_ALLOWED",
      reason: "Unknown payer or payee operator wallet",
      details: { payer: candidate.payer, payee: candidate.payee },
    };
  }

  if (payer.frozen) {
    return {
      ok: false,
      code: "OPERATOR_FROZEN",
      reason: `Operator ${payer.label} is frozen and cannot open new obligations`,
      details: { payer: payer.address },
    };
  }

  const payerAllows = payer.allowedCounterparties.some((a) => a.toLowerCase() === payeeKey);
  const payeeAllows = payee.allowedCounterparties.some((a) => a.toLowerCase() === payerKey);
  if (!payerAllows || !payeeAllows) {
    return {
      ok: false,
      code: "COUNTERPARTY_NOT_ALLOWED",
      reason: `Counterparty pair (${payer.label} -> ${payee.label}) is not mutually allowlisted`,
      details: { payer: payer.address, payee: payee.address },
    };
  }

  const projected = computeMarginSnapshot(
    payer,
    [...existingTickets, { ...candidate, status: "PENDING" }],
    availableDefaultFundRaw,
  );

  if (projected.worstCaseNetDebitRaw > projected.bondCapRaw) {
    return {
      ok: false,
      code: "MARGIN_CAP_EXCEEDED",
      reason: `Projected worst-case net debit (${projected.worstCaseNetDebitRaw}) exceeds 4x bond cap (${projected.bondCapRaw})`,
      details: {
        payer: payer.address,
        ticketAmountRaw: candidate.amountRaw.toString(),
        projectedWorstCaseNetDebitRaw: projected.worstCaseNetDebitRaw.toString(),
        bondCapRaw: projected.bondCapRaw.toString(),
        initialMarginRaw: payer.initialMarginRaw.toString(),
      },
    };
  }

  if (projected.worstCaseNetDebitRaw > projected.maxNetDebitRaw) {
    const uncovered = projected.worstCaseNetDebitRaw - payer.initialMarginRaw;
    return {
      ok: false,
      code: "COVER1_POOL_UNDERFUNDED",
      reason: `Post-default Cover-1 auto-throttle: uncovered exposure (${uncovered}) exceeds remaining Default Fund (${availableDefaultFundRaw ?? 0n}); replenish fund or keep net debit <= ${projected.maxNetDebitRaw}`,
      details: {
        payer: payer.address,
        projectedWorstCaseNetDebitRaw: projected.worstCaseNetDebitRaw.toString(),
        effectiveCover1CapRaw: projected.maxNetDebitRaw.toString(),
        availableDefaultFundRaw: (availableDefaultFundRaw ?? 0n).toString(),
      },
    };
  }

  return { ok: true, data: projected };
}

/**
 * Serialized per-debtor capacity reservation ledger & Admission Receipt issuer.
 * Solves two production clearinghouse integrity requirements:
 * 1. Concurrent capacity reservation: every outbound ticket must carry the debtor's next monotonic
 *    `debtorSeq` (starting at 1). Two racing tickets claiming the same capacity or stale sequence
 *    cannot both commit — the second fails deterministically with `CONCURRENT_CAPACITY_CONFLICT`.
 * 2. Anti-omission completeness: every admitted ticket produces a hash-chained `AdmissionReceipt`
 *    delivered to BOTH payer and payee, enabling independent verification at epoch close that no
 *    accepted ticket was silently dropped by the coordinator.
 */
export class CapacityReservationLedger {
  private readonly operatorsByAddr: Map<string, OperatorProfile>;
  private availableDefaultFundRaw: bigint;
  private readonly tickets: ObligationTicket[] = [];
  private readonly receipts: AdmissionReceipt[] = [];
  private readonly nextDebtorSeq = new Map<string, number>();
  private lastChainedHash: HexHash = ("0x" + "00".repeat(32)) as HexHash;

  constructor(operators: OperatorProfile[], availableDefaultFundRaw?: bigint) {
    this.operatorsByAddr = new Map(operators.map((o) => [o.address.toLowerCase(), o]));
    this.availableDefaultFundRaw =
      availableDefaultFundRaw ?? operators.reduce((acc, o) => acc + o.defaultFundShareRaw, 0n);
  }

  public getAvailableDefaultFundRaw(): bigint {
    return this.availableDefaultFundRaw;
  }

  public setAvailableDefaultFundRaw(newFundRaw: bigint): void {
    this.availableDefaultFundRaw = newFundRaw;
  }

  public getExpectedDebtorSeq(payer: HexAddress): number {
    return this.nextDebtorSeq.get(payer.toLowerCase()) ?? 1;
  }

  /** Copies: callers can never mutate an admitted ticket or receipt in place. */
  public getTickets(): ObligationTicket[] {
    return this.tickets.map((t) => ({ ...t }));
  }

  public getReceipts(): AdmissionReceipt[] {
    return this.receipts.map((r) => ({ ...r }));
  }

  public getReceiptsFor(participant: HexAddress): AdmissionReceipt[] {
    const lc = participant.toLowerCase();
    return this.receipts.filter((r) => r.payer.toLowerCase() === lc || r.payee.toLowerCase() === lc).map((r) => ({ ...r }));
  }

  /** Atomically reserves debtor capacity for `candidate` using strict per-debtor monotonic `debtorSeq`. */
  public reserveAndAdmit(
    candidate: ObligationTicket,
    debtorSeq: number,
    nowUnix: number = Math.floor(Date.now() / 1000),
  ): Verdict<{ snapshot: MarginSnapshot; receipt: AdmissionReceipt }> {
    const payerKey = candidate.payer.toLowerCase();
    const expectedSeq = this.getExpectedDebtorSeq(candidate.payer);

    if (debtorSeq !== expectedSeq) {
      return {
        ok: false,
        code: "CONCURRENT_CAPACITY_CONFLICT",
        reason: `Debtor ${candidate.payer} supplied stale or racing sequence ${debtorSeq} (expected ${expectedSeq}); concurrent capacity double-booking refused`,
        details: {
          payer: candidate.payer,
          suppliedDebtorSeq: debtorSeq,
          expectedDebtorSeq: expectedSeq,
          ticketId: candidate.id,
        },
      };
    }

    const admission = admitObligationTicket(
      candidate,
      this.operatorsByAddr,
      this.tickets,
      this.availableDefaultFundRaw,
      nowUnix,
    );
    if (!admission.ok) return admission;

    // Commit reservation synchronously and increment debtor sequence before returning receipt
    const stored: ObligationTicket = { ...candidate, status: "PENDING" };
    this.tickets.push(stored);
    this.nextDebtorSeq.set(payerKey, expectedSeq + 1);

    const ticketHash = hashCanonical({
      id: stored.id,
      epochId: stored.epochId,
      payer: stored.payer.toLowerCase(),
      payee: stored.payee.toLowerCase(),
      amountRaw: stored.amountRaw.toString(),
      nonce: stored.nonce,
      slaHash: stored.slaHash.toLowerCase(),
    });
    const receiptSeq = this.receipts.length + 1;
    const chainedReceiptHash = hashCanonical({
      prev: this.lastChainedHash,
      receiptSeq,
      debtorSeq,
      ticketHash,
    });
    this.lastChainedHash = chainedReceiptHash;

    const receipt: AdmissionReceipt = {
      receiptSeq,
      debtorSeq,
      epochId: stored.epochId,
      ticketId: stored.id,
      payer: stored.payer,
      payee: stored.payee,
      amountRaw: stored.amountRaw,
      ticketHash,
      chainedReceiptHash,
      issuedAtUnix: nowUnix,
    };
    this.receipts.push(receipt);

    return { ok: true, data: { snapshot: admission.data, receipt } };
  }

  /** Signed admission path: refuses any ticket not signed by its own payer (FORGED_TICKET_SIGNATURE), then reserves capacity. */
  public async reserveAndAdmitSigned(
    signed: SignedObligationTicket,
    debtorSeq: number,
    nowUnix?: number,
  ): Promise<Verdict<{ snapshot: MarginSnapshot; receipt: AdmissionReceipt }>> {
    // Snapshot first, so the caller can't change the ticket between signature check and admission.
    const snapshot: SignedObligationTicket = { ...signed, ticket: { ...signed.ticket } };
    const auth = await verifyObligationTicketSignature(snapshot);
    if (!auth.ok) return auth;
    return this.reserveAndAdmit(snapshot.ticket, debtorSeq, nowUnix);
  }

  /** PENDING -> FINALIZED only; a terminal ticket never changes again (other reservations rely on it). */
  public finalizeTicket(ticketId: string): void {
    const t = this.pendingTicket(ticketId);
    t.status = "FINALIZED";
  }

  /** PENDING -> DISPUTED only, with a reason naming the SLA rule (e.g. "SLA_STALE_BLOCK: ..."). */
  public disputeTicket(ticketId: string, disputeReason: string): void {
    if (!/^SLA_[A-Z_]+: \S/.test(disputeReason)) {
      throw new Error(`Dispute reason must name the failed SLA rule ("SLA_<RULE>: details"), got "${disputeReason}"`);
    }
    const t = this.pendingTicket(ticketId);
    t.status = "DISPUTED";
    t.disputeReason = disputeReason;
  }

  private pendingTicket(ticketId: string): ObligationTicket {
    const t = this.tickets.find((x) => x.id === ticketId);
    if (!t) throw new Error(`Unknown ticketId: ${ticketId}`);
    if (t.status !== "PENDING") throw new Error(`Ticket ${ticketId} is already ${t.status}; terminal tickets are immutable`);
    return t;
  }
}

/**
 * Checks Cover-1 Default Fund sizing rule:
 * defaultFund >= max_i(maxNetDebit_i - initialMargin_i) = 3 * max_i(initialMargin_i)
 */
export function checkCover1Sizing(operators: OperatorProfile[], overrideTotalFundRaw?: bigint): {
  totalDefaultFundRaw: bigint;
  largestSingleUncoveredCapRaw: bigint;
  peakWorkingCapitalRaw: bigint;
  cover1Satisfied: boolean;
} {
  let totalDefaultFundRaw = 0n;
  let totalInitialMarginRaw = 0n;
  let largestSingleUncoveredCapRaw = 0n;
  for (const op of operators) {
    totalDefaultFundRaw += op.defaultFundShareRaw;
    totalInitialMarginRaw += op.initialMarginRaw;
    if (!op.frozen) {
      const uncoveredCap = op.initialMarginRaw * (MARGIN_MULTIPLIER - 1n);
      if (uncoveredCap > largestSingleUncoveredCapRaw) {
        largestSingleUncoveredCapRaw = uncoveredCap;
      }
    }
  }
  const effectiveFund = overrideTotalFundRaw ?? totalDefaultFundRaw;
  return {
    totalDefaultFundRaw: effectiveFund,
    largestSingleUncoveredCapRaw,
    peakWorkingCapitalRaw: totalInitialMarginRaw + effectiveFund,
    cover1Satisfied: effectiveFund >= largestSingleUncoveredCapRaw,
  };
}
