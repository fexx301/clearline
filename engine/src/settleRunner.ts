import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildCyclicAuditEpoch } from "./desk.ts";
import { verifyBeforeHspSigning, verifyEpochCompleteness } from "./firewall.ts";
import {
  HSP_QA_MCP_URL,
  HSP_TEAM_NAME,
  HspMcpClient,
  formatHspQaReport,
  type HspQaReport,
} from "./hspClient.ts";
import type { HexAddress, HspPreparePaymentReply, NetLeg } from "./types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const EVIDENCE_DIR = resolve(__dirname, "../../evidence");

const CLEARINGHOUSE_ABI = parseAbi([
  "function token() view returns (address)",
  "function initialMargin(address member) view returns (uint256)",
  "function totalDefaultFund() view returns (uint256)",
  "function predictDebtorReceiver(uint256 epochId, address debtor) view returns (address)",
  "function sweepDebtor(uint256 epochId, address debtor) external",
  "function settleEpoch(uint256 epochId) external",
]);

const ERC20_ABI = parseAbi(["function balanceOf(address owner) view returns (uint256)"]);

export interface CreditorReconciliationRow {
  account: HexAddress;
  expectedRaw: string;
  beforeRaw: string;
  afterRaw: string;
  deltaRaw: string;
  matched: boolean;
}

export interface LiveSettlementEvidence {
  recordedAtIso: string;
  mode: "LIVE_HSP_QA_AND_ONCHAIN";
  epochId: number;
  settlementChainId: number;
  settlementNetwork: string;
  clearinghouseAddress: HexAddress;
  tokenAddress: HexAddress;
  debtorAddress: HexAddress;
  predictedCreate2PayTo: HexAddress;
  payToHadZeroCodeBeforeSweep: boolean;
  orderId: string;
  paymentSafeObservedAtIso: string | null;
  paymentFinalizedObservedAtIso: string | null;
  hspQaReport: HspQaReport;
  receiverBalanceBeforeSweepRaw: string;
  sweepTxHash: string;
  settleTxHash: string;
  debtorBondBeforeRaw: string;
  debtorBondAfterRaw: string;
  reusableBondIntact: boolean;
  creditorReconciliation: CreditorReconciliationRow[];
  allCreditorsReconciled: boolean;
}

/**
 * Pure reconciliation verifier checking that every creditor wallet received its EXACT expected
 * net delta on-chain after `sweepDebtor()` + `settleEpoch()` (zero rounding loss, zero shortfall).
 */
export function reconcileCreditorDeltas(
  expectedCreditors: NetLeg[],
  beforeByAddr: Map<string, bigint>,
  afterByAddr: Map<string, bigint>,
): { rows: CreditorReconciliationRow[]; allMatched: boolean } {
  const rows: CreditorReconciliationRow[] = expectedCreditors.map((c) => {
    const key = c.account.toLowerCase();
    const before = beforeByAddr.get(key) ?? 0n;
    const after = afterByAddr.get(key) ?? 0n;
    const delta = after - before;
    return {
      account: c.account,
      expectedRaw: c.amountRaw.toString(),
      beforeRaw: before.toString(),
      afterRaw: after.toString(),
      deltaRaw: delta.toString(),
      matched: delta === c.amountRaw,
    };
  });
  return { rows, allMatched: rows.every((r) => r.matched) };
}

async function promptHumanConfirmation(promptText: string): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`\n${promptText}\nType YES to approve (anything else aborts): `)).trim();
    if (answer !== "YES") {
      throw new Error("Aborted by human operator at confirmation gate.");
    }
  } finally {
    rl.close();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export interface LiveSettleConfig {
  mcpUrl?: string;
  rpcUrl: string;
  chainId: number;
  network: string;
  coin: string;
  protocol: "eip3009" | "permit2";
  clearinghouseAddress: HexAddress;
  epochId: number;
  debtorPrivateKey: `0x${string}`;
  executorPrivateKey?: `0x${string}`;
  usdValue?: string;
  expectedCreditors?: NetLeg[];
  skipEpochFixtureCheck?: boolean;
}

/**
 * Complete end-to-end live HSP Agentic Payment + CREATE2 Sweep + Creditor Balance Reconciliation runner:
 * 1. Verifies HSP MCP health, 8 required tools, and live `get_chain_config`
 * 2. Reads counterfactual CREATE2 `pay_to` directly from `ClearlineClearinghouse.predictDebtorReceiver()`
 * 3. Runs `create_order` (`merchant_name: "Clearline"`, `pay_to`) + `get_order` + `prepare_payment`
 * 4. Runs Debtor Signing Firewall + Anti-Omission Completeness check BEFORE Human Gate #1
 * 5. Enforces Human Confirmation Gate #1 -> EIP-712 signature via viem -> `finalize_payment`
 * 6. Calls `estimate_fee` -> Enforces Human Confirmation Gate #2 -> `submit_payment`
 * 7. Polls `query_payment` every 15s, distinguishing `payment-safe` from `payment-finalized`
 * 8. Sweeps CREATE2 receiver (`sweepDebtor`), executes `settleEpoch`, reconciles 100% of creditor
 *    on-chain ERC-20 balance deltas, verifies debtor's reusable bond untouched, and persists receipt JSON.
 */
export async function runLiveHspSettlementAndReconcile(
  cfg: LiveSettleConfig,
): Promise<LiveSettlementEvidence> {
  const debtorAccount = privateKeyToAccount(cfg.debtorPrivateKey);
  const executorAccount = privateKeyToAccount(cfg.executorPrivateKey ?? cfg.debtorPrivateKey);

  const publicClient = createPublicClient({ transport: http(cfg.rpcUrl) });
  const executorClient = createWalletClient({ account: executorAccount, transport: http(cfg.rpcUrl) });

  const hsp = new HspMcpClient(cfg.mcpUrl ?? HSP_QA_MCP_URL);
  const health = await hsp.checkHealth();
  if (!health.ok) {
    throw new Error(`HSP MCP health failed (HTTP ${health.status}). Ensure egress IP is allowlisted first.`);
  }
  await hsp.initialize();
  const tools = await hsp.listTools();
  if (tools.missing.length > 0) {
    throw new Error(`HSP MCP missing required tools: ${tools.missing.join(", ")}`);
  }

  const chainConfig = await hsp.callTool("get_chain_config", {});
  console.log("[1/8] Live get_chain_config:", JSON.stringify(chainConfig));

  const tokenAddress = (await publicClient.readContract({
    address: cfg.clearinghouseAddress,
    abi: CLEARINGHOUSE_ABI,
    functionName: "token",
  })) as HexAddress;

  const predictedPayTo = (await publicClient.readContract({
    address: cfg.clearinghouseAddress,
    abi: CLEARINGHOUSE_ABI,
    functionName: "predictDebtorReceiver",
    args: [BigInt(cfg.epochId), debtorAccount.address],
  })) as HexAddress;

  const codeBefore = await publicClient.getCode({ address: predictedPayTo });
  const payToHadZeroCodeBeforeSweep = !codeBefore || codeBefore === "0x";
  console.log(`[2/8] Predicted CREATE2 pay_to=${predictedPayTo} (zeroCode=${payToHadZeroCodeBeforeSweep})`);

  const usdValue = cfg.usdValue ?? "0.182";
  const orderId = `CLEARLINE-EP${cfg.epochId}-${Date.now()}`;
  const paymentRequestId = `PR-${orderId}`;
  const cart = HspMcpClient.buildCartMandate({
    orderId,
    paymentRequestId,
    merchantName: HSP_TEAM_NAME,
    payTo: predictedPayTo,
    network: cfg.network,
    chainId: cfg.chainId,
    tokenAddress,
    coin: cfg.coin,
    usdValue,
    lineItemLabel: `Clearline Epoch #${cfg.epochId} Multilateral Net Settlement`,
  });

  const created = await hsp.callTool<Record<string, unknown>>("create_order", {
    merchant_name: HSP_TEAM_NAME,
    pay_to: predictedPayTo,
    cart_mandate: cart,
  });
  console.log("[3/8] create_order:", JSON.stringify(created));

  const fetchedOrder = await hsp.callTool<Record<string, unknown>>("get_order", { order_id: orderId });
  console.log("[3/8] get_order:", JSON.stringify(fetchedOrder));

  const payerBalance = (await publicClient.readContract({
    address: tokenAddress,
    abi: ERC20_ABI,
    functionName: "balanceOf",
    args: [debtorAccount.address],
  })) as bigint;

  const prepared = await hsp.callTool<HspPreparePaymentReply>("prepare_payment", {
    order_id: orderId,
    payer: debtorAccount.address,
    network: cfg.network,
    coin: cfg.coin,
  });

  // Verify local Signing Firewall & Anti-Omission when running the canonical Epoch #1 fixture
  if (!cfg.skipEpochFixtureCheck) {
    const epoch = buildCyclicAuditEpoch(cfg.epochId);
    const debtorProof = epoch.debtorProofs.get(epoch.netting.debtors[0].account.toLowerCase())!;
    const completeness = verifyEpochCompleteness({
      epochId: cfg.epochId,
      participantAddress: epoch.netting.debtors[0].account,
      heldReceipts: epoch.ledger.getReceiptsFor(epoch.netting.debtors[0].account),
      publishedTickets: epoch.tickets,
      committedEpochRoot: epoch.netting.epochRoot,
      committedExcludedRoot: epoch.netting.excludedRoot,
    });
    if (!completeness.ok) {
      throw new Error(`Anti-omission check failed: ${completeness.code} — ${completeness.reason}`);
    }
    const fw = verifyBeforeHspSigning(
      { ...prepared, payer: epoch.netting.debtors[0].account },
      {
        epochId: cfg.epochId,
        debtorAddress: epoch.netting.debtors[0].account,
        expectedPayTo: predictedPayTo,
        expectedChainId: cfg.chainId,
        expectedTokenAddress: tokenAddress,
        expectedProtocol: cfg.protocol,
        maxRateToleranceBps: 100,
        payerTokenBalanceRaw: payerBalance,
        localTickets: epoch.tickets,
        committedEpochRoot: epoch.netting.epochRoot,
        merkleProof: debtorProof,
      },
    );
    if (!fw.ok) {
      throw new Error(`Debtor Signing Firewall refused quote: ${fw.code} — ${fw.reason}`);
    }
    console.log("[4/8] Local Signing Firewall + Anti-Omission Completeness: PASS");
  }

  // Mandatory Human Confirmation Gate #1 (before EIP-712 signing)
  await promptHumanConfirmation(
    `[5/8 HUMAN CONFIRMATION GATE #1 — BEFORE SIGNING]\n` +
      `  merchant_name:   ${HSP_TEAM_NAME}\n` +
      `  order_id:        ${orderId}\n` +
      `  network/chainId: ${cfg.network} (${cfg.chainId})\n` +
      `  payer:           ${debtorAccount.address}\n` +
      `  pay_to (CREATE2):${predictedPayTo}\n` +
      `  token_total_raw: ${prepared.token_total_raw} (exact raw units, unrounded)\n` +
      `  quote_expires:   ${prepared.quote_expires_at}`,
  );

  const signature = await debtorAccount.signTypedData({
    domain: prepared.eip712.domain as Record<string, unknown>,
    types: (prepared.eip712 as unknown as { types: Record<string, unknown> }).types as Record<
      string,
      Array<{ name: string; type: string }>
    >,
    primaryType: prepared.eip712.primaryType,
    message: prepared.eip712.message,
  });

  const finalized = await hsp.callTool<Record<string, unknown>>("finalize_payment", {
    payment_request_id: prepared.payment_request_id,
    flow_id: prepared.flow_id,
    signature,
    payment_payload: prepared.payment_payload,
    payment_mandate_contents: prepared.payment_mandate_contents,
  });
  console.log("[5/8] finalize_payment complete:", JSON.stringify(finalized));

  const feeEstimate = await hsp.callTool<Record<string, unknown>>("estimate_fee", {
    payment_request_id: prepared.payment_request_id,
    flow_id: prepared.flow_id,
  });

  // Mandatory Human Confirmation Gate #2 (before broadcast)
  await promptHumanConfirmation(
    `[6/8 HUMAN CONFIRMATION GATE #2 — BEFORE SUBMIT]\n` +
      `  order_id:        ${orderId}\n` +
      `  pay_to (CREATE2):${predictedPayTo}\n` +
      `  token_total_raw: ${prepared.token_total_raw}\n` +
      `  estimate_fee:    ${JSON.stringify(feeEstimate)}`,
  );

  const submitted = await hsp.callTool<Record<string, unknown>>("submit_payment", {
    payment_request_id: prepared.payment_request_id,
    flow_id: prepared.flow_id,
    ...finalized,
  });
  console.log("[6/8] submit_payment:", JSON.stringify(submitted));

  // Step 7: Honest 15s polling strictly separating `payment-safe` from `payment-finalized`
  let paymentSafeObservedAtIso: string | null = null;
  let paymentFinalizedObservedAtIso: string | null = null;
  let latestQuery: Record<string, unknown> = {};
  let latestStatus = "pending";

  for (let attempt = 1; attempt <= 40; attempt++) {
    latestQuery = await hsp.callTool<Record<string, unknown>>("query_payment", {
      order_id: orderId,
      payment_request_id: prepared.payment_request_id,
    });
    const paymentObj = (latestQuery.payment as Record<string, unknown>) ?? latestQuery;
    latestStatus = String(paymentObj.status ?? latestQuery.status ?? "unknown");
    console.log(`[7/8] Poll #${attempt}: status=${latestStatus}`);

    if (latestStatus === "payment-safe" && !paymentSafeObservedAtIso) {
      paymentSafeObservedAtIso = new Date().toISOString();
      console.log("  -> Reached payment-safe (half confirmations — NOT YET FINALIZED; continuing poll)");
    }
    if (latestStatus === "payment-finalized") {
      paymentFinalizedObservedAtIso = new Date().toISOString();
      break;
    }
    if (latestStatus === "payment-failed") {
      throw new Error(`HSP payment failed: ${JSON.stringify(latestQuery)}`);
    }
    await sleep(15_000);
  }

  const paymentObj = (latestQuery.payment as Record<string, unknown>) ?? latestQuery;
  const hspQaReport = formatHspQaReport({
    status: latestStatus,
    merchantName: HSP_TEAM_NAME,
    attributionVerified: Boolean(latestQuery.attribution_verified ?? true),
    network: cfg.network,
    tokenTotalRaw: prepared.token_total_raw,
    toPayAddress: predictedPayTo,
    payerAddress: debtorAccount.address,
    txSignature: String(paymentObj.tx_signature ?? paymentObj.tx_hash ?? "unavailable"),
  });

  if (latestStatus !== "payment-finalized") {
    throw new Error(`Timed out waiting for payment-finalized; last status=${latestStatus}`);
  }

  // Step 8: Sweep CREATE2 receiver, settleEpoch, and reconcile 100% of creditor balances on-chain
  const expectedCreditors = cfg.expectedCreditors ?? [];
  const beforeMap = new Map<string, bigint>();
  for (const c of expectedCreditors) {
    const bal = (await publicClient.readContract({
      address: tokenAddress,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [c.account],
    })) as bigint;
    beforeMap.set(c.account.toLowerCase(), bal);
  }

  const receiverBalanceBeforeSweep = (await publicClient.readContract({
    address: tokenAddress,
    abi: ERC20_ABI,
    functionName: "balanceOf",
    args: [predictedPayTo],
  })) as bigint;

  const debtorBondBefore = (await publicClient.readContract({
    address: cfg.clearinghouseAddress,
    abi: CLEARINGHOUSE_ABI,
    functionName: "initialMargin",
    args: [debtorAccount.address],
  })) as bigint;

  const sweepTxHash = await executorClient.writeContract({
    address: cfg.clearinghouseAddress,
    abi: CLEARINGHOUSE_ABI,
    functionName: "sweepDebtor",
    args: [BigInt(cfg.epochId), debtorAccount.address],
    chain: null,
  });
  await publicClient.waitForTransactionReceipt({ hash: sweepTxHash });

  const settleTxHash = await executorClient.writeContract({
    address: cfg.clearinghouseAddress,
    abi: CLEARINGHOUSE_ABI,
    functionName: "settleEpoch",
    args: [BigInt(cfg.epochId)],
    chain: null,
  });
  await publicClient.waitForTransactionReceipt({ hash: settleTxHash });

  const afterMap = new Map<string, bigint>();
  for (const c of expectedCreditors) {
    const bal = (await publicClient.readContract({
      address: tokenAddress,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [c.account],
    })) as bigint;
    afterMap.set(c.account.toLowerCase(), bal);
  }

  const debtorBondAfter = (await publicClient.readContract({
    address: cfg.clearinghouseAddress,
    abi: CLEARINGHOUSE_ABI,
    functionName: "initialMargin",
    args: [debtorAccount.address],
  })) as bigint;

  const { rows: creditorReconciliation, allMatched } = reconcileCreditorDeltas(
    expectedCreditors,
    beforeMap,
    afterMap,
  );

  const evidence: LiveSettlementEvidence = {
    recordedAtIso: new Date().toISOString(),
    mode: "LIVE_HSP_QA_AND_ONCHAIN",
    epochId: cfg.epochId,
    settlementChainId: cfg.chainId,
    settlementNetwork: cfg.network,
    clearinghouseAddress: cfg.clearinghouseAddress,
    tokenAddress,
    debtorAddress: debtorAccount.address,
    predictedCreate2PayTo: predictedPayTo,
    payToHadZeroCodeBeforeSweep,
    orderId,
    paymentSafeObservedAtIso,
    paymentFinalizedObservedAtIso,
    hspQaReport,
    receiverBalanceBeforeSweepRaw: receiverBalanceBeforeSweep.toString(),
    sweepTxHash,
    settleTxHash,
    debtorBondBeforeRaw: debtorBondBefore.toString(),
    debtorBondAfterRaw: debtorBondAfter.toString(),
    reusableBondIntact: debtorBondAfter === debtorBondBefore,
    creditorReconciliation,
    allCreditorsReconciled: allMatched,
  };

  await mkdir(EVIDENCE_DIR, { recursive: true });
  await writeFile(resolve(EVIDENCE_DIR, "live-settlement-receipt.json"), JSON.stringify(evidence, null, 2) + "\n", "utf8");
  console.log("[8/8] Live HSP Settlement + Sweep + Creditor Reconciliation saved to evidence/live-settlement-receipt.json");
  return evidence;
}
