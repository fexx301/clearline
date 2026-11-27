import crypto from "node:crypto";
import type { HexHash, MerkleLeafProof } from "./types.ts";

/**
 * Deterministic canonical JSON matching HSP's Appendix specification:
 * - Object keys sorted lexicographically
 * - Arrays preserve order
 * - Compact output (zero decorative whitespace)
 * - BigInt values serialized as base-10 strings so integer precision is never lost
 */
export function canonicalJSON(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJSON(item)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJSON(obj[k])).join(",") + "}";
}

export function sha256Hex(input: string | Uint8Array): HexHash {
  const hash = crypto.createHash("sha256").update(input).digest("hex");
  return `0x${hash}`;
}

export function hashCanonical(value: unknown): HexHash {
  return sha256Hex(canonicalJSON(value));
}

function hashPair(a: HexHash, b: HexHash): HexHash {
  // Ordered binary Merkle node hash (preserves index positions cleanly)
  const buf = Buffer.concat([Buffer.from(a.slice(2), "hex"), Buffer.from(b.slice(2), "hex")]);
  return sha256Hex(buf);
}

/**
 * Builds a deterministic binary Merkle tree from pre-hashed leaf digests.
 * Empty list maps deterministically to 0x00..00.
 */
export function buildMerkleTree(leaves: HexHash[]): {
  root: HexHash;
  layers: HexHash[][];
} {
  if (leaves.length === 0) {
    return {
      root: ("0x" + "00".repeat(32)) as HexHash,
      layers: [[]],
    };
  }
  const layers: HexHash[][] = [leaves.slice()];
  let current = leaves.slice();
  while (current.length > 1) {
    const next: HexHash[] = [];
    for (let i = 0; i < current.length; i += 2) {
      const left = current[i];
      const right = i + 1 < current.length ? current[i + 1] : left;
      next.push(hashPair(left, right));
    }
    layers.push(next);
    current = next;
  }
  return { root: current[0], layers };
}

export function getMerkleProof(leaves: HexHash[], index: number): MerkleLeafProof {
  if (index < 0 || index >= leaves.length) {
    throw new RangeError(`Leaf index ${index} out of bounds (${leaves.length})`);
  }
  const { root, layers } = buildMerkleTree(leaves);
  const siblings: HexHash[] = [];
  let idx = index;
  for (let level = 0; level < layers.length - 1; level++) {
    const layer = layers[level];
    const siblingIdx = idx % 2 === 0 ? idx + 1 : idx - 1;
    siblings.push(siblingIdx < layer.length ? layer[siblingIdx] : layer[idx]);
    idx = Math.floor(idx / 2);
  }
  return { leafHash: leaves[index], index, siblings, root };
}

export function verifyMerkleProof(proof: MerkleLeafProof): boolean {
  let computed = proof.leafHash;
  let idx = proof.index;
  for (const sibling of proof.siblings) {
    computed = idx % 2 === 0 ? hashPair(computed, sibling) : hashPair(sibling, computed);
    idx = Math.floor(idx / 2);
  }
  return computed.toLowerCase() === proof.root.toLowerCase();
}
