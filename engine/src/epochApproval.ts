import { hashTypedData } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import type { HexAddress } from "./types.ts";

/** One net leg exactly as passed to `ClearlineClearinghouse.openEpoch` (legs must be sorted by ascending address). */
export interface EpochLeg {
  account: HexAddress;
  amount: bigint;
}

export interface EpochApprovalParams {
  chainId: number;
  clearinghouse: HexAddress;
  /** Must equal the contract's `nextEpochId()` when the epoch is opened; this is what stops replays. */
  epochId: bigint;
  epochRoot: `0x${string}`;
  excludedRoot: `0x${string}`;
  debtors: EpochLeg[];
  creditors: EpochLeg[];
  settlementDeadline: bigint;
  enforceAllowlist: boolean;
}

/** EIP-712 typed data mirroring `EPOCH_APPROVAL_TYPEHASH` in ClearlineClearinghouse.sol. */
export function epochApprovalTypedData(p: EpochApprovalParams) {
  return {
    domain: { name: "Clearline", version: "1", chainId: p.chainId, verifyingContract: p.clearinghouse },
    types: {
      Leg: [
        { name: "account", type: "address" },
        { name: "amount", type: "uint256" },
      ],
      EpochApproval: [
        { name: "epochId", type: "uint256" },
        { name: "epochRoot", type: "bytes32" },
        { name: "excludedRoot", type: "bytes32" },
        { name: "debtors", type: "Leg[]" },
        { name: "creditors", type: "Leg[]" },
        { name: "settlementDeadline", type: "uint64" },
        { name: "enforceAllowlist", type: "bool" },
      ],
    },
    primaryType: "EpochApproval",
    message: {
      epochId: p.epochId,
      epochRoot: p.epochRoot,
      excludedRoot: p.excludedRoot,
      debtors: p.debtors,
      creditors: p.creditors,
      settlementDeadline: p.settlementDeadline,
      enforceAllowlist: p.enforceAllowlist,
    },
  } as const;
}

/** The digest `epochApprovalDigest(...)` returns on-chain for the same inputs. */
export function epochApprovalDigest(p: EpochApprovalParams): `0x${string}` {
  return hashTypedData(epochApprovalTypedData(p));
}

/** A participant approves the epoch only after its own software recomputed these legs from the signed tickets. */
export function signEpochApproval(account: PrivateKeyAccount, p: EpochApprovalParams): Promise<`0x${string}`> {
  return account.signTypedData(epochApprovalTypedData(p));
}

/** Signatures in the order `openEpoch` expects: debtors first, then creditors. Throws if a participant's key is missing. */
export async function collectEpochApprovals(
  accountsByAddress: Map<string, PrivateKeyAccount>,
  p: EpochApprovalParams,
): Promise<`0x${string}`[]> {
  const sigs: `0x${string}`[] = [];
  for (const leg of [...p.debtors, ...p.creditors]) {
    const account = accountsByAddress.get(leg.account.toLowerCase());
    if (!account) throw new Error(`No signing key for epoch participant ${leg.account}`);
    sigs.push(await signEpochApproval(account, p));
  }
  return sigs;
}
