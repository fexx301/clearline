import type { HexAddress, ObligationTicket, OperatorProfile, Verdict } from "./types.ts";

export const MARGIN_MULTIPLIER = 4n; // 25% reusable Initial Margin bond: $0.05 bond backs up to $0.20 net clearing.

export interface MarginSnapshot {
  address: HexAddress;
  initialMarginRaw: bigint;
  maxNetDebitRaw: bigint;
  /** Outflows counted immediately at PENDING or FINALIZED (pessimistic debit) */
  allOutflowsRaw: bigint;
  /** Inflows counted ONLY once FINALIZED (optimistic credit forbidden until verified) */
  finalizedInflowsRaw: bigint;
  worstCaseNetDebitRaw: bigint;
  remainingCapacityRaw: bigint;
}

/**
 * Computes intraday pessimistic-debit / finalized-only-credit exposure for an operator.
 * Theorem: because DISPUTED tickets are excluded and unverified PENDING inflows do NOT offset
 * outflows, no later dispute can ever push worstCaseNetDebit above the admitted margin cap.
 */
export function computeMarginSnapshot(
  operator: OperatorProfile,
  existingTickets: ObligationTicket[],
): MarginSnapshot {
  const addr = operator.address.toLowerCase();
  let allOutflowsRaw = 0n;
  let finalizedInflowsRaw = 0n;

  for (const t of existingTickets) {
    if (t.status === "DISPUTED") continue;
    if (t.payer.toLowerCase() === addr) {
      // Pessimistic debit: PENDING and FINALIZED outflows debit capacity immediately
      allOutflowsRaw += t.amountRaw;
    }
    if (t.payee.toLowerCase() === addr && t.status === "FINALIZED") {
      // Finalized-only credit: only SLA-verified FINALIZED inflows offset exposure
      finalizedInflowsRaw += t.amountRaw;
    }
  }

  const maxNetDebitRaw = operator.frozen ? 0n : operator.initialMarginRaw * MARGIN_MULTIPLIER;
  const worstCaseNetDebitRaw =
    allOutflowsRaw > finalizedInflowsRaw ? allOutflowsRaw - finalizedInflowsRaw : 0n;
  const remainingCapacityRaw =
    maxNetDebitRaw > worstCaseNetDebitRaw ? maxNetDebitRaw - worstCaseNetDebitRaw : 0n;

  return {
    address: operator.address,
    initialMarginRaw: operator.initialMarginRaw,
    maxNetDebitRaw,
    allOutflowsRaw,
    finalizedInflowsRaw,
    worstCaseNetDebitRaw,
    remainingCapacityRaw,
  };
}

/**
 * Deterministic pre-trade admission gate enforcing:
 * 1. Operator not frozen (e.g. prior default)
 * 2. Human Decision #2 ("With whom"): mutual counterparty allowlist
 * 3. Human Decision #1 ("How much risk"): 25% reusable bond cap under pessimistic-debit accounting
 */
export function admitObligationTicket(
  candidate: ObligationTicket,
  operatorsByAddr: Map<string, OperatorProfile>,
  existingTickets: ObligationTicket[],
): Verdict<MarginSnapshot> {
  const payerKey = candidate.payer.toLowerCase();
  const payeeKey = candidate.payee.toLowerCase();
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

  const projected = computeMarginSnapshot(payer, [...existingTickets, { ...candidate, status: "PENDING" }]);
  if (projected.worstCaseNetDebitRaw > projected.maxNetDebitRaw) {
    return {
      ok: false,
      code: "MARGIN_CAP_EXCEEDED",
      reason: `Projected worst-case net debit (${projected.worstCaseNetDebitRaw}) exceeds 4x bond cap (${projected.maxNetDebitRaw})`,
      details: {
        payer: payer.address,
        ticketAmountRaw: candidate.amountRaw.toString(),
        projectedWorstCaseNetDebitRaw: projected.worstCaseNetDebitRaw.toString(),
        maxNetDebitRaw: projected.maxNetDebitRaw.toString(),
        initialMarginRaw: payer.initialMarginRaw.toString(),
      },
    };
  }

  return { ok: true, data: projected };
}

/**
 * Checks Cover-1 Default Fund sizing rule:
 * defaultFund >= max_i(maxNetDebit_i - initialMargin_i) = 3 * max_i(initialMargin_i)
 */
export function checkCover1Sizing(operators: OperatorProfile[]): {
  totalDefaultFundRaw: bigint;
  largestSingleUncoveredCapRaw: bigint;
  cover1Satisfied: boolean;
} {
  let totalDefaultFundRaw = 0n;
  let largestSingleUncoveredCapRaw = 0n;
  for (const op of operators) {
    totalDefaultFundRaw += op.defaultFundShareRaw;
    if (!op.frozen) {
      const uncoveredCap = op.initialMarginRaw * (MARGIN_MULTIPLIER - 1n);
      if (uncoveredCap > largestSingleUncoveredCapRaw) {
        largestSingleUncoveredCapRaw = uncoveredCap;
      }
    }
  }
  return {
    totalDefaultFundRaw,
    largestSingleUncoveredCapRaw,
    cover1Satisfied: totalDefaultFundRaw >= largestSingleUncoveredCapRaw,
  };
}
