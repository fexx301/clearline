export type HexAddress = `0x${string}`;
export type HexHash = `0x${string}`;

export type TicketStatus = "PENDING" | "FINALIZED" | "DISPUTED";

export interface OperatorProfile {
  id: string;
  label: string;
  role: string;
  address: HexAddress;
  /** 6-decimal raw units (e.g. 50_000n = $0.0500) */
  initialMarginRaw: bigint;
  /** 6-decimal raw units contributed to Cover-1 Default Fund (e.g. 30_000n = $0.0300) */
  defaultFundShareRaw: bigint;
  /** Human Decision #2 ("With whom"): allowlisted counterparty addresses */
  allowedCounterparties: HexAddress[];
  frozen?: boolean;
}

export interface ObligationTicket {
  id: string;
  epochId: number;
  payer: HexAddress;
  payee: HexAddress;
  /** 6-decimal raw token units (e.g. 182_000n = $0.1820) */
  amountRaw: bigint;
  nonce: number;
  /** Deterministic hash of the requested deliverable / SLA spec */
  slaHash: HexHash;
  /** Short human-readable summary of the A2A call (e.g. "Blockscout ABI fetch for USDT") */
  taskSummary: string;
  expiryUnix: number;
  status: TicketStatus;
  disputeReason?: string;
}

export interface NetLeg {
  account: HexAddress;
  /** Positive magnitude in 6-decimal raw token units */
  amountRaw: bigint;
}

export interface MerkleLeafProof {
  leafHash: HexHash;
  index: number;
  siblings: HexHash[];
  root: HexHash;
}

export interface NettingResult {
  epochId: number;
  attemptedCount: number;
  attemptedGrossRaw: bigint;
  validCount: number;
  validGrossRaw: bigint;
  disputedCount: number;
  disputedGrossRaw: bigint;
  netVolumeRaw: bigint;
  debtors: NetLeg[];
  creditors: NetLeg[];
  validTicketIds: string[];
  disputedTicketIds: string[];
  epochRoot: HexHash;
  excludedRoot: HexHash;
  /** Percentage of valid gross settled net (e.g. 29.26) */
  netToValidGrossPct: number;
  /** Settlement volume reduction from valid gross to net (e.g. 70.74 for $0.622 -> $0.182) */
  settlementVolumeReductionPct: number;
  /** Percentage of attempted spend struck before settlement (e.g. 4.89) */
  disputedSpendPct: number;
  /** Apple-to-apple approval clicks for the verified valid jobs (22 valid * 2 = 44) */
  verifiedGrossConfirmationClicks: number;
  /** Raw approval clicks if all attempted jobs were paid unverified (24 * 2 = 48) */
  grossConfirmationClicks: number;
  clearlineConfirmationClicks: number;
}

/** Coordinator-issued sequential admission receipt held by both payer and payee for anti-omission verification. */
export interface AdmissionReceipt {
  receiptSeq: number;
  debtorSeq: number;
  epochId: number;
  ticketId: string;
  payer: HexAddress;
  payee: HexAddress;
  amountRaw: bigint;
  ticketHash: HexHash;
  /** Hash chain committing order of all accepted tickets: sha256(prev || ticketHash) */
  chainedReceiptHash: HexHash;
  issuedAtUnix: number;
}

export type RefusalCode =
  | "INVALID_TICKET"
  | "FORGED_TICKET_SIGNATURE"
  | "MARGIN_CAP_EXCEEDED"
  | "COVER1_POOL_UNDERFUNDED"
  | "CONCURRENT_CAPACITY_CONFLICT"
  | "COUNTERPARTY_NOT_ALLOWED"
  | "OPERATOR_FROZEN"
  | "DISPUTED_TICKET_EXCLUDED"
  | "TICKET_OMITTED_FROM_EPOCH"
  | "MERKLE_PROOF_MISMATCH"
  | "CART_MANDATE_TAMPERED"
  | "QUOTE_EXPIRED_30043"
  | "INSUFFICIENT_BALANCE"
  | "DEBTOR_DEFAULT_LIQUIDATED";

export interface RefusalVerdict {
  ok: false;
  code: RefusalCode;
  reason: string;
  details?: Record<string, unknown>;
}

export interface AcceptVerdict<T = unknown> {
  ok: true;
  data: T;
}

export type Verdict<T = unknown> = AcceptVerdict<T> | RefusalVerdict;

/** Subset of HSP prepare_payment output checked by the Clearline debtor signing firewall */
export interface HspPreparePaymentReply {
  flow_id?: string;
  payment_request_id: string;
  payment_details_id?: string;
  payment_details_total?: string;
  pay_to: HexAddress;
  payer: HexAddress;
  token_total_raw: string;
  cart_hash: string;
  quote_expires_at: string;
  eip712: {
    domain: {
      name?: string;
      version?: string;
      chainId: number | string;
      verifyingContract: HexAddress;
    };
    primaryType: "TransferWithAuthorization" | "PermitTransferFrom";
    types?: Record<string, Array<{ name: string; type: string }>>;
    message: Record<string, unknown>;
  };
  payment_payload: Record<string, unknown>;
  payment_mandate_contents: Record<string, unknown>;
}
