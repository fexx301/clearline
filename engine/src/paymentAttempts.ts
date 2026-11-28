import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HexAddress, HspPreparePaymentReply } from "./types.ts";

/**
 * One HSP payment attempt per debtor leg, written to disk BEFORE each step that can move money,
 * so a crash, timeout or re-run resumes the same order instead of paying the receiver twice.
 *
 * Stages, in order:
 *   ordering    → about to call create_order (no authorization exists yet)
 *   authorized  → finalize_payment sent the signature to HSP (a usable authorization exists)
 *   submitting  → about to call submit_payment
 *   paid        → query_payment reported payment-finalized
 */
export type AttemptStage = "ordering" | "authorized" | "submitting" | "paid";

export interface PaymentAttempt {
  key: string;
  stage: AttemptStage;
  orderId: string;
  updatedAtIso: string;
  prepared?: HspPreparePaymentReply;
  finalized?: Record<string, unknown>;
}

export function attemptKey(chainId: number, clearinghouse: HexAddress, epochId: number, debtor: HexAddress): string {
  return `chain${chainId}-${clearinghouse.toLowerCase()}-epoch${epochId}-${debtor.toLowerCase()}`;
}

export class PaymentAttemptStore {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private path(key: string): string {
    return join(this.dir, `${key}.json`);
  }

  load(key: string): PaymentAttempt | undefined {
    const p = this.path(key);
    return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as PaymentAttempt) : undefined;
  }

  /** Atomic write (temp file + rename), so a crash never leaves a half-written record. */
  save(attempt: Omit<PaymentAttempt, "updatedAtIso">): PaymentAttempt {
    const full: PaymentAttempt = { ...attempt, updatedAtIso: new Date().toISOString() };
    const p = this.path(attempt.key);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(`${p}.tmp`, JSON.stringify(full, null, 2) + "\n");
    renameSync(`${p}.tmp`, p);
    return full;
  }
}

export type PaymentPlan =
  /** Leg already settled on-chain: only settle/claim remain. */
  | "already-settled"
  /** The receiver already holds the full amount: sweep, never pay again. */
  | "sweep-only"
  /** submit_payment may have reached HSP: poll the recorded order, never create another. */
  | "resume-poll"
  /** HSP holds a signed authorization: ask Gate #2 again and submit the recorded order. */
  | "resume-submit"
  /** No authorization was ever sent: safe to create a new order. */
  | "pay";

export function planPayment(args: {
  attempt: PaymentAttempt | undefined;
  legSettled: boolean;
  receiverBalanceRaw: bigint;
  legAmountRaw: bigint;
}): PaymentPlan {
  if (args.legSettled) return "already-settled";
  if (args.receiverBalanceRaw >= args.legAmountRaw) return "sweep-only";
  switch (args.attempt?.stage) {
    case "submitting":
    case "paid":
      return "resume-poll";
    case "authorized":
      return "resume-submit";
    default:
      return "pay";
  }
}
