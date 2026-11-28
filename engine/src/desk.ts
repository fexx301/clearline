import { CapacityReservationLedger, checkCover1Sizing } from "./admission.ts";
import { hashCanonical } from "./canonical.ts";
import { computeMultilateralNetting } from "./netting.ts";
import type { HexAddress, ObligationTicket, OperatorProfile } from "./types.ts";

/**
 * 5 separate operator wallets, run by us to simulate independent research vendors.
 * The chain data each agent reads (Blockscout, HashKey Mainnet 177 RPC, HSKSwap) is real and live.
 *
 * Notice the genuine cyclic vendor-to-vendor payments:
 * - AuditScan buys ABI/tx history from ChainFeed
 * - DepthSight buys safety scores from AuditScan
 * - ChainFeed buys cached liquidity snapshots from DepthSight
 * - Desk Broker buys specialist reports and receives SLA rebates back from vendors
 * Because these cycles cancel out, multilateral net settlement ($0.1820 = 29.3% of $0.6220 valid gross)
 * stays strictly below both gross per-call settlement AND plain end-of-day per-payee batching!
 */
export type OperatorAddressOverrides = Partial<Record<"desk" | "audit" | "depth" | "feed" | "veri", HexAddress>>;

export function buildSimulatedOperators(overrides?: OperatorAddressOverrides): OperatorProfile[] {
  const addrs: Record<"desk" | "audit" | "depth" | "feed" | "veri", HexAddress> = {
    desk: overrides?.desk ?? "0x1000000000000000000000000000000000000001",
    audit: overrides?.audit ?? "0x2000000000000000000000000000000000000002",
    depth: overrides?.depth ?? "0x3000000000000000000000000000000000000003",
    feed: overrides?.feed ?? "0x4000000000000000000000000000000000000004",
    veri: overrides?.veri ?? "0x5000000000000000000000000000000000000005",
  };
  const all = Object.values(addrs);
  const others = (self: HexAddress) => all.filter((a) => a !== self);

  return [
    {
      id: "desk",
      label: "Desk Broker",
      role: "Simulated client-facing research broker wallet",
      address: addrs.desk,
      initialMarginRaw: 50_000n, // $0.0500 bond -> backs up to $0.2000 net clearing
      defaultFundShareRaw: 30_000n, // $0.0300 -> 5 * $0.03 = $0.1500 Cover-1 Default Fund
      allowedCounterparties: others(addrs.desk),
    },
    {
      id: "audit",
      label: "AuditScan Labs",
      role: "Simulated security-vendor wallet (Blockscout verified source + audit)",
      address: addrs.audit,
      initialMarginRaw: 50_000n,
      defaultFundShareRaw: 30_000n,
      allowedCounterparties: others(addrs.audit),
    },
    {
      id: "depth",
      label: "DepthSight Quant",
      role: "Simulated liquidity-vendor wallet (HSKSwap slot0 & slippage)",
      address: addrs.depth,
      initialMarginRaw: 50_000n,
      defaultFundShareRaw: 30_000n,
      allowedCounterparties: others(addrs.depth),
    },
    {
      id: "feed",
      label: "ChainFeed Index",
      role: "Simulated data-vendor wallet (HashKey Chain 177 RPC & logs)",
      address: addrs.feed,
      initialMarginRaw: 50_000n,
      defaultFundShareRaw: 30_000n,
      allowedCounterparties: others(addrs.feed),
    },
    {
      id: "veri",
      label: "VeriCheck Compliance",
      role: "Simulated SLA-verifier wallet (schema, freshness & RPC truth checks)",
      address: addrs.veri,
      initialMarginRaw: 50_000n,
      defaultFundShareRaw: 30_000n,
      allowedCounterparties: others(addrs.veri),
    },
  ];
}

/**
 * Generates the exact 1:1 on-chain 24-call cyclic audit epoch:
 * - 24 attempted calls = $0.6540 gross (48 manual HSP approval clicks)
 * - 2 failed-SLA vendor deliverables struck pre-settlement = $0.0320 (~4.9% / ~5% of spend)
 * - 22 valid calls = $0.6220 gross
 * - 1 net HSP settlement = $0.1820 (29.3% of valid gross; 2 approval clicks instead of 48)
 */
export function buildCyclicAuditEpoch(
  epochId: number,
  nowUnix: number = Math.floor(Date.now() / 1000),
  addressOverrides?: OperatorAddressOverrides,
) {
  const operators = buildSimulatedOperators(addressOverrides);
  const byId = new Map(operators.map((o) => [o.id, o]));
  const byAddr = new Map(operators.map((o) => [o.address.toLowerCase(), o]));

  // Exact cyclic call schedule (sums strictly to $0.6540 attempted = $0.6220 valid + $0.0320 disputed;
  // net debtor: desk=$0.1820; net creditors: audit=$0.0660, depth=$0.0580, feed=$0.0350, veri=$0.0230).
  // Ordered in 3 realistic chronological waves so every sequential admission obeys the strict
  // pessimistic-debit theorem (<= 4x $0.0500 bond = $0.2000) without counting unfinalized credits.
  const rawSpec: Array<[string, string, string, bigint, string, "FINALIZED" | "DISPUTED", string?]> = [
    // Wave 1: Desk Broker dispatches initial due-diligence requests ($0.1550 <= $0.2000 cap)
    ["T01", "desk", "audit", 60_000n, "Verified Solidity ABI & proxy audit on Blockscout", "FINALIZED"],
    ["T02", "desk", "depth", 52_000n, "HSKSwap WHSK/USDT tick-depth & slippage brief", "FINALIZED"],
    ["T03", "desk", "feed", 25_000n, "HashKey Chain 177 live block & supply snapshot", "FINALIZED"],
    ["T04", "desk", "veri", 18_000n, "Deterministic SLA & freshness check bundle", "FINALIZED"],
    // Wave 2: Vendor-to-vendor cyclic cross-calls + SLA rebates back to Desk Broker
    // (These cycles cancel out in multilateral netting, unlike pay-every-call or end-of-day tabs)
    ["T05", "audit", "feed", 43_000n, "Historical contract tx & implementation logs", "FINALIZED"],
    ["T06", "audit", "veri", 24_000n, "Bytecode hash & Sourcify match verification", "FINALIZED"],
    ["T07", "audit", "desk", 14_000n, "Volume SLA rebate back to Desk Broker", "FINALIZED"],
    ["T08", "depth", "audit", 47_000n, "Pool token safety score for slippage model", "FINALIZED"],
    ["T09", "depth", "feed", 42_000n, "Last 50 HSKSwap Swap events & tick span", "FINALIZED"],
    ["T10", "depth", "veri", 25_000n, "Oracle timestamp staleness verification", "FINALIZED"],
    ["T11", "depth", "desk", 11_000n, "Latency SLA credit back to Desk Broker", "FINALIZED"],
    ["T12", "feed", "depth", 77_000n, "Cached tick-liquidity index for RPC subscribers", "FINALIZED"],
    ["T13", "feed", "audit", 24_000n, "Verified contract registry metadata lookup", "FINALIZED"],
    ["T14", "feed", "veri", 13_000n, "RPC quorum consistency attestation", "FINALIZED"],
    ["T15", "feed", "desk", 10_000n, "Query-bundle rebate to Desk Broker", "FINALIZED"],
    ["T16", "veri", "feed", 27_000n, "Reference block header & state root fetch", "FINALIZED"],
    ["T17", "veri", "audit", 16_000n, "Static-analysis rule signature lookup", "FINALIZED"],
    ["T18", "veri", "depth", 24_000n, "Live pool price sanity anchor", "FINALIZED"],
    ["T19", "veri", "desk", 4_000n, "Batch compliance fee rebate to Desk Broker", "FINALIZED"],
    // Wave 3: Follow-up Desk deep checks once Wave-2 rebates have finalized (Desk net -> -$0.1820)
    ["T20", "desk", "depth", 30_000n, "Cross-pool tail-risk & fee-tier stress simulation", "FINALIZED"],
    ["T21", "desk", "feed", 22_000n, "Historical whale transfer & mint event rollup", "FINALIZED"],
    ["T22", "desk", "veri", 14_000n, "Final evidence-bundle deterministic hash attestation", "FINALIZED"],
    // Wave 4: Two DISPUTED bad-SLA deliverables admitted within margin cap, then struck BEFORE netting
    // ($0.0320 = ~4.89% / ~5% of $0.6540 attempted spend prevented from ever moving!)
    [
      "T23",
      "desk",
      "feed",
      17_500n,
      "Stale RPC snapshot (>600s behind chain head)",
      "DISPUTED",
      "SLA_STALE_BLOCK: delivered block lagged the live chain head by about 640s (limit: 30s)",
    ],
    [
      "T24",
      "audit",
      "veri",
      14_500n,
      "Hallucinated ABI field not present in verified contract",
      "DISPUTED",
      "SLA_SCHEMA_MISMATCH: claimed function selector not found in live Blockscout bytecode",
    ],
  ];

  // Route every ticket through the serialized CapacityReservationLedger so every admission
  // atomically reserves debtor capacity (strict monotonic debtorSeq) and emits a hash-chained AdmissionReceipt.
  const ledger = new CapacityReservationLedger(operators);
  for (let i = 0; i < rawSpec.length; i++) {
    const [id, pId, rId, amountRaw, taskSummary, finalStatus, disputeReason] = rawSpec[i];
    const payer = byId.get(pId)!;
    const payee = byId.get(rId)!;
    const ticket: ObligationTicket = {
      id,
      epochId,
      payer: payer.address,
      payee: payee.address,
      amountRaw,
      nonce: i + 1,
      slaHash: hashCanonical({ id, taskSummary, epochId }),
      taskSummary,
      expiryUnix: nowUnix + 1800,
      status: "PENDING",
      disputeReason,
    };

    const expectedSeq = ledger.getExpectedDebtorSeq(payer.address);
    const verdict = ledger.reserveAndAdmit(ticket, expectedSeq, nowUnix);
    if (!verdict.ok) {
      throw new Error(`Demo ticket ${id} unexpectedly refused: ${verdict.code} — ${verdict.reason}`);
    }
    if (finalStatus === "FINALIZED") {
      ledger.finalizeTicket(id);
    } else {
      ledger.disputeTicket(id, disputeReason ?? "SLA_FAILED: no reason recorded");
    }
  }

  const admitted = ledger.getTickets();
  const receipts = ledger.getReceipts();
  const cover1 = checkCover1Sizing(operators);
  const { result, debtorProofs, creditorProofs } = computeMultilateralNetting(epochId, admitted);

  // Count distinct directed (payer -> payee) pairs for honest End-of-Day Tab comparison
  const distinctPairs = new Set(
    admitted.filter((t) => t.status !== "DISPUTED").map((t) => `${t.payer.toLowerCase()}->${t.payee.toLowerCase()}`),
  );

  return {
    operators,
    tickets: admitted,
    receipts,
    ledger,
    cover1,
    netting: result,
    debtorProofs,
    creditorProofs,
    endOfDayTabPairs: distinctPairs.size,
  };
}
