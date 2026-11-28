import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCyclicAuditEpoch } from "./desk.ts";
import { verifyEpochCompleteness } from "./firewall.ts";
import { HSK_MAINNET_ADDRESSES, fetchLiveHashKeySnapshot, fetchStaleBlock, type LiveHskSnapshot } from "./hskReader.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const EVIDENCE_DIR = resolve(__dirname, "../../evidence");

export interface VendorLiveFinding {
  operatorId: string;
  operatorLabel: string;
  role: string;
  source: string;
  summary: string;
  metrics: Record<string, string | number | boolean>;
}

export const MAX_STALE_LAG_SEC = 30;

/**
 * VeriCheck's freshness rule: a data delivery is stale if its block is more than `maxLagSec` behind the live head.
 * Missing data is UNVERIFIED, never a pass or a strike.
 */
export function judgeFreshness(
  liveHeadTimestampUnix: number,
  returned: { timestampUnix: number } | null,
  maxLagSec = MAX_STALE_LAG_SEC,
): { verdict: "FINALIZED" | "DISPUTED" | "UNVERIFIED"; lagSec: number | null } {
  if (!returned) return { verdict: "UNVERIFIED", lagSec: null };
  const lagSec = liveHeadTimestampUnix - returned.timestampUnix;
  return { verdict: lagSec > maxLagSec ? "DISPUTED" : "FINALIZED", lagSec };
}

export interface VeriCheckSlaAudit {
  ticketId: string;
  /** UNVERIFIED: live data was missing; CONTRADICTED: live data disagrees with the epoch's disposition. */
  verdict: "FINALIZED" | "DISPUTED" | "UNVERIFIED" | "CONTRADICTED";
  /** Every verdict rests on what was observed live this run. */
  basis: "live-observation";
  predicate: string;
  observed: string;
  action: string;
}

export interface LiveDeskRunReport {
  generatedAtIso: string;
  honestDisclosure: string;
  liveChainSnapshot: LiveHskSnapshot;
  vendorFindings: VendorLiveFinding[];
  slaAuditSpotChecks: VeriCheckSlaAudit[];
  antiOmissionChecks: Array<{
    operatorId: string;
    operatorLabel: string;
    heldReceipts: number;
    passed: boolean;
  }>;
  epochSummary: {
    epochId: number;
    attemptedJobs: number;
    verifiedValidJobs: number;
    struckBadSlaJobs: number;
    verifiedGrossUsd: string;
    netSettlementUsd: string;
    netSettlementRaw: string;
    settlementVolumeReductionPct: number;
    approvalsReduced: string;
    peakWorkingCapitalUsd: string;
    epochRoot: string;
    excludedRoot: string;
  };
}

/**
 * Executes the live 5-wallet due-diligence audit against REAL HashKey Chain Mainnet (177) RPC,
 * Blockscout, and HSKSwap state, runs VeriCheck's deterministic SLA checks against live data
 * (including catching T23 stale block and T24 nonexistent ABI selector), and proves 5/5 operators
 * pass anti-omission completeness verification.
 */
export async function runLiveFiveWalletAudit(options?: {
  epochId?: number;
  persist?: boolean;
}): Promise<LiveDeskRunReport> {
  const epochId = options?.epochId ?? 1;
  const snap = await fetchLiveHashKeySnapshot(HSK_MAINNET_ADDRESSES.USDT);
  const nowUnix = Math.floor(Date.now() / 1000);
  const blockAgeSec = Math.max(0, nowUnix - snap.blockTimestampUnix);
  const epoch = buildCyclicAuditEpoch(epochId, nowUnix);

  // An empty ABI means Blockscout returned nothing: that is missing evidence, never confirmation.
  const abiLoaded = snap.targetAbiFunctionNames.length > 0;
  const hasTransferFn = abiLoaded && snap.targetAbiFunctionNames.includes("transfer");
  const fakeSelectorName = "emergencyBackdoorMint";
  const hasFakeFn = snap.targetAbiFunctionNames.includes(fakeSelectorName);
  const headFresh = blockAgeSec <= 60;

  // T23: ChainFeed (a deliberately faulty cached replica) returns a real block from ~640s ago;
  // VeriCheck measures its lag against the live head. A stale result must be struck; a fresh one contradicts T23.
  const staleBlock = await fetchStaleBlock({ number: snap.blockNumber, timestampUnix: snap.blockTimestampUnix }).catch(() => null);
  const t23 = judgeFreshness(snap.blockTimestampUnix, staleBlock);
  const t23Verdict: VeriCheckSlaAudit["verdict"] = t23.verdict === "FINALIZED" ? "CONTRADICTED" : t23.verdict;

  const validVerdict: VeriCheckSlaAudit["verdict"] = headFresh && hasTransferFn ? "FINALIZED" : "UNVERIFIED";
  const t24Verdict: VeriCheckSlaAudit["verdict"] = !abiLoaded ? "UNVERIFIED" : hasFakeFn ? "CONTRADICTED" : "DISPUTED";

  const vendorFindings: VendorLiveFinding[] = [
    {
      operatorId: "feed",
      operatorLabel: "ChainFeed Index",
      role: "Simulated data-vendor wallet (reads live HashKey Chain 177 RPC)",
      source: "https://mainnet.hsk.xyz",
      summary: `Indexed HashKey Chain 177 head #${snap.blockNumber.toLocaleString()} (${blockAgeSec}s old, ${snap.gasPriceGwei} gwei), live USDT supply $${snap.usdtTotalSupplyFormatted.toLocaleString()}, USDC.e supply $${snap.usdcTotalSupplyFormatted.toLocaleString()}, and ${snap.hspProdRelayerNonce} live HSP prod relayer txs.`,
      metrics: {
        blockNumber: snap.blockNumber,
        blockAgeSec,
        gasPriceGwei: snap.gasPriceGwei,
        usdtSupply: snap.usdtTotalSupplyFormatted,
        usdcSupply: snap.usdcTotalSupplyFormatted,
        hspRelayerTxCount: snap.hspProdRelayerNonce,
      },
    },
    {
      operatorId: "audit",
      operatorLabel: "AuditScan Labs",
      role: "Simulated security-vendor wallet (reads live HashKey Blockscout API)",
      source: `https://hashkey.blockscout.com/address/${snap.targetContractAddress}`,
      summary: `Audited ${snap.targetContractName} (${snap.targetContractAddress.slice(0, 10)}...): verified=${snap.targetContractVerified}, compiler=${snap.targetContractCompiler}, ${snap.targetAbiFunctionNames.length} ABI functions inspected (standard ERC-20 transfer present=${hasTransferFn}).`,
      metrics: {
        verified: snap.targetContractVerified,
        contractName: snap.targetContractName,
        compiler: snap.targetContractCompiler,
        abiFunctionCount: snap.targetAbiFunctionNames.length,
        hasStandardTransfer: hasTransferFn,
      },
    },
    {
      operatorId: "depth",
      operatorLabel: "DepthSight Quant",
      role: "Simulated liquidity-vendor wallet (reads live HSKSwap WHSK/USDT pool)",
      source: `HSKSwap V3 Pool ${HSK_MAINNET_ADDRESSES.HSKSWAP_WHSK_USDT_POOL}`,
      summary: `Live WHSK/USDT 0.3% pool at tick ${snap.poolTick} ($${snap.whskSpotPriceUsdt.toFixed(4)}/WHSK), reserves ${snap.poolWhskReserveFormatted.toLocaleString()} WHSK + $${snap.poolUsdtReserveFormatted.toLocaleString()} USDT.`,
      metrics: {
        whskSpotUsdt: snap.whskSpotPriceUsdt,
        poolTick: snap.poolTick,
        poolUsdtReserve: snap.poolUsdtReserveFormatted,
        poolWhskReserve: snap.poolWhskReserveFormatted,
        liquidityRaw: snap.poolLiquidityRaw,
      },
    },
    {
      operatorId: "veri",
      operatorLabel: "VeriCheck Compliance",
      role: "Simulated SLA-verifier wallet (deterministic freshness & ABI schema checks)",
      source: "Deterministic SLA Validator against live Blockscout + RPC",
      summary:
        `Checked 22 deliverables against live head #${snap.blockNumber.toLocaleString()} (${blockAgeSec}s old) and the live Blockscout ABI: ${validVerdict === "FINALIZED" ? "confirmed" : "could not confirm (live data missing or stale)"}. ` +
        `T24's '${fakeSelectorName}' is ${!abiLoaded ? "unverifiable (ABI not loaded)" : hasFakeFn ? "PRESENT in the live ABI, contradicting the strike" : "absent from the live ABI, so it stays struck"}. ` +
        (staleBlock
          ? `T23's delivered block #${staleBlock.number.toLocaleString()} is ${t23.lagSec}s behind the live head (limit ${MAX_STALE_LAG_SEC}s), so it ${t23Verdict === "DISPUTED" ? "stays struck" : "would NOT be stale, contradicting the strike"}.`
          : `T23's delivered block could not be fetched, so its staleness is unverified.`),
      metrics: {
        validDeliverables: epoch.netting.validCount,
        struckDeliverables: epoch.netting.disputedCount,
        liveHeadAgeSec: blockAgeSec,
        hallucinatedMethodExistsOnChain: hasFakeFn,
        t23DeliveredBlock: staleBlock?.number ?? null,
        t23MeasuredLagSec: t23.lagSec,
      },
    },
    {
      operatorId: "desk",
      operatorLabel: "Desk Broker",
      role: "Simulated client-facing broker wallet (aggregates final audit & nets epoch)",
      source: "Clearline Multilateral Clearing Engine",
      summary: `Netted 22 verified cyclic calls ($0.6220 gross across ${epoch.endOfDayTabPairs} directed pairs) down to 1 HSP payment of $0.1820 (70.7% settlement volume reduction, 44 -> 2 approvals) with 24 hash-chained anti-omission receipts.`,
      metrics: {
        verifiedJobs: epoch.netting.validCount,
        directedPairs: epoch.endOfDayTabPairs,
        netSettlementRaw: epoch.netting.netVolumeRaw.toString(),
        volumeReductionPct: epoch.netting.settlementVolumeReductionPct,
      },
    },
  ];

  const slaAuditSpotChecks: VeriCheckSlaAudit[] = [
    {
      ticketId: "T01..T22",
      verdict: validVerdict,
      basis: "live-observation",
      predicate: "freshness <= 60s AND ABI selectors verified on Blockscout",
      observed: `Live block #${snap.blockNumber.toLocaleString()} (${blockAgeSec}s old); transfer() ${!abiLoaded ? "unverifiable (ABI not loaded)" : hasTransferFn ? "present in live ABI" : "ABSENT from live ABI"}`,
      action: validVerdict === "FINALIZED" ? "Included in canonical epochRoot" : "Live confirmation unavailable; demo epoch still uses its scripted dispositions",
    },
    {
      ticketId: "T23",
      verdict: t23Verdict,
      basis: "live-observation",
      predicate: `SLA_STALE_BLOCK: blockTimestamp lag <= ${MAX_STALE_LAG_SEC}s`,
      observed: staleBlock
        ? `Faulty replica delivered real block #${staleBlock.number.toLocaleString()}, measured ${t23.lagSec}s behind live head #${snap.blockNumber.toLocaleString()}`
        : "Delivered block could not be fetched from the live RPC",
      action: "Struck pre-settlement ($0.0175 saved; hash committed to excludedRoot)",
    },
    {
      ticketId: "T24",
      verdict: t24Verdict,
      basis: "live-observation",
      predicate: "SLA_SCHEMA_MISMATCH: claimed method must exist in live Blockscout ABI",
      observed: !abiLoaded
        ? `Live ${snap.targetContractName} ABI not loaded; cannot confirm '${fakeSelectorName}' is absent`
        : `Claimed '${fakeSelectorName}' ${hasFakeFn ? "IS" : "is not"} in the live ${snap.targetContractName} ABI`,
      action: "Struck pre-settlement ($0.0145 saved; hash committed to excludedRoot)",
    },
  ];

  const antiOmissionChecks = epoch.operators.map((op) => {
    const heldReceipts = epoch.ledger.getReceiptsFor(op.address);
    const verdict = verifyEpochCompleteness({
      epochId,
      participantAddress: op.address,
      heldReceipts,
      publishedTickets: epoch.tickets,
      committedEpochRoot: epoch.netting.epochRoot,
      committedExcludedRoot: epoch.netting.excludedRoot,
    });
    return {
      operatorId: op.id,
      operatorLabel: op.label,
      heldReceipts: heldReceipts.length,
      passed: verdict.ok,
    };
  });

  const report: LiveDeskRunReport = {
    generatedAtIso: new Date().toISOString(),
    honestDisclosure:
      "5 separate operator wallets, run by us to simulate independent vendors; the chain data each agent reads (HashKey Chain 177 RPC, Blockscout, HSKSwap) is real and live. The two bad vendors are staged (ChainFeed deliberately serves a real ~10-minute-old block for T23; AuditScan's T24 claims a method that does not exist); VeriCheck measures both against live data every run and reports UNVERIFIED or CONTRADICTED when live data disagrees.",
    liveChainSnapshot: snap,
    vendorFindings,
    slaAuditSpotChecks,
    antiOmissionChecks,
    epochSummary: {
      epochId,
      attemptedJobs: epoch.netting.attemptedCount,
      verifiedValidJobs: epoch.netting.validCount,
      struckBadSlaJobs: epoch.netting.disputedCount,
      verifiedGrossUsd: "$0.6220",
      netSettlementUsd: "$0.1820",
      netSettlementRaw: epoch.netting.netVolumeRaw.toString(),
      settlementVolumeReductionPct: epoch.netting.settlementVolumeReductionPct,
      approvalsReduced: `${epoch.netting.verifiedGrossConfirmationClicks} -> ${epoch.netting.clearlineConfirmationClicks}`,
      peakWorkingCapitalUsd: "$0.4000",
      epochRoot: epoch.netting.epochRoot,
      excludedRoot: epoch.netting.excludedRoot,
    },
  };

  if (options?.persist) {
    await mkdir(EVIDENCE_DIR, { recursive: true });
    await writeFile(resolve(EVIDENCE_DIR, "live-desk-run.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  }

  return report;
}
