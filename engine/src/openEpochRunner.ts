import { createPublicClient, createWalletClient, http, parseAbi, type Hash } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { buildCyclicAuditEpoch, type OperatorAddressOverrides } from "./desk.ts";
import { collectEpochApprovals, type EpochLeg } from "./epochApproval.ts";
import { promptHumanConfirmation } from "./settleRunner.ts";
import type { HexAddress, NetLeg } from "./types.ts";

const CLEARINGHOUSE_ABI = parseAbi([
  "function token() view returns (address)",
  "function coordinator() view returns (address)",
  "function nextEpochId() view returns (uint256)",
  "function initialMargin(address member) view returns (uint256)",
  "function defaultFundBalanceOf(address member) view returns (uint256)",
  "function counterpartyAllowed(address member, address counterparty) view returns (bool)",
  "function depositInitialMargin(uint256 amount)",
  "function depositDefaultFund(uint256 amount)",
  "function setCounterpartiesAllowed(address[] counterparties, bool allowed)",
  "function openEpoch(bytes32 epochRoot, bytes32 excludedRoot, (address account, uint256 amount)[] debtors, (address account, uint256 amount)[] creditors, uint64 settlementDeadline, bool enforceAllowlist, bytes[] signatures) returns (uint256)",
  "function predictDebtorReceiver(uint256 epochId, address debtor) view returns (address)",
  // Errors, so a refusal prints its name instead of a raw selector
  "error OnlyCoordinator()",
  "error EmptyLegs()",
  "error DeadlineInPast()",
  "error MemberIsFrozen(address member)",
  "error UnsortedOrDuplicateAccount(address account)",
  "error ConservationViolated(uint256 totalDebits, uint256 totalCredits)",
  "error MarginCapExceeded(address debtor, uint256 netDebit, uint256 maxAllowed)",
  "error Cover1CapExceeded(address debtor, uint256 uncoveredExposure, uint256 availableDefaultFund)",
  "error CounterpartyNotAllowed(address debtor, address creditor)",
  "error SignatureCountMismatch(uint256 expected, uint256 provided)",
  "error ParticipantSignatureMissing(address account)",
]);
const ERC20_ABI = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

export const OPERATOR_IDS = ["desk", "audit", "depth", "feed", "veri"] as const;
export type OperatorId = (typeof OPERATOR_IDS)[number];
export type OperatorKeys = Record<OperatorId, `0x${string}`>;

/** Reads OPERATOR_KEY_DESK … OPERATOR_KEY_VERI. Returns undefined if none are set; throws if only some are. */
export function operatorKeysFromEnv(env: NodeJS.ProcessEnv = process.env): OperatorKeys | undefined {
  const entries = OPERATOR_IDS.map((id) => [id, env[`OPERATOR_KEY_${id.toUpperCase()}`]] as const);
  const missing = entries.filter(([, k]) => !k).map(([id]) => `OPERATOR_KEY_${id.toUpperCase()}`);
  if (missing.length === OPERATOR_IDS.length) return undefined;
  if (missing.length > 0) throw new Error(`Set all five operator keys; missing ${missing.join(", ")}`);
  return Object.fromEntries(entries) as OperatorKeys;
}

export function operatorAddressesFromKeys(keys: OperatorKeys): Required<OperatorAddressOverrides> {
  return Object.fromEntries(OPERATOR_IDS.map((id) => [id, privateKeyToAccount(keys[id]).address])) as Required<
    OperatorAddressOverrides
  >;
}

/** openEpoch requires strictly ascending addresses within debtors and within creditors. */
export function toSortedLegs(legs: NetLeg[]): EpochLeg[] {
  return legs
    .map((l) => ({ account: l.account, amount: l.amountRaw }))
    .sort((a, b) => (BigInt(a.account) < BigInt(b.account) ? -1 : 1));
}

export interface OpenEpochConfig {
  rpcUrl: string;
  clearinghouse: HexAddress;
  coordinatorKey: `0x${string}`;
  operatorKeys: OperatorKeys;
  /** Time the net debtor has to pay through HSP before anyone may liquidate it. */
  deadlineSeconds: number;
  bondRaw?: bigint;
  fundShareRaw?: bigint;
  /** Skip the interactive YES gates (for local test chains only). */
  assumeYes?: boolean;
}

export interface OpenEpochResult {
  chainId: number;
  clearinghouse: HexAddress;
  epochId: number;
  epochRoot: string;
  excludedRoot: string;
  settlementDeadline: number;
  debtors: Array<{ account: HexAddress; amountRaw: string; payTo: HexAddress }>;
  creditors: Array<{ account: HexAddress; amountRaw: string }>;
  setupTxs: Hash[];
  openEpochTx: Hash;
}

/**
 * Brings the five operator wallets to the demo setup and opens the next epoch on-chain:
 * 1. Human Decision #1: each wallet posts its reusable deposit and safety-fund share (only what is missing).
 * 2. Human Decision #2: each wallet allowlists the other four (only pairs not yet allowed).
 * 3. Recomputes the cyclic audit netting for `nextEpochId`, every participant signs the exact epoch,
 *    and the coordinator submits `openEpoch` with all signatures.
 * Prints each debtor's CREATE2 `pay_to` for the HSP payment (`npm run hsp:settle`).
 */
export async function setupMembersAndOpenEpoch(cfg: OpenEpochConfig): Promise<OpenEpochResult> {
  const bondRaw = cfg.bondRaw ?? 50_000n;
  const fundShareRaw = cfg.fundShareRaw ?? 30_000n;
  const publicClient = createPublicClient({ transport: http(cfg.rpcUrl) });
  const chainId = await publicClient.getChainId();
  if (cfg.assumeYes && chainId !== 31337) {
    throw new Error(`ASSUME_YES is only allowed on a local test chain (31337), not chain ${chainId}`);
  }

  const coordinator = privateKeyToAccount(cfg.coordinatorKey);
  const onChainCoordinator = (await publicClient.readContract({
    address: cfg.clearinghouse,
    abi: CLEARINGHOUSE_ABI,
    functionName: "coordinator",
  })) as HexAddress;
  if (onChainCoordinator.toLowerCase() !== coordinator.address.toLowerCase()) {
    throw new Error(`COORDINATOR key is ${coordinator.address}, but the contract's coordinator is ${onChainCoordinator}`);
  }
  const token = (await publicClient.readContract({
    address: cfg.clearinghouse,
    abi: CLEARINGHOUSE_ABI,
    functionName: "token",
  })) as HexAddress;

  const accounts = new Map<OperatorId, PrivateKeyAccount>(
    OPERATOR_IDS.map((id) => [id, privateKeyToAccount(cfg.operatorKeys[id])]),
  );
  const addresses = operatorAddressesFromKeys(cfg.operatorKeys);

  // ---- Plan: only what is missing, so re-running is safe ----
  type Step = { id: OperatorId; label: string; fn: "depositInitialMargin" | "depositDefaultFund" | "setCounterpartiesAllowed"; args: unknown[]; tokenNeeded: bigint };
  const steps: Step[] = [];
  for (const id of OPERATOR_IDS) {
    const addr = addresses[id];
    const margin = (await publicClient.readContract({ address: cfg.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: "initialMargin", args: [addr] })) as bigint;
    if (margin < bondRaw) {
      steps.push({ id, label: `deposit ${bondRaw - margin} raw`, fn: "depositInitialMargin", args: [bondRaw - margin], tokenNeeded: bondRaw - margin });
    }
    const fundShare = (await publicClient.readContract({ address: cfg.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: "defaultFundBalanceOf", args: [addr] })) as bigint;
    if (fundShare === 0n) {
      steps.push({ id, label: `safety-fund share ${fundShareRaw} raw`, fn: "depositDefaultFund", args: [fundShareRaw], tokenNeeded: fundShareRaw });
    }
    const missingPeers: HexAddress[] = [];
    for (const peer of OPERATOR_IDS) {
      if (peer === id) continue;
      const allowed = await publicClient.readContract({ address: cfg.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: "counterpartyAllowed", args: [addr, addresses[peer]] });
      if (!allowed) missingPeers.push(addresses[peer]);
    }
    if (missingPeers.length > 0) {
      steps.push({ id, label: `allowlist ${missingPeers.length} counterparties`, fn: "setCounterpartiesAllowed", args: [missingPeers, true], tokenNeeded: 0n });
    }
  }

  for (const id of OPERATOR_IDS) {
    const needed = steps.filter((s) => s.id === id).reduce((acc, s) => acc + s.tokenNeeded, 0n);
    if (needed === 0n) continue;
    const bal = (await publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: "balanceOf", args: [addresses[id]] })) as bigint;
    if (bal < needed) throw new Error(`${id} (${addresses[id]}) holds ${bal} raw of ${token}, needs ${needed}`);
  }

  const setupTxs: Hash[] = [];
  if (steps.length > 0) {
    const summary = steps.map((s) => `  - ${s.id} ${addresses[s.id]}: ${s.label}`).join("\n");
    if (!cfg.assumeYes) {
      await promptHumanConfirmation(`Chain ${chainId}, clearinghouse ${cfg.clearinghouse}. Operator setup (Human Decisions #1 risk and #2 counterparties):\n${summary}`);
    }
    for (const s of steps) {
      const wallet = createWalletClient({ account: accounts.get(s.id)!, transport: http(cfg.rpcUrl) });
      if (s.tokenNeeded > 0n) {
        const allowance = (await publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: "allowance", args: [addresses[s.id], cfg.clearinghouse] })) as bigint;
        if (allowance < s.tokenNeeded) {
          setupTxs.push(await sendAndWait(publicClient, () =>
            wallet.writeContract({ address: token, abi: ERC20_ABI, functionName: "approve", args: [cfg.clearinghouse, s.tokenNeeded], chain: null }),
          ));
        }
      }
      setupTxs.push(await sendAndWait(publicClient, () =>
        wallet.writeContract({ address: cfg.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: s.fn, args: s.args as never, chain: null }),
      ));
      console.log(`[setup] ${s.id}: ${s.label}`);
    }
  }

  // ---- Build, approve and open the epoch ----
  const epochId = Number(await publicClient.readContract({ address: cfg.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: "nextEpochId" }));
  const epoch = buildCyclicAuditEpoch(epochId, Math.floor(Date.now() / 1000), addresses);
  const debtors = toSortedLegs(epoch.netting.debtors);
  const creditors = toSortedLegs(epoch.netting.creditors);
  const latest = await publicClient.getBlock();
  const settlementDeadline = Number(latest.timestamp) + cfg.deadlineSeconds;

  const params = {
    chainId,
    clearinghouse: cfg.clearinghouse,
    epochId: BigInt(epochId),
    epochRoot: epoch.netting.epochRoot,
    excludedRoot: epoch.netting.excludedRoot,
    debtors,
    creditors,
    settlementDeadline: BigInt(settlementDeadline),
    enforceAllowlist: true,
  };
  const byAddress = new Map([...accounts.values()].map((a) => [a.address.toLowerCase(), a]));
  const signatures = await collectEpochApprovals(byAddress, params);

  const legsText = [
    ...debtors.map((l) => `  owes     ${l.account} ${l.amount} raw`),
    ...creditors.map((l) => `  is owed  ${l.account} ${l.amount} raw`),
  ].join("\n");
  if (!cfg.assumeYes) {
    await promptHumanConfirmation(
      `Open epoch #${epochId} (all ${signatures.length} participants signed). Deadline ${new Date(settlementDeadline * 1000).toISOString()}:\n${legsText}`,
    );
  }
  const coordinatorWallet = createWalletClient({ account: coordinator, transport: http(cfg.rpcUrl) });
  const openEpochTx = await sendAndWait(publicClient, () =>
    coordinatorWallet.writeContract({
      address: cfg.clearinghouse,
      abi: CLEARINGHOUSE_ABI,
      functionName: "openEpoch",
      args: [params.epochRoot, params.excludedRoot, debtors, creditors, params.settlementDeadline, true, signatures],
      chain: null,
    }),
  );

  const debtorsOut = [];
  for (const d of debtors) {
    const payTo = (await publicClient.readContract({ address: cfg.clearinghouse, abi: CLEARINGHOUSE_ABI, functionName: "predictDebtorReceiver", args: [BigInt(epochId), d.account] })) as HexAddress;
    debtorsOut.push({ account: d.account, amountRaw: d.amount.toString(), payTo });
  }

  return {
    chainId,
    clearinghouse: cfg.clearinghouse,
    epochId,
    epochRoot: params.epochRoot,
    excludedRoot: params.excludedRoot,
    settlementDeadline,
    debtors: debtorsOut,
    creditors: creditors.map((c) => ({ account: c.account, amountRaw: c.amount.toString() })),
    setupTxs,
    openEpochTx,
  };
}

/** Sends a transaction and refuses to continue if it reverted. */
async function sendAndWait(
  publicClient: ReturnType<typeof createPublicClient>,
  send: () => Promise<Hash>,
): Promise<Hash> {
  const hash = await send();
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`Transaction ${hash} reverted`);
  return hash;
}
