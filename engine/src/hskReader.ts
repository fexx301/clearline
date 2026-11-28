/**
 * Live read-only client for HashKey Chain Mainnet (Chain ID 177):
 * - JSON-RPC (`https://mainnet.hsk.xyz`): live block header & timestamp, HSKSwap WHSK/USDT slot0, liquidity, reserves,
 *   USDT & USDC.e supply, live HSP production relayer nonce
 * - Blockscout (`https://hashkey.blockscout.com/api/v2`): verified contract metadata & ABI methods
 */

export const HSK_MAINNET_RPC = "https://mainnet.hsk.xyz";
export const HSK_BLOCKSCOUT_API = "https://hashkey.blockscout.com/api/v2";

export const HSK_MAINNET_ADDRESSES = {
  WHSK: "0xB210D2120d57b758EE163cFfb43e73728c471Cf1",
  USDT: "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029",
  USDC_E: "0x054ed45810DbBAb8B27668922D110669c9D88D0a",
  HSKSWAP_WHSK_USDT_POOL: "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC",
  PERMIT2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
  HSP_PROD_RELAYER: "0x1aaA5E4371aAdf96bEfb5bd2Af4d896FD16915Ea",
  CCIP_ROUTER_177: "0xf2Fd62c083F3BF324e99ce157D1a42d7EbA77f1d",
} as const;

export interface LiveHskSnapshot {
  fetchedAtIso: string;
  chainId: 177;
  blockNumber: number;
  blockTimestampUnix: number;
  gasPriceGwei: number;
  whskSpotPriceUsdt: number;
  poolTick: number;
  poolLiquidityRaw: string;
  poolUsdtReserveFormatted: number;
  poolWhskReserveFormatted: number;
  usdtTotalSupplyFormatted: number;
  usdcTotalSupplyFormatted: number;
  hspProdRelayerNonce: number;
  targetContractVerified: boolean;
  targetContractName: string;
  targetContractCompiler: string;
  targetContractAddress: string;
  targetAbiFunctionNames: string[];
}

async function rpcCall<T = string>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch(HSK_MAINNET_RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(8_000),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`HSK RPC HTTP ${res.status}`);
  const data = (await res.json()) as { result?: T; error?: { message: string } };
  if (data.error) throw new Error(`HSK RPC error: ${data.error.message}`);
  return data.result as T;
}

function encodeBalanceOf(addr: string): string {
  return "0x70a08231" + addr.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}

function decodeSignedInt24(hexWord64: string): number {
  const val = BigInt("0x" + hexWord64);
  const maxSigned = 1n << 255n;
  return Number(val >= maxSigned ? val - (1n << 256n) : val);
}

/** Reads real live HashKey Chain Mainnet (177) market, token & verified contract state for the 5-wallet desk. */
export async function fetchLiveHashKeySnapshot(
  targetAddress: string = HSK_MAINNET_ADDRESSES.USDT,
): Promise<LiveHskSnapshot> {
  const [
    latestBlock,
    gasPriceHex,
    slot0Hex,
    liqHex,
    usdtSupplyHex,
    usdcSupplyHex,
    poolUsdtHex,
    poolWhskHex,
    relayerNonceHex,
    contractRes,
  ] = await Promise.all([
    rpcCall<{ number: string; timestamp: string }>("eth_getBlockByNumber", ["latest", false]),
    rpcCall<string>("eth_gasPrice", []),
    rpcCall<string>("eth_call", [{ to: HSK_MAINNET_ADDRESSES.HSKSWAP_WHSK_USDT_POOL, data: "0x3850c7bd" }, "latest"]),
    rpcCall<string>("eth_call", [{ to: HSK_MAINNET_ADDRESSES.HSKSWAP_WHSK_USDT_POOL, data: "0x1a686502" }, "latest"]),
    rpcCall<string>("eth_call", [{ to: HSK_MAINNET_ADDRESSES.USDT, data: "0x18160ddd" }, "latest"]),
    rpcCall<string>("eth_call", [{ to: HSK_MAINNET_ADDRESSES.USDC_E, data: "0x18160ddd" }, "latest"]),
    rpcCall<string>("eth_call", [
      { to: HSK_MAINNET_ADDRESSES.USDT, data: encodeBalanceOf(HSK_MAINNET_ADDRESSES.HSKSWAP_WHSK_USDT_POOL) },
      "latest",
    ]),
    rpcCall<string>("eth_call", [
      { to: HSK_MAINNET_ADDRESSES.WHSK, data: encodeBalanceOf(HSK_MAINNET_ADDRESSES.HSKSWAP_WHSK_USDT_POOL) },
      "latest",
    ]),
    rpcCall<string>("eth_getTransactionCount", [HSK_MAINNET_ADDRESSES.HSP_PROD_RELAYER, "latest"]),
    fetch(`${HSK_BLOCKSCOUT_API}/smart-contracts/${targetAddress}`, {
      signal: AbortSignal.timeout(8_000),
    })
      .then((r) => (r.ok ? r.json() : {}))
      .catch(() => ({})),
  ]);

  const cleanSlot0 = slot0Hex.replace(/^0x/, "");
  const sqrtPriceX96 = BigInt("0x" + cleanSlot0.slice(0, 64));
  const poolTick = decodeSignedInt24(cleanSlot0.slice(64, 128));
  const whskSpotPriceUsdt = Math.pow(Number(sqrtPriceX96) / Math.pow(2, 96), 2) * 1e12;
  const usdtTotalSupplyFormatted = Number(BigInt(usdtSupplyHex)) / 1e6;
  const usdcTotalSupplyFormatted = Number(BigInt(usdcSupplyHex)) / 1e6;
  const poolUsdtReserveFormatted = Number(BigInt(poolUsdtHex)) / 1e6;
  const poolWhskReserveFormatted = Number(BigInt(poolWhskHex)) / 1e18;
  const gasPriceGwei = Number(BigInt(gasPriceHex)) / 1e9;

  const contractInfo = contractRes as {
    is_verified?: boolean;
    name?: string;
    compiler_version?: string;
    abi?: Array<{ type?: string; name?: string }>;
  };
  const abiFns = (contractInfo.abi ?? [])
    .filter((entry) => entry.type === "function" && typeof entry.name === "string")
    .map((entry) => entry.name as string);

  return {
    fetchedAtIso: new Date().toISOString(),
    chainId: 177,
    blockNumber: Number.parseInt(latestBlock.number, 16),
    blockTimestampUnix: Number.parseInt(latestBlock.timestamp, 16),
    gasPriceGwei: Number(gasPriceGwei.toFixed(2)),
    whskSpotPriceUsdt: Number(whskSpotPriceUsdt.toFixed(6)),
    poolTick,
    poolLiquidityRaw: BigInt(liqHex).toString(),
    poolUsdtReserveFormatted: Number(poolUsdtReserveFormatted.toFixed(2)),
    poolWhskReserveFormatted: Number(poolWhskReserveFormatted.toFixed(2)),
    usdtTotalSupplyFormatted: Number(usdtTotalSupplyFormatted.toFixed(2)),
    usdcTotalSupplyFormatted: Number(usdcTotalSupplyFormatted.toFixed(2)),
    hspProdRelayerNonce: Number.parseInt(relayerNonceHex, 16),
    targetContractVerified: Boolean(contractInfo.is_verified),
    targetContractName: contractInfo.name ?? "OptimismMintableERC20",
    targetContractCompiler: contractInfo.compiler_version ?? "unavailable",
    targetContractAddress: targetAddress,
    targetAbiFunctionNames: abiFns,
  };
}

export interface HistoricalBlock {
  number: number;
  timestampUnix: number;
}

/**
 * Demo stale vendor: returns a REAL block from about `targetLagSec` before the given head, so the staleness
 * VeriCheck measures is observed on the live chain, not typed in. The average block time is estimated from
 * the last 1,000 blocks.
 */
export async function fetchStaleBlock(head: HistoricalBlock, targetLagSec = 640): Promise<HistoricalBlock> {
  const toBlock = (raw: { number: string; timestamp: string }): HistoricalBlock => ({
    number: Number.parseInt(raw.number, 16),
    timestampUnix: Number.parseInt(raw.timestamp, 16),
  });
  const getBlock = async (n: number) =>
    toBlock(await rpcCall<{ number: string; timestamp: string }>("eth_getBlockByNumber", [`0x${n.toString(16)}`, false]));

  const sample = await getBlock(head.number - 1_000);
  const avgBlockSec = Math.max((head.timestampUnix - sample.timestampUnix) / 1_000, 0.1);
  return getBlock(Math.max(0, head.number - Math.round(targetLagSec / avgBlockSec)));
}
