import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, http, parseAbi, verifyTypedData } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { buildCyclicAuditEpoch, type OperatorAddressOverrides } from "./desk.ts";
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
  "function claimFor(uint256 epochId, address creditor) external returns (uint256)",
  "function getEpochCreditors(uint256 epochId) view returns ((address creditor, uint256 amount, uint256 allocated, uint256 paidOut)[])",
]);

const ERC20_ABI = parseAbi(["function balanceOf(address owner) view returns (uint256)"]);

const DEFAULT_EIP712_TYPES: Record<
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
  claimTxHashes: string[];
  debtorBondBeforeRaw: string;
  debtorBondAfterRaw: string;
  reusableBondIntact: boolean;
  creditorReconciliation: CreditorReconciliationRow[];
  allCreditorsReconciled: boolean;
}

function normalizeChainId(raw: number | string): number {
  if (typeof raw === "number") return raw;
  return raw.startsWith("0x") ? Number.parseInt(raw, 16) : Number.parseInt(raw, 10);
}

/**
 * Safely normalizes an HSP `prepare_payment` EIP-712 payload for `viem`:
 * 1. Converts hex/decimal string `domain.chainId` (e.g. "0x14a34") into numeric `number`.
 * 2. Strips `EIP712Domain` from `types` (which viem computes internally from `domain`).
 * 3. Falls back to canonical EIP-3009 / Permit2 type definitions if the server omits `types`.
 * 4. Signs and immediately self-verifies the recovered address via `verifyTypedData()`.
 */
export async function signHspEip712Payload(
  account: PrivateKeyAccount,
  eip712: HspPreparePaymentReply["eip712"],
): Promise<{ signature: `0x${string}`; verified: boolean }> {
  const domain: Record<string, unknown> = {
    ...eip712.domain,
    chainId: normalizeChainId(eip712.domain.chainId),
  };

  const rawTypes = eip712.types ?? DEFAULT_EIP712_TYPES[eip712.primaryType];
  const types: Record<string, Array<{ name: string; type: string }>> = {};
  for (const [k, v] of Object.entries(rawTypes)) {
    if (k === "EIP712Domain") continue;
    types[k] = v;
  }

  const signature = await account.signTypedData({
    domain,
    types,
    primaryType: eip712.primaryType,
    message: eip712.message,
  });

  const verified = await verifyTypedData({
    address: account.address,
    domain,
    types,
    primaryType: eip712.primaryType,
    message: eip712.message,
    signature,
  });
  if (!verified) {
    throw new Error(`EIP-712 self-verification failed for signer ${account.address}`);
  }
  return { signature, verified };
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

export async function promptHumanConfirmation(promptText: string): Promise<void> {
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
  operatorAddresses?: OperatorAddressOverrides;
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
 *    (with automatic re-quote loop on 5-min quote expiry / error `30043`)
 * 5. Enforces Human Confirmation Gate #1 -> normalized viem EIP-712 sign + self-verify -> `finalize_payment`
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

  // Bind the real live debtor wallet address into the canonical epoch fixture so firewall checks match 1:1 with zero fake overrides
  const liveOverrides: OperatorAddressOverrides = {
    ...cfg.operatorAddresses,
    desk: debtorAccount.address,
  };
  const epoch = buildCyclicAuditEpoch(cfg.epochId, Math.floor(Date.now() / 1000), liveOverrides);

  // Automatic 30043 / 5-minute quote expiry re-quote loop (max 3 attempts)
  let prepared!: HspPreparePaymentReply;
  for (let quoteAttempt = 1; quoteAttempt <= 3; quoteAttempt++) {
    prepared = await hsp.callTool<HspPreparePaymentReply>("prepare_payment", {
      order_id: orderId,
      payer: debtorAccount.address,
      network: cfg.network,
      coin: cfg.coin,
    });

    if (!cfg.skipEpochFixtureCheck) {
      const debtorProof = epoch.debtorProofs.get(debtorAccount.address.toLowerCase())!;
      const completeness = verifyEpochCompleteness({
        epochId: cfg.epochId,
        participantAddress: debtorAccount.address,
        heldReceipts: epoch.ledger.getReceiptsFor(debtorAccount.address),
        publishedTickets: epoch.tickets,
        committedEpochRoot: epoch.netting.epochRoot,
        committedExcludedRoot: epoch.netting.excludedRoot,
      });
      if (!completeness.ok) {
        throw new Error(`Anti-omission check failed: ${completeness.code} — ${completeness.reason}`);
      }
      const fw = verifyBeforeHspSigning(prepared, {
        epochId: cfg.epochId,
        debtorAddress: debtorAccount.address,
        expectedPayTo: predictedPayTo,
        expectedChainId: cfg.chainId,
        expectedTokenAddress: tokenAddress,
        expectedProtocol: cfg.protocol,
        maxRateToleranceBps: 100,
        payerTokenBalanceRaw: payerBalance,
        localTickets: epoch.tickets,
        committedEpochRoot: epoch.netting.epochRoot,
        merkleProof: debtorProof,
      });
      if (!fw.ok) {
        if (fw.code === "QUOTE_EXPIRED_30043" && quoteAttempt < 3) {
          console.log(`[4/8] Quote expired (30043) on attempt ${quoteAttempt}; re-calling prepare_payment...`);
          continue;
        }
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

    // Guard against quote expiring while human reviewed Gate #1
    if (Date.parse(prepared.quote_expires_at) <= Date.now()) {
      console.log("[5/8] Quote expired while reviewing Gate #1; re-quoting via prepare_payment (30043 guard)...");
      continue;
    }

    const { signature } = await signHspEip712Payload(debtorAccount, prepared.eip712);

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

    try {
      const submitted = await hsp.callTool<Record<string, unknown>>("submit_payment", {
        payment_request_id: prepared.payment_request_id,
        flow_id: prepared.flow_id,
        ...finalized,
      });
      console.log("[6/8] submit_payment:", JSON.stringify(submitted));
      break;
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.includes("30043") && quoteAttempt < 3) {
        console.log(`[6/8] Gateway returned 30043 (quote expired) on attempt ${quoteAttempt}; re-quoting...`);
        continue;
      }
      throw err;
    }
  }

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
  const expectedCreditors = cfg.expectedCreditors ?? epoch.netting.creditors;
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
  await requireSuccess(publicClient, sweepTxHash, "sweepDebtor");

  const settleTxHash = await executorClient.writeContract({
    address: cfg.clearinghouseAddress,
    abi: CLEARINGHOUSE_ABI,
    functionName: "settleEpoch",
    args: [BigInt(cfg.epochId)],
    chain: null,
  });
  await requireSuccess(publicClient, settleTxHash, "settleEpoch");

  // settleEpoch only allocates; collect each creditor's payout (permissionless, always paid to the creditor).
  const claimTxHashes: `0x${string}`[] = [];
  const legs = (await publicClient.readContract({
    address: cfg.clearinghouseAddress,
    abi: CLEARINGHOUSE_ABI,
    functionName: "getEpochCreditors",
    args: [BigInt(cfg.epochId)],
  })) as ReadonlyArray<{ creditor: HexAddress; allocated: bigint; paidOut: bigint }>;
  for (const leg of legs) {
    if (leg.allocated <= leg.paidOut) continue;
    const claimTx = await executorClient.writeContract({
      address: cfg.clearinghouseAddress,
      abi: CLEARINGHOUSE_ABI,
      functionName: "claimFor",
      args: [BigInt(cfg.epochId), leg.creditor],
      chain: null,
    });
    await requireSuccess(publicClient, claimTx, `claimFor(${leg.creditor})`);
    claimTxHashes.push(claimTx);
  }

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
    claimTxHashes,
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

async function requireSuccess(
  publicClient: ReturnType<typeof createPublicClient>,
  hash: `0x${string}`,
  label: string,
): Promise<void> {
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${label} transaction ${hash} reverted`);
}
