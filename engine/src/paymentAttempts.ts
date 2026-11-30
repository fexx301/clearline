import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HspPaymentTracking } from "./hspPolling.ts";
import type { HexAddress, HexHash, HspPreparePaymentReply } from "./types.ts";

/**
 * One HSP payment attempt per debtor leg, written to disk BEFORE each step that can move money,
 * so a crash, timeout or re-run resumes the same order instead of authorizing a second payment.
 *
 * Stages, in order:
 *   ordering     → about to call create_order (no signature exists yet)
 *   authorizing  → about to send the signature to HSP (finalize_payment); outcome unknown until recorded
 *   authorized   → finalize_payment returned; HSP holds a usable authorization
 *   submitting   → about to call submit_payment
 *   paid         → query_payment reported payment-finalized
 */
export type AttemptStage = "ordering" | "authorizing" | "authorized" | "submitting" | "paid";

export interface PaymentAttempt {
  key: string;
  stage: AttemptStage;
  orderId: string;
  updatedAtIso: string;
  prepared?: HspPreparePaymentReply;
  finalized?: Record<string, unknown>;
  tracking?: HspPaymentTracking;
  authorizationCancellationTxHash?: HexHash;
}

export function attemptKey(chainId: number, clearinghouse: HexAddress, epochId: number, debtor: HexAddress): string {
  return `chain${chainId}-${clearinghouse.toLowerCase()}-epoch${epochId}-${debtor.toLowerCase()}`;
}

/** When the signed authorization stops being executable on-chain (EIP-3009 `validBefore`, Permit2 `deadline`). */
export function authorizationExpiryUnix(prepared: HspPreparePaymentReply | undefined): number | undefined {
  const msg = prepared?.eip712.message;
  const raw = msg?.validBefore ?? msg?.deadline;
  return raw === undefined ? undefined : Number(String(raw));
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
    const tmp = `${p}.${randomUUID()}.tmp`;
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, JSON.stringify(full, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(tmp, p);
    return full;
  }

  /**
   * Only one run may work on a debtor leg at a time. Refuses while another live process holds the lock;
   * a lock left by a process that no longer exists is taken over. Returns the release function.
   */
  acquireLock(key: string, pid: number = process.pid): () => void {
    const lockPath = join(this.dir, `${key}.lock`);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (let tries = 0; tries < 2; tries++) {
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        writeFileSync(fd, String(pid));
        closeSync(fd);
        return () => {
          if (existsSync(lockPath) && readFileSync(lockPath, "utf8") === String(pid)) unlinkSync(lockPath);
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        const holder = Number(readFileSync(lockPath, "utf8"));
        if (isAlive(holder)) throw new Error(`Another run (pid ${holder}) is already working on ${key}`);
        unlinkSync(lockPath); // stale lock from a crashed run
      }
    }
    throw new Error(`Could not lock ${key}`);
  }
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export type PaymentPlan =
  /** Leg already settled (paid or liquidated) on-chain: only settle/claim remain. */
  | "already-settled"
  /** The receiver already holds the full amount: sweep, never pay again. */
  | "sweep-only"
  /** submit_payment may have reached HSP: poll the recorded order, never create another. */
  | "resume-poll"
  /** HSP holds a signed authorization that has not been submitted: Gate #2, then submit the recorded order. */
  | "resume-submit"
  /** A signature may have reached HSP but its outcome was never recorded: wait until it expires on-chain. */
  | "await-authorization-expiry"
  /** No usable authorization exists (none was sent, or the previous one expired unused): a new order is safe. */
  | "pay";

/**
 * After a submit may have reached HSP, keep polling that order even after the authorization expires.
 * An authorization that was never submitted can be replaced after its on-chain expiry.
 */
export function planPayment(args: {
  attempt: PaymentAttempt | undefined;
  legSettled: boolean;
  receiverBalanceRaw: bigint;
  legAmountRaw: bigint;
  chainNowUnix: number;
  authorizationCanceled?: boolean;
}): PaymentPlan {
  if (args.legSettled) return "already-settled";
  if (args.receiverBalanceRaw >= args.legAmountRaw) return "sweep-only";
  const a = args.attempt;
  if (!a || a.stage === "ordering") return "pay";

  if (a.stage === "paid") {
    throw new Error(`HSP reported order ${a.orderId} finalized, but the receiver is not funded; investigate before paying again`);
  }
  if (a.stage === "submitting") return "resume-poll";

  if (args.authorizationCanceled) {
    if (args.receiverBalanceRaw > 0n) throw new Error(`Receiver for canceled order ${a.orderId} is partially funded; reconcile before paying again`);
    return "pay";
  }

  const expiry = authorizationExpiryUnix(a.prepared);
  if (expiry !== undefined && args.chainNowUnix > expiry) return "pay";
  if (a.stage === "authorized") return a.finalized ? "resume-submit" : "await-authorization-expiry";
  return "await-authorization-expiry"; // authorizing: outcome unknown
}
