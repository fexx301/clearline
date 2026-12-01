import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, http, parseAbi, parseEventLogs, verifyTypedData, type TransactionReceipt } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { canonicalJSON } from "./canonical.ts";
import { buildCyclicAuditEpoch, type OperatorAddressOverrides } from "./desk.ts";
import { CANONICAL_EIP712_TYPES, verifyBeforeHspSigning, verifyEpochCompleteness } from "./firewall.ts";
import {
  HSP_QA_MCP_URL,
  HSP_TEAM_NAME,
  HspMcpClient,
  formatHspQaReport,
  type HspQaReport,
} from "./hspClient.ts";
import { DEFAULT_HSP_POLL_SECONDS, pollHspPayment, recordedHspFinality, type HspPaymentTracking } from "./hspPolling.ts";
import { EPOCH_READ_ABI, verifyOnChainEpoch, type EpochReader } from "./onChainEpoch.ts";
import { PaymentAttemptStore, attemptKey, authorizationExpiryUnix, planPayment, type PaymentPlan } from "./paymentAttempts.ts";
import type { HexAddress, HspPreparePaymentReply, NetLeg } from "./types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const EVIDENCE_DIR = resolve(__dirname, "../../evidence");
const STATE_DIR = resolve(__dirname, "../../.clearline-state");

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

const ERC20_ABI = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);

const AUTHORIZATION_CANCELED_ABI = parseAbi([
  "event AuthorizationCanceled(address indexed authorizer,bytes32 indexed nonce)",
]);

const ERC20_TRANSFER_ABI = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export interface OnChainRecoveryEvidence {
  authorized: true;
  gatewayErrorCode: 30001 | 10003;
  paymentBlock: string;
  verifiedFinalizedBlock: string;
  method: string;
}

export interface FinalizedTransferReader {
  getBlock(args: { blockTag: "finalized" } | { blockNumber: bigint }): Promise<{ number: bigint; hash: `0x${string}` }>;
  getTransactionReceipt(args: {
    hash: `0x${string}`;
  }): Promise<Pick<TransactionReceipt, "status" | "blockNumber" | "blockHash" | "logs">>;
  readContract(args: {
    address: HexAddress;
    abi: typeof ERC20_ABI;
    functionName: "balanceOf";
    args: readonly [HexAddress];
    blockNumber: bigint;
  }): Promise<unknown>;
}

/**
 * Independently verifies that a known HSP payment transaction settled on the finalized chain:
 * checks receipt success, consensus finality, canonical block hash, ERC-20 Transfer(debtor -> receiver),
 * and finalized receiver token balance before operator-approved recovery may sweep.
 */
export async function verifyFinalizedTransferToReceiver(
  reader: FinalizedTransferReader,
  expected: {
    token: HexAddress;
    debtor: HexAddress;
    receiver: HexAddress;
    minAmountRaw: bigint;
    txHash: `0x${string}`;
  },
): Promise<{
  paymentBlock: bigint;
  verifiedFinalizedBlock: bigint;
  transferredRaw: bigint;
  receiverBalanceAtFinalizedRaw: bigint;
}> {
  const [receipt, finalizedBlock] = await Promise.all([
    reader.getTransactionReceipt({ hash: expected.txHash }),
    reader.getBlock({ blockTag: "finalized" }),
  ]);
  if (receipt.status !== "success") {
    throw new Error(`Payment transaction ${expected.txHash} did not succeed on-chain`);
  }
  if (receipt.blockNumber > finalizedBlock.number) {
    throw new Error(
      `Payment block ${receipt.blockNumber} is not yet finalized (finalized head is ${finalizedBlock.number})`,
    );
  }
  const canonicalBlock = await reader.getBlock({ blockNumber: receipt.blockNumber });
  if (canonicalBlock.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) {
    throw new Error(`Payment receipt blockHash ${receipt.blockHash} does not match canonical block ${canonicalBlock.hash}`);
  }
  const tokenLogs = receipt.logs.filter((log) => log.address.toLowerCase() === expected.token.toLowerCase());
  const matching = parseEventLogs({ abi: ERC20_TRANSFER_ABI, logs: tokenLogs }).filter(
    ({ args }) =>
      args.from.toLowerCase() === expected.debtor.toLowerCase() &&
      args.to.toLowerCase() === expected.receiver.toLowerCase(),
  );
  const transferredRaw = matching.reduce((sum, { args }) => sum + args.value, 0n);
  if (transferredRaw < expected.minAmountRaw) {
    throw new Error(
      `Finalized transfer from ${expected.debtor} to ${expected.receiver} was ${transferredRaw} raw, below required ${expected.minAmountRaw} raw`,
    );
  }
  const receiverBalanceAtFinalizedRaw = (await reader.readContract({
    address: expected.token,
    abi: ERC20_ABI,
    functionName: "balanceOf",
    args: [expected.receiver],
    blockNumber: finalizedBlock.number,
  })) as bigint;
  if (receiverBalanceAtFinalizedRaw < expected.minAmountRaw) {
    throw new Error(
      `Receiver finalized balance ${receiverBalanceAtFinalizedRaw} raw is below required ${expected.minAmountRaw} raw`,
    );
  }
  return {
    paymentBlock: receipt.blockNumber,
    verifiedFinalizedBlock: finalizedBlock.number,
    transferredRaw,
    receiverBalanceAtFinalizedRaw,
  };
}

/**
 * Extracts a recoverable HSP payment candidate when the gateway stopped reporting finality (30001/10003)
 * after having already reported an on-chain transaction hash (e.g., `payment-included` or `payment-safe`).
 */
export function findRecoverableHspContext(tracking?: HspPaymentTracking): {
  gatewayErrorCode: 30001 | 10003;
  txHash: `0x${string}`;
  lastStatus: string;
  attributionVerified?: boolean;
} | undefined {
  if (!tracking?.lastLookupError) return undefined;
  const codeNum = Number(tracking.lastLookupError.code);
  if (codeNum !== 30001 && codeNum !== 10003) return undefined;
  const withTx = [...tracking.observations].reverse().find((o) => o.transactionHash !== undefined);
  if (!withTx?.transactionHash) return undefined;
  const latestWithAttr = [...tracking.observations].reverse().find((o) => typeof o.attributionVerified === "boolean");
  return {
    gatewayErrorCode: codeNum,
    txHash: withTx.transactionHash,
    lastStatus: withTx.status,
    attributionVerified: withTx.attributionVerified ?? latestWithAttr?.attributionVerified,
  };
}

export function matchesFinalizedCancellation(
  receipt: Pick<TransactionReceipt, "status" | "blockNumber" | "logs">,
  finalizedBlock: bigint,
  expected: { token: HexAddress; authorizer: HexAddress; nonce: string },
): boolean {
  if (receipt.status !== "success" || receipt.blockNumber > finalizedBlock) return false;
  const logs = receipt.logs.filter((log) => log.address.toLowerCase() === expected.token.toLowerCase());
  return parseEventLogs({ abi: AUTHORIZATION_CANCELED_ABI, logs }).some(({ args }) =>
    args.authorizer.toLowerCase() === expected.authorizer.toLowerCase() && args.nonce.toLowerCase() === expected.nonce.toLowerCase());
}

export interface CreditorReconciliationRow {
  account: HexAddress;
  expectedRaw: string;
  /** Contract-recorded allocation and collected payout (present when reconciled against on-chain legs). */
  allocatedRaw?: string;
  paidOutRaw?: string;
  /** Allocated but not yet collected (still claimable on-chain). */
  claimableRaw?: string;
  beforeRaw: string;
  afterRaw: string;
  deltaRaw: string;
  matched: boolean;
}

export interface LiveSettlementEvidence {
  recordedAtIso: string;
  /** Whether this run made or resumed an HSP payment, or only settled on-chain. */
  mode: "LIVE_HSP_QA_AND_ONCHAIN" | "ONCHAIN_SETTLEMENT_ONLY";
  epochId: number;
  settlementChainId: number;
  settlementNetwork: string;
  clearinghouseAddress: HexAddress;
  tokenAddress: HexAddress;
  debtorAddress: HexAddress;
  predictedCreate2PayTo: HexAddress;
  payToHadZeroCodeBeforeSweep: boolean;
  paymentPlan: PaymentPlan;
  orderId: string;
  paymentSafeObservedAtIso: string | null;
  paymentFinalizedObservedAtIso: string | null;
  /** `attribution_verified` exactly as HSP returned it ("not-queried" when no HSP payment was needed this run). */
  attributionReported: "true" | "false" | "missing" | "not-queried";
  hspQaReport: HspQaReport;
  receiverBalanceBeforeSweepRaw: string;
  sweepTxHash: string;
  settleTxHash: string;
  claimTxHashes: string[];
  /** Claims that failed this run; those payouts stay claimable on-chain. */
  claimFailures: Array<{ creditor: HexAddress; error: string }>;
  debtorLegOutcome: "paid" | "liquidated" | "open";
  debtorBondBeforeRaw: string;
  debtorBondAfterRaw: string;
  reusableBondIntact: boolean;
  creditorReconciliation: CreditorReconciliationRow[];
  allCreditorsReconciled: boolean;
  hspTracking?: HspPaymentTracking;
  onChainRecovery?: OnChainRecoveryEvidence;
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

  const rawTypes = eip712.types ?? CANONICAL_EIP712_TYPES[eip712.primaryType];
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
 * Creditor reconciliation. A creditor counts as paid only when the contract recorded its payout as
 * collected (`paidOut == allocated == expected`); for claims made in this run, its token balance must also
 * have risen by exactly the expected amount. Without on-chain legs, falls back to balance deltas alone.
 */
export function reconcileCreditorDeltas(
  expectedCreditors: NetLeg[],
  beforeByAddr: Map<string, bigint>,
  afterByAddr: Map<string, bigint>,
  onChain?: { legs: Map<string, { allocated: bigint; paidOut: bigint }>; claimedThisRun: Set<string> },
): { rows: CreditorReconciliationRow[]; allMatched: boolean } {
  const rows: CreditorReconciliationRow[] = expectedCreditors.map((c) => {
    const key = c.account.toLowerCase();
    const before = beforeByAddr.get(key) ?? 0n;
    const after = afterByAddr.get(key) ?? 0n;
    const delta = after - before;
    const leg = onChain?.legs.get(key);
    let matched = delta === c.amountRaw;
    if (onChain) {
      const recordedPaid = leg !== undefined && leg.allocated === c.amountRaw && leg.paidOut === c.amountRaw;
      matched = recordedPaid && (!onChain.claimedThisRun.has(key) || delta === c.amountRaw);
    }
    return {
      account: c.account,
      expectedRaw: c.amountRaw.toString(),
      allocatedRaw: leg?.allocated.toString(),
      paidOutRaw: leg?.paidOut.toString(),
      claimableRaw: leg ? (leg.allocated - leg.paidOut).toString() : undefined,
      beforeRaw: before.toString(),
      afterRaw: after.toString(),
      deltaRaw: delta.toString(),
      matched,
    };
  });
  return { rows, allMatched: rows.length > 0 && rows.every((r) => r.matched) };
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

export interface LiveSettleConfig {
  mcpUrl?: string;
  rpcUrl: string;
  /** Chain HSP settles on; must also be the clearinghouse's chain (checked against the RPC). */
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
  /** Permit2 only: the pinned spender (defaults to HSP's production relayer). */
  expectedPermit2Spender?: HexAddress;
  /** Refuse to start or submit a payment with less time than this before the epoch deadline (default 900s). */
  minSecondsBeforeDeadline?: number;
  /** Maximum duration of one HSP polling run. A later run resumes the same submitted payment. */
  hspPollTimeoutSeconds?: number;
  /** Where payment attempts are recorded (default `.clearline-state/` at the repo root, git-ignored). */
  attemptsDir?: string;
}

/**
 * Live HSP payment + CREATE2 sweep + settlement + creditor claims, resumable and checked against the chain:
 * 1. Recomputes the debtor's net debit from its own tickets and checks it against the LIVE epoch on-chain
 *    (chain id, deployment, both roots, debtor leg amount and status, deadline).
 * 2. Loads the recorded payment attempt for this debtor leg and plans: pay, resume submit, resume polling,
 *    sweep only (receiver already funded) or nothing (leg settled). It never creates a second order while
 *    an authorization may be live.
 * 3. Pay: create_order → prepare_payment → firewall (pinned token, amount, receiver, Permit2 spender, schema)
 *    → Human Gate #1 → sign → finalize_payment (recorded as `authorized`).
 * 4. Human Gate #2 → re-check the chain → record `submitting` → submit_payment → poll until payment-finalized.
 * 5. Sweep, settle (once every debtor leg is settled), collect every creditor's claim, and reconcile against
 *    the contract's recorded payouts. Attribution is reported exactly as HSP returned it.
 */
export async function runLiveHspSettlementAndReconcile(
  cfg: LiveSettleConfig,
): Promise<LiveSettlementEvidence> {
  const pollTimeoutSeconds = cfg.hspPollTimeoutSeconds ?? DEFAULT_HSP_POLL_SECONDS;
  if (!Number.isSafeInteger(pollTimeoutSeconds) || pollTimeoutSeconds <= 0) {
    throw new Error("HSP_POLL_TIMEOUT_SECONDS must be a positive integer");
  }
  const debtorAccount = privateKeyToAccount(cfg.debtorPrivateKey);
  const executorAccount = privateKeyToAccount(cfg.executorPrivateKey ?? cfg.debtorPrivateKey);
  const publicClient = createPublicClient({ transport: http(cfg.rpcUrl) });
  const executorClient = createWalletClient({ account: executorAccount, transport: http(cfg.rpcUrl) });

  // ---- 1. The debtor's own recomputation, checked against the live epoch ----
  const liveOverrides: OperatorAddressOverrides = { ...cfg.operatorAddresses, desk: debtorAccount.address };
  const epoch = buildCyclicAuditEpoch(cfg.epochId, Math.floor(Date.now() / 1000), liveOverrides);
  const completeness = verifyEpochCompleteness({
    epochId: cfg.epochId,
    participantAddress: debtorAccount.address,
    heldReceipts: epoch.ledger.getReceiptsFor(debtorAccount.address),
    publishedTickets: epoch.tickets,
    committedEpochRoot: epoch.netting.epochRoot,
    committedExcludedRoot: epoch.netting.excludedRoot,
  });
  if (!completeness.ok) throw new Error(`Anti-omission check failed: ${completeness.code} — ${completeness.reason}`);
  const localLeg = epoch.netting.debtors.find((d) => d.account.toLowerCase() === debtorAccount.address.toLowerCase());
  if (!localLeg) throw new Error(`${debtorAccount.address} is not a net debtor in epoch #${cfg.epochId}`);

  const chainCheck = {
    clearinghouse: cfg.clearinghouseAddress,
    chainId: cfg.chainId,
    epochId: cfg.epochId,
    debtor: debtorAccount.address,
    expectedEpochRoot: epoch.netting.epochRoot,
    expectedExcludedRoot: epoch.netting.excludedRoot,
    expectedNetDebitRaw: localLeg.amountRaw,
  };
  const deadlineBuffer = cfg.minSecondsBeforeDeadline ?? 900;
  /** Only new authorizations and submissions need time left; resuming a known order or sweeping never does. */
  const requireTimeLeft = async (step: string) => {
    const s = await verifyOnChainEpoch(publicClient as unknown as EpochReader, chainCheck);
    if (s.secondsLeft < deadlineBuffer) {
      throw new Error(`Only ${s.secondsLeft}s left before epoch #${cfg.epochId}'s deadline; refusing to ${step} (liquidation risk)`);
    }
    return s;
  };
  const onChain = await verifyOnChainEpoch(publicClient as unknown as EpochReader, chainCheck);
  console.log(
    `[1/8] Live epoch #${cfg.epochId} matches local tickets: leg ${onChain.legAmountRaw} raw, ` +
      `settled=${onChain.legSettled}, ${onChain.secondsLeft}s to deadline`,
  );
  const tokenAddress = onChain.token;

  const predictedPayTo = (await publicClient.readContract({
    address: cfg.clearinghouseAddress,
    abi: CLEARINGHOUSE_ABI,
    functionName: "predictDebtorReceiver",
    args: [BigInt(cfg.epochId), debtorAccount.address],
  })) as HexAddress;
  const receiverBalance = () =>
    publicClient.readContract({ address: tokenAddress, abi: ERC20_ABI, functionName: "balanceOf", args: [predictedPayTo] }) as Promise<bigint>;
  const codeBefore = await publicClient.getCode({ address: predictedPayTo });
  const payToHadZeroCodeBeforeSweep = !codeBefore || codeBefore === "0x";

  // ---- 2. Resume or start exactly one payment attempt for this leg ----
  const store = new PaymentAttemptStore(cfg.attemptsDir ?? STATE_DIR);
  const key = attemptKey(cfg.chainId, cfg.clearinghouseAddress, cfg.epochId, debtorAccount.address);
  const outDir = cfg.chainId === 31337 ? resolve(STATE_DIR, "local") : EVIDENCE_DIR;
  const perAttempt = resolve(outDir, "settlements", `${key}.json`);
  const releaseLock = store.acquireLock(key);
  try {
  let attempt = store.load(key);
  let authorizationCanceled = false;
  if (attempt?.authorizationCancellationTxHash) {
    const nonce = attempt.prepared?.eip712.message.nonce;
    if (attempt.stage !== "authorized" || cfg.protocol !== "eip3009" || typeof nonce !== "string" || !/^0x[0-9a-f]{64}$/i.test(nonce)) {
      throw new Error("Stored cancellation does not identify an unsubmitted EIP-3009 authorization");
    }
    const [receipt, finalizedBlock] = await Promise.all([
      publicClient.getTransactionReceipt({ hash: attempt.authorizationCancellationTxHash }),
      publicClient.getBlock({ blockTag: "finalized" }),
    ]);
    const block = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
    if (block.hash !== receipt.blockHash || !matchesFinalizedCancellation(receipt, finalizedBlock.number, { token: tokenAddress, authorizer: debtorAccount.address, nonce })) {
      throw new Error("Stored authorization cancellation is not verified on the finalized chain");
    }
    authorizationCanceled = true;
  }
  const plan = planPayment({
    attempt,
    legSettled: onChain.legSettled,
    receiverBalanceRaw: await receiverBalance(),
    legAmountRaw: onChain.legAmountRaw,
    chainNowUnix: onChain.chainNowUnix,
    authorizationCanceled,
  });
  console.log(`[2/8] pay_to=${predictedPayTo}; recorded attempt=${attempt?.stage ?? "none"}; plan=${plan}`);
  const previousEvidence = await readJsonIfExists<LiveSettlementEvidence>(perAttempt);
  if (plan === "already-settled" && onChain.epochSettled && previousEvidence?.allCreditorsReconciled) {
    return previousEvidence;
  }
  if (plan === "await-authorization-expiry") {
    const exp = authorizationExpiryUnix(attempt?.prepared);
    throw new Error(
      `A signature for order ${attempt?.orderId} may have reached HSP but its outcome was not recorded. ` +
        `Not authorizing another payment until it expires on-chain at ${exp ? new Date(exp * 1000).toISOString() : "its deadline"}; re-run after that (or once the receiver is funded).`,
    );
  }
  // A funded receiver from a known HSP order still checks finality once unless a prior poll already recorded 30001/10003.
  let orderId = attempt?.orderId ?? "none";
  let prepared = attempt?.prepared;
  let finalized = attempt?.finalized;
  let tracking = attempt?.tracking;

  const priorRecoveryCandidate = plan === "sweep-only" ? findRecoverableHspContext(tracking) : undefined;
  const pollKnownOrder = plan === "sweep-only" && attempt !== undefined && attempt.stage !== "ordering" && !priorRecoveryCandidate;

  const shouldPoll = !recordedHspFinality(tracking) && (plan === "pay" || plan === "resume-submit" || plan === "resume-poll" || pollKnownOrder);
  const needsHsp = shouldPoll || plan === "pay" || plan === "resume-submit";
  const hsp = new HspMcpClient(cfg.mcpUrl ?? HSP_QA_MCP_URL);
  if (needsHsp) {
    const health = await hsp.checkHealth();
    if (!health.ok) throw new Error(`HSP MCP health failed (HTTP ${health.status}). Ensure egress IP is allowlisted first.`);
    await hsp.initialize();
  }
  if (plan === "pay" || plan === "resume-submit") {
    const tools = await hsp.listTools();
    if (tools.missing.length > 0) throw new Error(`HSP MCP missing required tools: ${tools.missing.join(", ")}`);
    const config = await hsp.callTool<{
      networks: Array<{ chain_id: number; name: string }>;
      tokens: Array<{ chain_id: number; address: string; symbol: string; payment_protocol: string }>;
    }>("get_chain_config", {});
    if (!config.networks?.some((network) => network.chain_id === cfg.chainId && network.name === cfg.network) ||
        !config.tokens?.some((token) => token.chain_id === cfg.chainId && token.symbol === cfg.coin &&
          token.address.toLowerCase() === tokenAddress.toLowerCase() && token.payment_protocol === cfg.protocol)) {
      throw new Error("HSP QA does not advertise this clearinghouse's network, token and signing protocol");
    }
    console.log("[2/8] HSP chain configuration matches the live clearinghouse");
  }

  // ---- 3. New order → firewall → Gate #1 → sign → finalize (recorded as authorized) ----
  if (plan === "pay") {
    await requireTimeLeft("authorize a new payment");
    tracking = undefined;
    orderId = `CLEARLINE-EP${cfg.epochId}-${Date.now()}`;
    const paymentRequestId = `PR-${orderId}`;
    attempt = store.save({ key, stage: "ordering", orderId });
    const cart = HspMcpClient.buildCartMandate({
      orderId,
      paymentRequestId,
      merchantName: HSP_TEAM_NAME,
      payTo: predictedPayTo,
      network: cfg.network,
      chainId: cfg.chainId,
      tokenAddress,
      coin: cfg.coin,
      usdValue: cfg.usdValue ?? "0.182",
      lineItemLabel: `Clearline Epoch #${cfg.epochId} Multilateral Net Settlement`,
    });
    const order = await hsp.callTool<{ flow_id?: string; payment_request_id?: string; merchant_name?: string }>("create_order", {
      merchant_name: HSP_TEAM_NAME, pay_to: predictedPayTo, cart_mandate: cart,
    });
    if (typeof order.flow_id !== "string" || !order.flow_id || order.payment_request_id !== paymentRequestId || order.merchant_name !== HSP_TEAM_NAME) {
      throw new Error("HSP create_order did not return the expected merchant, payment request and checkout flow id");
    }
    console.log("[3/8] HSP order created");
    await hsp.callTool("get_order", { flow_id: order.flow_id });
    console.log("[3/8] HSP order loaded by flow id");

    const debtorProof = epoch.debtorProofs.get(debtorAccount.address.toLowerCase())!;
    for (let quoteAttempt = 1; ; quoteAttempt++) {
      if (quoteAttempt > 3) throw new Error("HSP quote kept expiring (30043); re-run to start a fresh order");
      const quote = await hsp.callTool<HspPreparePaymentReply>("prepare_payment", {
        flow_id: order.flow_id,
        payer: debtorAccount.address,
        protocol: cfg.protocol,
      });
      if (quote.payment_request_id !== paymentRequestId || (quote.flow_id !== undefined && quote.flow_id !== order.flow_id)) {
        throw new Error("HSP prepare_payment changed the order's payment request or flow id");
      }
      prepared = { ...quote, flow_id: order.flow_id };
      await requireTimeLeft("authorize a new payment");
      const payerBalance = (await publicClient.readContract({ address: tokenAddress, abi: ERC20_ABI, functionName: "balanceOf", args: [debtorAccount.address] })) as bigint;
      const fw = verifyBeforeHspSigning(prepared, {
        epochId: cfg.epochId,
        debtorAddress: debtorAccount.address,
        expectedPayTo: predictedPayTo,
        expectedChainId: cfg.chainId,
        expectedTokenAddress: tokenAddress,
        expectedProtocol: cfg.protocol,
        expectedPermit2Spender: cfg.expectedPermit2Spender,
        maxRateToleranceBps: 100,
        payerTokenBalanceRaw: payerBalance,
        localTickets: epoch.tickets,
        committedEpochRoot: onChain.epochRoot as `0x${string}`,
        merkleProof: debtorProof,
      });
      if (!fw.ok) {
        if (fw.code === "QUOTE_EXPIRED_30043") {
          console.log(`[4/8] Quote expired (30043) on attempt ${quoteAttempt}; re-calling prepare_payment...`);
          continue;
        }
        throw new Error(`Debtor Signing Firewall refused quote: ${fw.code} — ${fw.reason}`);
      }
      if (cfg.protocol === "permit2") {
        // Permit2 can only pull what the debtor has approved to the Permit2 contract itself.
        const permit2 = prepared.eip712.domain.verifyingContract as HexAddress;
        const allowance = (await publicClient.readContract({ address: tokenAddress, abi: ERC20_ABI, functionName: "allowance", args: [debtorAccount.address, permit2] })) as bigint;
        if (allowance < BigInt(prepared.token_total_raw)) {
          throw new Error(
            `Permit2 allowance too low: ${debtorAccount.address} has approved ${allowance} raw of token ${tokenAddress} to Permit2 ${permit2}; ` +
              `approve at least ${prepared.token_total_raw} raw (token.approve(${permit2}, amount)) from the debtor wallet, then re-run.`,
          );
        }
      }
      console.log("[4/8] Live chain check + Signing Firewall + Anti-Omission Completeness: PASS");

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
      if (Date.parse(prepared.quote_expires_at) <= Date.now()) {
        console.log("[5/8] Quote expired while reviewing Gate #1; re-quoting (30043 guard)...");
        continue;
      }
      const { signature } = await signHspEip712Payload(debtorAccount, prepared.eip712);
      // Recorded BEFORE the signature leaves: if this run dies now, no later run creates a second authorization.
      attempt = store.save({ key, stage: "authorizing", orderId, prepared });
      finalized = await hsp.callTool<Record<string, unknown>>("finalize_payment", {
        signature,
        payment_payload: prepared.payment_payload,
        payment_mandate_contents: prepared.payment_mandate_contents,
        cart_hash: prepared.cart_hash,
      });
      attempt = store.save({ key, stage: "authorized", orderId, prepared, finalized });
      console.log("[5/8] finalize_payment complete (authorization recorded):", JSON.stringify(finalized));
      break;
    }
  }

  // ---- 4. Gate #2 → re-check chain → record submitting → submit ----
  if (plan === "pay" || plan === "resume-submit") {
    if (!prepared || !finalized) throw new Error(`Recorded attempt ${key} has no authorization to submit`);
    // prepare_payment already locked the quote. estimate_fee would replace it after the wallet signed.
    const submitArgs = buildSubmitPaymentArgs(prepared, finalized, { orderId, payTo: predictedPayTo });
    const quoteExpiresAt = Date.parse(prepared.quote_expires_at);
    if (!Number.isFinite(quoteExpiresAt) || quoteExpiresAt <= Date.now()) {
      throw new Error(`Order ${orderId} has an expired quote; wait for its recorded authorization to expire before retrying`);
    }
    await promptHumanConfirmation(
      `[6/8 HUMAN CONFIRMATION GATE #2 — BEFORE SUBMIT]\n` +
        `  order_id:        ${orderId}\n` +
        `  payer:           ${debtorAccount.address}\n` +
        `  pay_to (CREATE2):${predictedPayTo}\n` +
        `  token_total_raw: ${prepared.token_total_raw}\n` +
        `  quote_total_usd: ${prepared.payment_details_total ?? "unavailable"}\n` +
        `  quote_expires:   ${prepared.quote_expires_at}`,
    );
    const recheck = await requireTimeLeft("submit the payment");
    if (recheck.legSettled || (await receiverBalance()) >= recheck.legAmountRaw) {
      throw new Error("Leg was settled or the receiver funded while waiting at Gate #2; not submitting. Re-run to sweep.");
    }
    if (quoteExpiresAt <= Date.now()) {
      throw new Error(`Order ${orderId} quote expired while awaiting submission approval; the recorded authorization must expire before retrying`);
    }
    attempt = store.save({ key, stage: "submitting", orderId, prepared, finalized });
    try {
      console.log("[6/8] submit_payment:", JSON.stringify(await hsp.callTool("submit_payment", submitArgs)));
    } catch (err) {
      if ((err as Error).message.includes("30043")) {
        throw new Error(
          `Gateway returned 30043 at submit for order ${orderId}. Re-run to query the recorded payment before any recovery.`,
        );
      }
      throw err;
    }
  }

  // ---- Poll (new submission or resumed attempt) ----
  let pollError: Error | undefined;
  if (shouldPoll) {
    if (!attempt || !prepared) throw new Error(`Recorded order ${orderId} has no payment request to query`);
    const recorded = attempt;
    try {
      tracking = await pollHspPayment({
        paymentRequestId: prepared.payment_request_id,
        flowId: prepared.flow_id,
        merchantName: HSP_TEAM_NAME,
        tracking,
        timeoutSeconds: pollTimeoutSeconds,
        query: (args) => hsp.callTool("query_payment", args),
        save: (nextTracking) => {
          tracking = nextTracking;
          store.save({ ...recorded, tracking: nextTracking, stage: recordedHspFinality(nextTracking) ? "paid" : recorded.stage });
        },
      });
    } catch (err) {
      pollError = err as Error;
    }
  }

  const hspFinality = recordedHspFinality(tracking);
  let onChainRecovery: OnChainRecoveryEvidence | undefined;
  let recoveryCandidate: ReturnType<typeof findRecoverableHspContext>;
  let recoveryTransferredRaw: bigint | undefined;

  if (!hspFinality && plan !== "already-settled") {
    recoveryCandidate = findRecoverableHspContext(tracking);
    const fundedNow = (await receiverBalance()) >= onChain.legAmountRaw;
    if (recoveryCandidate && fundedNow) {
      const verified = await verifyFinalizedTransferToReceiver(publicClient as unknown as FinalizedTransferReader, {
        token: tokenAddress,
        debtor: debtorAccount.address,
        receiver: predictedPayTo,
        minAmountRaw: onChain.legAmountRaw,
        txHash: recoveryCandidate.txHash,
      });
      await promptHumanConfirmation(
        `[7/8 HUMAN RECOVERY GATE — HSP GATEWAY LOOKUP ERROR ${recoveryCandidate.gatewayErrorCode}]\n` +
          `  order_id:           ${orderId}\n` +
          `  last_hsp_status:    ${recoveryCandidate.lastStatus}\n` +
          `  payment_tx:         ${recoveryCandidate.txHash}\n` +
          `  payment_block:      ${verified.paymentBlock} (finalized head: ${verified.verifiedFinalizedBlock})\n` +
          `  transfer_verified:  ${verified.transferredRaw} raw from ${debtorAccount.address} -> ${predictedPayTo}\n` +
          `  action:             Authorize sweepDebtor() + settleEpoch() + claimFor() using finalized chain consensus`,
      );
      onChainRecovery = {
        authorized: true,
        gatewayErrorCode: recoveryCandidate.gatewayErrorCode,
        paymentBlock: verified.paymentBlock.toString(),
        verifiedFinalizedBlock: verified.verifiedFinalizedBlock.toString(),
        method: `${cfg.network} consensus finality and ERC-20 transfer receipt`,
      };
      recoveryTransferredRaw = verified.transferredRaw;
      if (attempt) {
        attempt = store.save({ ...attempt, tracking, stage: "paid" });
      }
    } else if (pollError) {
      throw pollError;
    }
  }

  const hasHspEvidence = Boolean(hspFinality || (onChainRecovery && recoveryCandidate));
  const attr = hspFinality ? hspFinality.attributionVerified : recoveryCandidate?.attributionVerified;
  const attributionReported: LiveSettlementEvidence["attributionReported"] = !hasHspEvidence
    ? "not-queried"
    : attr === true
      ? "true"
      : attr === false
        ? "false"
        : "missing";
  const hspQaReport = formatHspQaReport({
    status: hspFinality?.status ?? (onChainRecovery && recoveryCandidate ? recoveryCandidate.lastStatus : "receiver-funded"),
    merchantName: HSP_TEAM_NAME,
    attributionVerified: attr === true,
    network: cfg.network,
    tokenTotalRaw: prepared?.token_total_raw ?? recoveryTransferredRaw?.toString(),
    toPayAddress: predictedPayTo,
    payerAddress: debtorAccount.address,
    txSignature: hspFinality?.transactionHash ?? recoveryCandidate?.txHash,
    statusNote:
      onChainRecovery && recoveryCandidate
        ? `HSP last reported ${recoveryCandidate.lastStatus}. ${cfg.network} finalized the transfer at block ${onChainRecovery.verifiedFinalizedBlock} and HSP returned gateway lookup error ${onChainRecovery.gatewayErrorCode}.`
        : undefined,
  });

  // ---- 5. Sweep, settle, collect claims, reconcile against the contract ----
  const receiverBalanceBeforeSweep = await receiverBalance();
  const debtorBondBefore = (await publicClient.readContract({ address: cfg.clearinghouseAddress, abi: CLEARINGHOUSE_ABI, functionName: "initialMargin", args: [debtorAccount.address] })) as bigint;
  let sweepTxHash = "not-needed";
  if (plan !== "already-settled") {
    if (receiverBalanceBeforeSweep < onChain.legAmountRaw) {
      throw new Error(`Receiver holds ${receiverBalanceBeforeSweep} raw, below the ${onChain.legAmountRaw} raw leg; not sweeping`);
    }
    sweepTxHash = await executorClient.writeContract({ address: cfg.clearinghouseAddress, abi: CLEARINGHOUSE_ABI, functionName: "sweepDebtor", args: [BigInt(cfg.epochId), debtorAccount.address], chain: null });
    await requireSuccess(publicClient, sweepTxHash as `0x${string}`, "sweepDebtor");
  }

  const epochNow = (await publicClient.readContract({ address: cfg.clearinghouseAddress, abi: EPOCH_READ_ABI, functionName: "epochs", args: [BigInt(cfg.epochId)] })) as readonly unknown[];
  const [settledDebtors, debtorCount, epochSettled] = [epochNow[5] as bigint, epochNow[6] as bigint, epochNow[10] as boolean];
  let settleTxHash = "not-needed";
  if (!epochSettled) {
    if (settledDebtors !== debtorCount) {
      throw new Error(`Swept; epoch #${cfg.epochId} still waits on ${debtorCount - settledDebtors} other debtor leg(s) before settleEpoch`);
    }
    settleTxHash = await executorClient.writeContract({ address: cfg.clearinghouseAddress, abi: CLEARINGHOUSE_ABI, functionName: "settleEpoch", args: [BigInt(cfg.epochId)], chain: null });
    await requireSuccess(publicClient, settleTxHash as `0x${string}`, "settleEpoch");
  }

  // settleEpoch only allocates; collect each creditor's payout (permissionless, always paid to the creditor).
  const expectedCreditors = cfg.expectedCreditors ?? epoch.netting.creditors;
  const readBalances = async () => {
    const m = new Map<string, bigint>();
    for (const c of expectedCreditors) {
      m.set(c.account.toLowerCase(), (await publicClient.readContract({ address: tokenAddress, abi: ERC20_ABI, functionName: "balanceOf", args: [c.account] })) as bigint);
    }
    return m;
  };
  const readLegs = async () =>
    (await publicClient.readContract({ address: cfg.clearinghouseAddress, abi: CLEARINGHOUSE_ABI, functionName: "getEpochCreditors", args: [BigInt(cfg.epochId)] })) as ReadonlyArray<{ creditor: HexAddress; allocated: bigint; paidOut: bigint }>;

  const beforeMap = await readBalances();
  const { claimTxHashes, claimedThisRun, claimFailures } = await collectClaims(readLegs, async (creditor) => {
    const claimTx = await executorClient.writeContract({ address: cfg.clearinghouseAddress, abi: CLEARINGHOUSE_ABI, functionName: "claimFor", args: [BigInt(cfg.epochId), creditor], chain: null });
    await requireSuccess(publicClient, claimTx, `claimFor(${creditor})`);
    return claimTx;
  });
  for (const f of claimFailures) console.error(`[8/8] claimFor(${f.creditor}) failed; payout stays claimable: ${f.error}`);
  const afterMap = await readBalances();
  const legsAfter = new Map((await readLegs()).map((l) => [l.creditor.toLowerCase(), { allocated: l.allocated, paidOut: l.paidOut }]));
  const { rows: creditorReconciliation, allMatched } = reconcileCreditorDeltas(expectedCreditors, beforeMap, afterMap, {
    legs: legsAfter,
    claimedThisRun,
  });

  const debtorBondAfter = (await publicClient.readContract({ address: cfg.clearinghouseAddress, abi: CLEARINGHOUSE_ABI, functionName: "initialMargin", args: [debtorAccount.address] })) as bigint;
  const legNow = await verifyOnChainEpoch(publicClient as unknown as EpochReader, chainCheck);

  const evidence: LiveSettlementEvidence = {
    recordedAtIso: new Date().toISOString(),
    mode: hasHspEvidence ? "LIVE_HSP_QA_AND_ONCHAIN" : "ONCHAIN_SETTLEMENT_ONLY",
    epochId: cfg.epochId,
    settlementChainId: cfg.chainId,
    settlementNetwork: cfg.network,
    clearinghouseAddress: cfg.clearinghouseAddress,
    tokenAddress,
    debtorAddress: debtorAccount.address,
    predictedCreate2PayTo: predictedPayTo,
    payToHadZeroCodeBeforeSweep,
    paymentPlan: plan,
    orderId,
    paymentSafeObservedAtIso: tracking?.observations.find((row) => row.status === "payment-safe")?.observedAtIso ?? null,
    paymentFinalizedObservedAtIso: hspFinality?.observedAtIso ?? null,
    attributionReported,
    hspQaReport,
    receiverBalanceBeforeSweepRaw: receiverBalanceBeforeSweep.toString(),
    sweepTxHash,
    settleTxHash,
    claimTxHashes,
    claimFailures,
    debtorLegOutcome: legNow.legDefaulted ? "liquidated" : legNow.legSettled ? "paid" : "open",
    debtorBondBeforeRaw: debtorBondBefore.toString(),
    debtorBondAfterRaw: debtorBondAfter.toString(),
    reusableBondIntact: debtorBondAfter >= debtorBondBefore,
    creditorReconciliation,
    allCreditorsReconciled: allMatched,
    hspTracking: tracking,
    ...(onChainRecovery ? { onChainRecovery } : {}),
  };

  // One receipt per attempt; a later claims-only or sweep-only run keeps the original HSP proof.
  // Local test chains never write into the published evidence.
  const merged = mergeSettlementReceipt(previousEvidence, evidence);
  await mkdir(dirname(perAttempt), { recursive: true });
  await writeFile(perAttempt, JSON.stringify(merged, null, 2) + "\n", "utf8");
  await writeFile(resolve(outDir, "live-settlement-receipt.json"), JSON.stringify(merged, null, 2) + "\n", "utf8");
  console.log(`[8/8] Settlement receipt saved to ${perAttempt} (latest copy: ${resolve(outDir, "live-settlement-receipt.json")})`);
  return merged;
  } finally {
    releaseLock();
  }
}

async function requireSuccess(
  publicClient: ReturnType<typeof createPublicClient>,
  hash: `0x${string}`,
  label: string,
): Promise<void> {
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${label} transaction ${hash} reverted`);
}

async function readJsonIfExists<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/**
 * Validate the gateway's finalized mandate against the approved quote and forward its JSON unchanged.
 */
export function buildSubmitPaymentArgs(
  prepared: HspPreparePaymentReply,
  finalized: Record<string, unknown>,
  recorded: { orderId: string; payTo: HexAddress },
): Record<string, unknown> {
  const mismatch = (field: string, expected: string) => {
    const v = finalized[field];
    return v !== undefined && String(v).toLowerCase() !== expected.toLowerCase();
  };
  const checks: Array<[string, string]> = [
    ["payment_request_id", prepared.payment_request_id],
    ["order_id", recorded.orderId],
    ["pay_to", recorded.payTo],
    ["token_total_raw", prepared.token_total_raw],
  ];
  if (prepared.flow_id) checks.push(["flow_id", prepared.flow_id]);
  for (const [field, expected] of checks) {
    if (mismatch(field, expected)) {
      throw new Error(`finalize_payment returned ${field}=${String(finalized[field])}, but the recorded value is ${expected}; not submitting`);
    }
  }
  const mandateJson = finalized.payment_mandate_json;
  if (finalized.cart_hash !== prepared.cart_hash || typeof mandateJson !== "string") {
    throw new Error("finalize_payment did not return a mandate for the recorded cart");
  }
  const request = JSON.parse(mandateJson) as {
    payment_mandate?: {
      user_authorization?: string;
      payment_mandate_contents?: {
        payment_mandate_id?: string;
        payment_details_id?: string;
        payment_response?: { request_id?: string; details?: { payment_payload?: string } };
      };
    };
  };
  const mandate = request?.payment_mandate;
  const contents = mandate?.payment_mandate_contents;
  const response = contents?.payment_response;
  if (Object.keys(request ?? {}).length !== 1 || !mandate?.user_authorization ||
      contents?.payment_mandate_id !== prepared.payment_request_id || response?.request_id !== prepared.payment_request_id ||
      (prepared.payment_details_id !== undefined && contents.payment_details_id !== prepared.payment_details_id)) {
    throw new Error("finalize_payment returned a mandate with a different payment request or payment details id");
  }
  const encodedPayload = response.details?.payment_payload;
  if (typeof encodedPayload !== "string" || !encodedPayload) throw new Error("Finalized mandate has no signed x402 payload");
  const signed = JSON.parse(Buffer.from(encodedPayload, "base64").toString("utf8")) as Record<string, unknown>;
  const { payload: quotedPayload, ...quote } = prepared.payment_payload;
  const { payload: signedPayload, ...envelope } = signed;
  const { signature, ...authorization } = signedPayload as Record<string, unknown> ?? {};
  const { signature: _unsigned, ...quotedAuthorization } = quotedPayload as Record<string, unknown> ?? {};
  if (typeof signature !== "string" || !/^0x[0-9a-f]{130}$/i.test(signature) ||
      canonicalJSON(envelope) !== canonicalJSON(quote) || canonicalJSON(authorization) !== canonicalJSON(quotedAuthorization)) {
    throw new Error("finalize_payment changed the quoted x402 payload or omitted the signature");
  }
  return { payment_mandate_json: mandateJson };
}

/** Claims each creditor independently: one failure never stops the others, and a payout collected by someone else counts. */
export async function collectClaims(
  readLegs: () => Promise<ReadonlyArray<{ creditor: HexAddress; allocated: bigint; paidOut: bigint }>>,
  claim: (creditor: HexAddress) => Promise<`0x${string}`>,
): Promise<{ claimTxHashes: `0x${string}`[]; claimedThisRun: Set<string>; claimFailures: Array<{ creditor: HexAddress; error: string }> }> {
  const claimTxHashes: `0x${string}`[] = [];
  const claimedThisRun = new Set<string>();
  const claimFailures: Array<{ creditor: HexAddress; error: string }> = [];
  for (const leg of await readLegs()) {
    if (leg.allocated <= leg.paidOut) continue;
    try {
      claimTxHashes.push(await claim(leg.creditor));
      claimedThisRun.add(leg.creditor.toLowerCase());
    } catch (err) {
      const fresh = (await readLegs()).find((l) => l.creditor.toLowerCase() === leg.creditor.toLowerCase());
      if (fresh && fresh.paidOut >= fresh.allocated) continue; // another caller collected it meanwhile
      claimFailures.push({ creditor: leg.creditor, error: (err as Error).message.split("\n")[0] });
    }
  }
  return { claimTxHashes, claimedThisRun, claimFailures };
}

/**
 * Combines a re-run's receipt with the attempt's earlier one: earlier sweep/settle/claim transactions are kept,
 * and the HSP payment proof from the run that actually paid is never replaced by a run that only swept or claimed.
 */
export function mergeSettlementReceipt(
  previous: LiveSettlementEvidence | undefined,
  current: LiveSettlementEvidence,
): LiveSettlementEvidence {
  if (!previous) return current;
  const onChain: LiveSettlementEvidence = {
    ...current,
    sweepTxHash: current.sweepTxHash === "not-needed" ? previous.sweepTxHash : current.sweepTxHash,
    settleTxHash: current.settleTxHash === "not-needed" ? previous.settleTxHash : current.settleTxHash,
    claimTxHashes: [...previous.claimTxHashes, ...current.claimTxHashes],
    receiverBalanceBeforeSweepRaw: current.sweepTxHash === "not-needed" ? previous.receiverBalanceBeforeSweepRaw : current.receiverBalanceBeforeSweepRaw,
    debtorBondBeforeRaw: previous.debtorBondBeforeRaw,
    reusableBondIntact: BigInt(current.debtorBondAfterRaw) >= BigInt(previous.debtorBondBeforeRaw),
  };
  if (current.mode === "LIVE_HSP_QA_AND_ONCHAIN" || previous.mode !== "LIVE_HSP_QA_AND_ONCHAIN") return onChain;
  return {
    ...onChain,
    mode: previous.mode,
    paymentPlan: previous.paymentPlan,
    orderId: previous.orderId,
    paymentSafeObservedAtIso: previous.paymentSafeObservedAtIso,
    paymentFinalizedObservedAtIso: previous.paymentFinalizedObservedAtIso,
    hspTracking: previous.hspTracking,
    onChainRecovery: previous.onChainRecovery,
    attributionReported: previous.attributionReported,
    hspQaReport: previous.hspQaReport,
    payToHadZeroCodeBeforeSweep: previous.payToHadZeroCodeBeforeSweep,
  };
}
