import { parseAbi } from "viem";
import type { HexAddress } from "./types.ts";

export const EPOCH_READ_ABI = parseAbi([
  "function token() view returns (address)",
  "function epochs(uint256 epochId) view returns (bytes32 epochRoot, bytes32 excludedRoot, uint256 totalNetVolume, uint256 fundedAmount, uint256 uncoveredShortfall, uint256 settledDebtorCount, uint256 debtorCount, uint256 creditorCount, uint64 openedAt, uint64 settlementDeadline, bool settled)",
  "function getEpochDebtors(uint256 epochId) view returns ((address debtor, uint256 amount, uint256 paidAmount, bool settled, bool defaulted)[])",
]);

/** The subset of a viem PublicClient this check uses (lets tests pass a stub). */
export interface EpochReader {
  getChainId(): Promise<number>;
  getBlock(): Promise<{ timestamp: bigint }>;
  getCode(args: { address: HexAddress }): Promise<string | undefined>;
  readContract(args: { address: HexAddress; abi: typeof EPOCH_READ_ABI; functionName: string; args?: readonly unknown[] }): Promise<unknown>;
}

export interface OnChainEpochExpectation {
  clearinghouse: HexAddress;
  chainId: number;
  epochId: number;
  debtor: HexAddress;
  /** The debtor's own recomputation from its signed tickets. */
  expectedEpochRoot: string;
  expectedExcludedRoot: string;
  expectedNetDebitRaw: bigint;
  /** Refuse to start or continue a payment this close to the deadline. */
  minSecondsBeforeDeadline: number;
}

export interface OnChainEpochState {
  token: HexAddress;
  epochRoot: string;
  legAmountRaw: bigint;
  legSettled: boolean;
  epochSettled: boolean;
  settlementDeadline: number;
  secondsLeft: number;
}

/**
 * Checks the live chain, not a local fixture, before any payment step:
 * right chain, a deployed clearinghouse, an opened epoch whose roots match the debtor's own recomputation,
 * and a debtor leg for exactly the expected amount with time left before the deadline.
 * Returns the leg's state; throws on any mismatch.
 */
export async function verifyOnChainEpoch(client: EpochReader, exp: OnChainEpochExpectation): Promise<OnChainEpochState> {
  const rpcChainId = await client.getChainId();
  if (rpcChainId !== exp.chainId) {
    throw new Error(`RPC is chain ${rpcChainId}, but this payment is for chain ${exp.chainId}`);
  }
  const code = await client.getCode({ address: exp.clearinghouse });
  if (!code || code === "0x") throw new Error(`No contract deployed at clearinghouse ${exp.clearinghouse}`);

  const token = (await client.readContract({ address: exp.clearinghouse, abi: EPOCH_READ_ABI, functionName: "token" })) as HexAddress;
  const ep = (await client.readContract({
    address: exp.clearinghouse,
    abi: EPOCH_READ_ABI,
    functionName: "epochs",
    args: [BigInt(exp.epochId)],
  })) as readonly [string, string, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, boolean];
  const [epochRoot, excludedRoot, , , , , , , openedAt, deadline, epochSettled] = ep;
  if (openedAt === 0n) throw new Error(`Epoch #${exp.epochId} was never opened on ${exp.clearinghouse}`);
  if (epochRoot.toLowerCase() !== exp.expectedEpochRoot.toLowerCase()) {
    throw new Error(`On-chain epochRoot ${epochRoot} differs from the debtor's recomputed ${exp.expectedEpochRoot}`);
  }
  if (excludedRoot.toLowerCase() !== exp.expectedExcludedRoot.toLowerCase()) {
    throw new Error(`On-chain excludedRoot ${excludedRoot} differs from the debtor's recomputed ${exp.expectedExcludedRoot}`);
  }

  const legs = (await client.readContract({
    address: exp.clearinghouse,
    abi: EPOCH_READ_ABI,
    functionName: "getEpochDebtors",
    args: [BigInt(exp.epochId)],
  })) as ReadonlyArray<{ debtor: HexAddress; amount: bigint; settled: boolean }>;
  const leg = legs.find((l) => l.debtor.toLowerCase() === exp.debtor.toLowerCase());
  if (!leg) throw new Error(`${exp.debtor} has no debtor leg in epoch #${exp.epochId}`);
  if (leg.amount !== exp.expectedNetDebitRaw) {
    throw new Error(`On-chain leg is ${leg.amount} raw, but the debtor's tickets give ${exp.expectedNetDebitRaw}`);
  }

  const now = Number((await client.getBlock()).timestamp);
  const secondsLeft = Number(deadline) - now;
  if (!leg.settled && secondsLeft < exp.minSecondsBeforeDeadline) {
    throw new Error(`Only ${secondsLeft}s left before epoch #${exp.epochId}'s deadline; refusing to pay (liquidation risk)`);
  }

  return {
    token,
    epochRoot,
    legAmountRaw: leg.amount,
    legSettled: leg.settled,
    epochSettled,
    settlementDeadline: Number(deadline),
    secondsLeft,
  };
}
