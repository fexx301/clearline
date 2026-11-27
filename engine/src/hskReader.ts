/**
 * Live read-only client for HashKey Chain Mainnet (Chain ID 177):
 * - JSON-RPC (`https://mainnet.hsk.xyz`): live block number, HSKSwap WHSK/USDT slot0 & liquidity, ERC-20 supply
 * - Blockscout (`https://hashkey.blockscout.com/api/v2`): verified contract metadata & live token info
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
  whskSpotPriceUsdt: number;
  poolTick: number;
  poolLiquidityRaw: string;
  usdtTotalSupplyFormatted: number;
  targetContractVerified: boolean;
  targetContractName: string;
  targetContractAddress: string;
}

async function rpcCall(method: string, params: unknown[]): Promise<string> {
  const res = await fetch(HSK_MAINNET_RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`HSK RPC HTTP ${res.status}`);
  const data = (await res.json()) as { result?: string; error?: { message: string } };
  if (data.error) throw new Error(`HSK RPC error: ${data.error.message}`);
  return data.result ?? "0x0";
}

function decodeSignedInt24(hexWord64: string): number {
  const val = BigInt("0x" + hexWord64);
  const maxSigned = 1n << 255n;
  return Number(val >= maxSigned ? val - (1n << 256n) : val);
}

/** Reads real live HashKey Chain Mainnet (177) market & contract state for the 5-wallet due-diligence desk. */
export async function fetchLiveHashKeySnapshot(
  targetAddress: string = HSK_MAINNET_ADDRESSES.USDT,
): Promise<LiveHskSnapshot> {
  const [blockHex, slot0Hex, liqHex, usdtSupplyHex, contractRes] = await Promise.all([
    rpcCall("eth_blockNumber", []),
    rpcCall("eth_call", [{ to: HSK_MAINNET_ADDRESSES.HSKSWAP_WHSK_USDT_POOL, data: "0x3850c7bd" }, "latest"]),
    rpcCall("eth_call", [{ to: HSK_MAINNET_ADDRESSES.HSKSWAP_WHSK_USDT_POOL, data: "0x1a686502" }, "latest"]),
    rpcCall("eth_call", [{ to: HSK_MAINNET_ADDRESSES.USDT, data: "0x18160ddd" }, "latest"]),
    fetch(`${HSK_BLOCKSCOUT_API}/smart-contracts/${targetAddress}`).then((r) => (r.ok ? r.json() : {})),
  ]);

  const cleanSlot0 = slot0Hex.replace(/^0x/, "");
  const sqrtPriceX96 = BigInt("0x" + cleanSlot0.slice(0, 64));
  const poolTick = decodeSignedInt24(cleanSlot0.slice(64, 128));
  const whskSpotPriceUsdt = Math.pow(Number(sqrtPriceX96) / Math.pow(2, 96), 2) * 1e12;
  const usdtTotalSupplyFormatted = Number(BigInt(usdtSupplyHex)) / 1e6;

  const contractInfo = contractRes as { is_verified?: boolean; name?: string };

  return {
    fetchedAtIso: new Date().toISOString(),
    chainId: 177,
    blockNumber: Number.parseInt(blockHex, 16),
    whskSpotPriceUsdt: Number(whskSpotPriceUsdt.toFixed(6)),
    poolTick,
    poolLiquidityRaw: BigInt(liqHex).toString(),
    usdtTotalSupplyFormatted: Number(usdtTotalSupplyFormatted.toFixed(2)),
    targetContractVerified: Boolean(contractInfo.is_verified),
    targetContractName: contractInfo.name ?? "UnknownContract",
    targetContractAddress: targetAddress,
  };
}
