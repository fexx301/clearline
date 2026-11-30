import { setTimeout as delay } from "node:timers/promises";

const POLL_INTERVAL_MS = 15_000;
const CHECKPOINT_MS = 10 * 60_000;
export const DEFAULT_HSP_POLL_SECONDS = 30 * 60;

interface HspStatusObservation {
  observedAtIso: string;
  status: string;
  attributionVerified?: boolean;
  transactionHash?: `0x${string}`;
}

export interface HspPaymentTracking {
  startedAtIso: string;
  observations: HspStatusObservation[];
  lastLookupError?: { observedAtIso: string; code: "30001" | "10003" };
}

export function recordedHspFinality(tracking?: HspPaymentTracking): HspStatusObservation | undefined {
  return tracking?.observations.find((row) => row.status === "payment-finalized" && row.transactionHash !== undefined);
}

interface HspPollOptions {
  paymentRequestId: string;
  flowId?: string;
  merchantName: string;
  tracking?: HspPaymentTracking;
  timeoutSeconds: number;
  query: (args: Record<string, string>) => Promise<Record<string, unknown>>;
  save: (tracking: HspPaymentTracking) => void;
  log?: (message: string) => void;
  now?: () => number;
  wait?: (ms: number) => Promise<unknown>;
}

/** Poll one recorded payment and persist status transitions before any follow-up transaction. */
export async function pollHspPayment({
  paymentRequestId, flowId, merchantName, tracking, timeoutSeconds, query, save,
  log = console.log, now = Date.now, wait = delay,
}: HspPollOptions): Promise<HspPaymentTracking> {
  const startedAt = now();
  const deadline = startedAt + timeoutSeconds * 1000;
  let state = tracking ?? { startedAtIso: new Date(startedAt).toISOString(), observations: [] };
  let checkpointReported = false;
  let useFlow = false;

  async function lookup(byFlow: boolean): Promise<Record<string, unknown> | undefined> {
    const lookupId: Record<string, string> = byFlow && flowId ? { flow_id: flowId } : { payment_request_id: paymentRequestId };
    try {
      return await query({ ...lookupId, expected_merchant_name: merchantName });
    } catch (error) {
      const match = /\bgateway code (30001|10003)\b/i.exec((error as Error).message);
      if (!match) throw error;
      const code = match[1] as "30001" | "10003";
      state = { ...state, lastLookupError: { observedAtIso: new Date(now()).toISOString(), code } };
      save(state);
      log(`[7/8] HSP lookup returned ${code} for the recorded ${byFlow ? "flow" : "payment request"}`);
      return undefined;
    }
  }

  while (true) {
    const reply = await lookup(useFlow);
    if (!reply && flowId) useFlow = !useFlow;

    if (reply) {
      if (reply.payment_request_id !== paymentRequestId || (flowId && reply.flow_id !== flowId)) {
        throw new Error("HSP returned a status for a different payment request or flow");
      }
      const status = reply.status;
      if (typeof status !== "string" || !status) throw new Error("HSP returned no payment status");
      const payment = (reply.payment ?? {}) as Record<string, unknown>;
      const hash = payment.tx_signature ?? payment.tx_hash;
      const observation: HspStatusObservation = {
        observedAtIso: new Date(now()).toISOString(),
        status,
        attributionVerified: typeof reply.attribution_verified === "boolean" ? reply.attribution_verified : undefined,
        transactionHash: typeof hash === "string" && /^0x[0-9a-f]{64}$/i.test(hash) ? hash as `0x${string}` : undefined,
      };
      const previous = state.observations.at(-1);
      if (previous?.status !== observation.status || previous?.transactionHash !== observation.transactionHash ||
          previous?.attributionVerified !== observation.attributionVerified) {
        state = { ...state, observations: [...state.observations, observation] };
        save(state);
        log(`[7/8] HSP status=${status}`);
      }
      if (status === "payment-failed") {
        const reason = typeof payment.status_reason === "string" ? payment.status_reason : "reason unavailable";
        throw new Error(`HSP payment failed: ${reason}`);
      }
      if (status === "payment-finalized" && observation.transactionHash) return state;
    }

    const checkedAt = now();
    if (!checkpointReported && checkedAt - Date.parse(state.startedAtIso) >= CHECKPOINT_MS) {
      log(`[7/8] Ten-minute checkpoint: HSP finality is pending for payment request ${paymentRequestId}; continuing the same order`);
      checkpointReported = true;
    }
    const remaining = deadline - checkedAt;
    if (remaining <= 0) {
      const status = state.observations.at(-1)?.status ?? "unavailable";
      const error = state.lastLookupError ? `, last lookup code=${state.lastLookupError.code}` : "";
      throw new Error(`HSP finality is pending for payment request ${paymentRequestId} (last status=${status}${error}); re-run to resume the same order`);
    }
    await wait(Math.min(POLL_INTERVAL_MS, remaining));
  }
}
