import type { HexAddress, HspPreparePaymentReply } from "./types.ts";

export const HSP_QA_MCP_URL = "https://mcp-qa.hashkeymerchant.com/";
export const HSP_TEAM_NAME = "Clearline";

export const REQUIRED_HSP_MCP_TOOLS = [
  "get_chain_config",
  "create_order",
  "get_order",
  "prepare_payment",
  "finalize_payment",
  "estimate_fee",
  "submit_payment",
  "query_payment",
] as const;

export type HspToolName = (typeof REQUIRED_HSP_MCP_TOOLS)[number];

export interface HspQaReport {
  paymentStatus: string;
  hackathonTeam: string;
  teamAttributionVerified: boolean;
  network: string;
  rawAuthorizationAmount: string;
  recipientAddress: string;
  payerAddress: string;
  transactionHash: string;
  statusNote: string;
}

/**
 * Formats the exact official QA Result report required by the HSP Agentic Payment Guide §8.
 * Strictly distinguishes `payment-safe` (half confirmations) from `payment-finalized` (irreversible).
 */
export function formatHspQaReport(params: {
  status: string;
  merchantName: string;
  attributionVerified: boolean;
  network?: string;
  tokenTotalRaw?: string;
  toPayAddress?: string;
  payerAddress?: string;
  txSignature?: string;
  statusNote?: string;
}): HspQaReport {
  let statusNote = params.statusNote ?? "Continue polling every 15s.";
  if (!params.statusNote) {
    if (params.status === "payment-safe") {
      statusNote =
        "The transaction is on-chain and has received half of the required block confirmations. It is not yet finalized.";
    } else if (params.status === "payment-finalized") {
      statusNote = "The payment has reached final confirmation.";
    } else if (params.status === "payment-failed") {
      statusNote = "Payment failed; inspect payment.status_reason.";
    }
  }

  return {
    paymentStatus: params.status || "unavailable",
    hackathonTeam: params.merchantName,
    teamAttributionVerified: Boolean(params.attributionVerified),
    network: params.network || "unavailable",
    rawAuthorizationAmount: params.tokenTotalRaw || "unavailable",
    recipientAddress: params.toPayAddress || "unavailable",
    payerAddress: params.payerAddress || "unavailable",
    transactionHash: params.txSignature || "unavailable",
    statusNote,
  };
}

/**
 * Streamable-HTTP MCP client for HashKey's official HSP Agentic Payment server
 * (`https://mcp-qa.hashkeymerchant.com/`).
 * Follows the official rev 2026-10-30 guide verbatim:
 * - Verifies all 8 required tools exist (including `finalize_payment`)
 * - Never constructs JWTs or manually injects signatures
 * - Never rounds `token_total_raw`
 */
export class HspMcpClient {
  private readonly baseUrl: string;
  private sessionId: string | null = null;
  private rpcId = 1;

  constructor(baseUrl: string = HSP_QA_MCP_URL) {
    this.baseUrl = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  }

  async checkHealth(): Promise<{ ok: boolean; status: number; body: string }> {
    const res = await fetch(`${this.baseUrl}health`, {
      method: "GET",
      signal: AbortSignal.timeout(10_000),
    });
    const body = await res.text();
    return { ok: res.ok && body.includes("ok"), status: res.status, body };
  }

  private async rpcCall<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }

    const res = await fetch(this.baseUrl, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.rpcId++,
        method,
        params: params ?? {},
      }),
    });

    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HSP MCP HTTP ${res.status}: ${text.slice(0, 300)}`);
    }

    // Streamable HTTP may return either application/json or text/event-stream (`data: {...}`)
    let payload: { result?: T; error?: { code: number; message: string } };
    const ct = res.headers.get("content-type") ?? "";
    if (ct.includes("text/event-stream")) {
      const dataLines = text
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .filter(Boolean);
      const last = dataLines[dataLines.length - 1];
      if (!last) throw new Error(`Empty SSE response from HSP MCP`);
      payload = JSON.parse(last);
    } else {
      payload = JSON.parse(text);
    }

    if (payload.error) {
      throw new Error(`HSP MCP error ${payload.error.code}: ${payload.error.message}`);
    }
    return payload.result as T;
  }

  async initialize(): Promise<void> {
    await this.rpcCall("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "clearline-payment-agent", version: "0.1.0" },
    });
    // Send MCP Streamable HTTP `notifications/initialized` handshake (202 Accepted / empty body expected)
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }
    await fetch(this.baseUrl, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    }).catch(() => undefined);
  }

  async listTools(): Promise<{ names: string[]; missing: string[]; schemas: Record<string, unknown> }> {
    const res = await this.rpcCall<{ tools: Array<{ name: string; inputSchema?: unknown }> }>("tools/list");
    const names = (res.tools ?? []).map((t) => t.name);
    const missing = REQUIRED_HSP_MCP_TOOLS.filter((req) => !names.includes(req));
    const schemas: Record<string, unknown> = {};
    for (const t of res.tools ?? []) {
      schemas[t.name] = t.inputSchema ?? {};
    }
    return { names, missing, schemas };
  }

  async callTool<T = unknown>(name: HspToolName, args: Record<string, unknown> = {}): Promise<T> {
    const res = await this.rpcCall<{
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: T;
      isError?: boolean;
    }>("tools/call", { name, arguments: args });

    if (res.isError) {
      const errText = res.content?.map((c) => c.text).join(" ") ?? "Unknown HSP tool error";
      throw new Error(`HSP tool ${name} failed: ${errText}`);
    }
    if (res.structuredContent !== undefined) return res.structuredContent;
    const rawText = res.content?.find((c) => c.type === "text")?.text ?? "{}";
    try {
      return JSON.parse(rawText) as T;
    } catch {
      return rawText as unknown as T;
    }
  }

  /** Builds a standards-compliant AP2 CartMandate for `create_order` (no `merchant_authorization`). */
  static buildCartMandate(params: {
    orderId: string;
    paymentRequestId: string;
    merchantName: string;
    payTo: HexAddress;
    network: string;
    chainId: number;
    tokenAddress: HexAddress;
    coin: string;
    usdValue: string;
    lineItemLabel: string;
    expiryMinutes?: number;
  }) {
    const expiry = new Date(Date.now() + (params.expiryMinutes ?? 30) * 60_000).toISOString();
    return {
      contents: {
        id: params.orderId,
        user_cart_confirmation_required: true,
        cart_expiry: expiry,
        merchant_name: params.merchantName,
        payment_request: {
          method_data: [
            {
              supported_methods: "https://www.x402.org/",
              data: {
                x402Version: 2,
                network: params.network,
                chain_id: params.chainId,
                contract_address: params.tokenAddress,
                pay_to: params.payTo,
                coin: params.coin,
              },
            },
          ],
          details: {
            id: params.paymentRequestId,
            display_items: [
              {
                label: params.lineItemLabel,
                amount: { currency: "USD", value: params.usdValue },
              },
            ],
            total: {
              label: "Clearline Net Epoch Settlement",
              amount: { currency: "USD", value: params.usdValue },
            },
          },
        },
      },
    };
  }
}

/**
 * Local test stand-in producing exact HSP `prepare_payment` shapes for offline CI / firewall refusal tests.
 * Explicitly labeled MOCK — never presented as a live HSP QA transaction.
 */
export function buildMockPreparePaymentReply(params: {
  paymentRequestId: string;
  payTo: HexAddress;
  payer: HexAddress;
  chainId: number;
  tokenAddress: HexAddress;
  tokenTotalRaw: bigint;
  protocol?: "eip3009" | "permit2";
  expiresInSec?: number;
}): HspPreparePaymentReply {
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + (params.expiresInSec ?? 300);
  const protocol = params.protocol ?? "eip3009";
  const isPermit2 = protocol === "permit2";
  const verifyingContract = isPermit2
    ? ("0x000000000022D473030F116dDEE9F6B43aC78BA3" as HexAddress)
    : params.tokenAddress;

  return {
    flow_id: `mock-flow-${params.paymentRequestId}`,
    payment_request_id: params.paymentRequestId,
    pay_to: params.payTo,
    payer: params.payer,
    token_total_raw: params.tokenTotalRaw.toString(),
    cart_hash: "a".repeat(64),
    quote_expires_at: new Date(expSec * 1000).toISOString(),
    eip712: {
      domain: isPermit2
        ? {
            name: "Permit2",
            chainId: `0x${params.chainId.toString(16)}`,
            verifyingContract,
          }
        : {
            name: "USDC",
            version: "2",
            chainId: `0x${params.chainId.toString(16)}`,
            verifyingContract,
          },
      primaryType: isPermit2 ? "PermitTransferFrom" : "TransferWithAuthorization",
      types: isPermit2
        ? {
            EIP712Domain: [
              { name: "name", type: "string" },
              { name: "chainId", type: "uint256" },
              { name: "verifyingContract", type: "address" },
            ],
            TokenPermissions: [
              { name: "token", type: "address" },
              { name: "amount", type: "uint256" },
            ],
            PermitTransferFrom: [
              { name: "permitted", type: "TokenPermissions" },
              { name: "spender", type: "address" },
              { name: "nonce", type: "uint256" },
              { name: "deadline", type: "uint256" },
            ],
          }
        : {
            EIP712Domain: [
              { name: "name", type: "string" },
              { name: "version", type: "string" },
              { name: "chainId", type: "uint256" },
              { name: "verifyingContract", type: "address" },
            ],
            TransferWithAuthorization: [
              { name: "from", type: "address" },
              { name: "to", type: "address" },
              { name: "value", type: "uint256" },
              { name: "validAfter", type: "uint256" },
              { name: "validBefore", type: "uint256" },
              { name: "nonce", type: "bytes32" },
            ],
          },
      message: isPermit2
        ? {
            permitted: { token: params.tokenAddress, amount: params.tokenTotalRaw.toString() },
            spender: "0x1aaA5E4371aAdf96bEfb5bd2Af4d896FD16915Ea",
            nonce: "1",
            deadline: String(nowSec + 3600),
          }
        : {
            from: params.payer,
            to: params.payTo,
            value: params.tokenTotalRaw.toString(),
            validAfter: String(nowSec - 10),
            validBefore: String(nowSec + 3600),
            nonce: "0x" + "11".repeat(32),
          },
    },
    payment_payload: { x402Version: 2, payload: { signature: "" } },
    payment_mandate_contents: { payment_mandate_id: params.paymentRequestId },
  };
}
