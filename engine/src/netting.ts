import { buildMerkleTree, getMerkleProof, hashCanonical } from "./canonical.ts";
import type { HexAddress, HexHash, MerkleLeafProof, NetLeg, NettingResult, ObligationTicket } from "./types.ts";

function compareAddresses(a: HexAddress, b: HexAddress): number {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  return al < bl ? -1 : al > bl ? 1 : 0;
}

export function hashNetLegLeaf(epochId: number, role: "DEBTOR" | "CREDITOR", leg: NetLeg): HexHash {
  return hashCanonical({
    epochId,
    role,
    account: leg.account.toLowerCase(),
    amountRaw: leg.amountRaw.toString(),
  });
}

export function hashTicketLeaf(ticket: ObligationTicket): HexHash {
  return hashCanonical({
    id: ticket.id,
    epochId: ticket.epochId,
    payer: ticket.payer.toLowerCase(),
    payee: ticket.payee.toLowerCase(),
    amountRaw: ticket.amountRaw.toString(),
    nonce: ticket.nonce,
    slaHash: ticket.slaHash.toLowerCase(),
    status: ticket.status,
  });
}

/**
 * Order-independent multilateral netting engine.
 * - Excludes DISPUTED tickets BEFORE settlement (preventing irreversible HSP payouts for failed work).
 * - Sorts all accounts & tickets canonically so any permutation of input tickets yields identical
 *   net vectors, leaf order, `epochRoot`, and `excludedRoot`.
 * - Enforces exact zero-sum conservation: sum(debtors) == sum(creditors).
 */
export function computeMultilateralNetting(
  epochId: number,
  tickets: ObligationTicket[],
): {
  result: NettingResult;
  debtorProofs: Map<string, MerkleLeafProof>;
  creditorProofs: Map<string, MerkleLeafProof>;
} {
  const epochTickets = tickets.filter((t) => t.epochId === epochId);
  // Only unique tickets in a terminal state can be netted: a PENDING ticket is not yet payable.
  const seen = new Set<string>();
  for (const t of epochTickets) {
    if (seen.has(t.id)) throw new Error(`Duplicate ticket id ${t.id} in epoch #${epochId}`);
    seen.add(t.id);
    if (t.status !== "FINALIZED" && t.status !== "DISPUTED") {
      throw new Error(`Ticket ${t.id} is ${t.status}; only FINALIZED or DISPUTED tickets can be netted`);
    }
  }

  const valid = epochTickets
    .filter((t) => t.status !== "DISPUTED")
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const disputed = epochTickets
    .filter((t) => t.status === "DISPUTED")
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  let validGrossRaw = 0n;
  let disputedGrossRaw = 0n;
  const balances = new Map<string, { canonicalAddr: HexAddress; delta: bigint }>();

  const touch = (addr: HexAddress) => {
    const key = addr.toLowerCase();
    let entry = balances.get(key);
    if (!entry) {
      entry = { canonicalAddr: addr, delta: 0n };
      balances.set(key, entry);
    }
    return entry;
  };

  for (const t of valid) {
    validGrossRaw += t.amountRaw;
    touch(t.payer).delta -= t.amountRaw;
    touch(t.payee).delta += t.amountRaw;
  }

  for (const t of disputed) {
    disputedGrossRaw += t.amountRaw;
  }

  const debtors: NetLeg[] = [];
  const creditors: NetLeg[] = [];

  for (const { canonicalAddr, delta } of balances.values()) {
    if (delta < 0n) {
      debtors.push({ account: canonicalAddr, amountRaw: -delta });
    } else if (delta > 0n) {
      creditors.push({ account: canonicalAddr, amountRaw: delta });
    }
  }

  debtors.sort((a, b) => compareAddresses(a.account, b.account));
  creditors.sort((a, b) => compareAddresses(a.account, b.account));

  const totalDebits = debtors.reduce((acc, l) => acc + l.amountRaw, 0n);
  const totalCredits = creditors.reduce((acc, l) => acc + l.amountRaw, 0n);
  if (totalDebits !== totalCredits) {
    throw new Error(`Conservation violated: debits=${totalDebits} != credits=${totalCredits}`);
  }

  // Canonical Merkle tree over sorted debtor legs, creditor legs, and valid tickets
  const netLeaves: HexHash[] = [
    ...debtors.map((d) => hashNetLegLeaf(epochId, "DEBTOR", d)),
    ...creditors.map((c) => hashNetLegLeaf(epochId, "CREDITOR", c)),
    ...valid.map((t) => hashTicketLeaf(t)),
  ];
  const { root: epochRoot } = buildMerkleTree(netLeaves);
  const { root: excludedRoot } = buildMerkleTree(disputed.map((t) => hashTicketLeaf(t)));

  const debtorProofs = new Map<string, MerkleLeafProof>();
  debtors.forEach((d, idx) => {
    debtorProofs.set(d.account.toLowerCase(), getMerkleProof(netLeaves, idx));
  });

  const creditorProofs = new Map<string, MerkleLeafProof>();
  creditors.forEach((c, idx) => {
    creditorProofs.set(c.account.toLowerCase(), getMerkleProof(netLeaves, debtors.length + idx));
  });

  const attemptedGrossRaw = validGrossRaw + disputedGrossRaw;
  const netToValidGrossPct =
    validGrossRaw > 0n ? Number((totalDebits * 10_000n + validGrossRaw / 2n) / validGrossRaw) / 100 : 0;
  const settlementVolumeReductionPct =
    validGrossRaw > 0n
      ? Number(((validGrossRaw - totalDebits) * 10_000n + validGrossRaw / 2n) / validGrossRaw) / 100
      : 0;
  const disputedSpendPct =
    attemptedGrossRaw > 0n ? Number((disputedGrossRaw * 10_000n + attemptedGrossRaw / 2n) / attemptedGrossRaw) / 100 : 0;

  return {
    result: {
      epochId,
      attemptedCount: epochTickets.length,
      attemptedGrossRaw,
      validCount: valid.length,
      validGrossRaw,
      disputedCount: disputed.length,
      disputedGrossRaw,
      netVolumeRaw: totalDebits,
      debtors,
      creditors,
      validTicketIds: valid.map((t) => t.id),
      disputedTicketIds: disputed.map((t) => t.id),
      epochRoot,
      excludedRoot,
      netToValidGrossPct,
      settlementVolumeReductionPct,
      disputedSpendPct,
      verifiedGrossConfirmationClicks: valid.length * 2,
      grossConfirmationClicks: epochTickets.length * 2,
      clearlineConfirmationClicks: debtors.length * 2,
    },
    debtorProofs,
    creditorProofs,
  };
}
