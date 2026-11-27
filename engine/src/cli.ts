import { buildCyclicAuditEpoch } from "./desk.ts";
import { fetchLiveHashKeySnapshot } from "./hskReader.ts";
import { HSP_QA_MCP_URL, HSP_TEAM_NAME, HspMcpClient } from "./hspClient.ts";

function fmtUsd(raw: bigint): string {
  const whole = raw / 1_000_000n;
  const frac = (raw % 1_000_000n).toString().padStart(6, "0").slice(0, 4);
  return `$${whole}.${frac}`;
}

async function runDemoEpoch() {
  const epoch = buildCyclicAuditEpoch(1);
  console.log("=== Clearline Cyclic Audit Epoch #1 ===");
  console.log(`Attempted jobs:     ${epoch.netting.attemptedCount} (${fmtUsd(epoch.netting.attemptedGrossRaw)} attempted)`);
  console.log(`Struck bad SLA:     ${epoch.netting.disputedCount} (${fmtUsd(epoch.netting.disputedGrossRaw)} = ${epoch.netting.disputedSpendPct}% struck pre-settlement)`);
  console.log(`Verified valid:     ${epoch.netting.validCount} (${fmtUsd(epoch.netting.validGrossRaw)} gross across ${epoch.endOfDayTabPairs} directed pairs = ${epoch.netting.verifiedGrossConfirmationClicks} HSP clicks individually)`);
  console.log(`Net settlement:     ${epoch.netting.debtors.length} HSP payment (${fmtUsd(epoch.netting.netVolumeRaw)} = ${epoch.netting.settlementVolumeReductionPct}% settlement volume reduction; ${epoch.netting.verifiedGrossConfirmationClicks} -> ${epoch.netting.clearlineConfirmationClicks} HSP clicks)`);
  console.log(`Peak working cap:   ${fmtUsd(epoch.cover1.peakWorkingCapitalRaw)} posted across 5 reusable bonds ($0.2500) + Cover-1 fund (${fmtUsd(epoch.cover1.totalDefaultFundRaw)}) [separate from settlement volume]`);
  console.log(`Cover-1 sizing:     DF=${fmtUsd(epoch.cover1.totalDefaultFundRaw)} >= maxUncovered=${fmtUsd(epoch.cover1.largestSingleUncoveredCapRaw)} (${epoch.cover1.cover1Satisfied ? "PASS" : "FAIL"})`);
  console.log(`Admission receipts: ${epoch.receipts.length} hash-chained receipts issued for anti-omission verification`);
  console.log("Debtors:", epoch.netting.debtors.map((d) => `${d.account.slice(0, 10)}..=${fmtUsd(d.amountRaw)}`).join(", "));
  console.log("Creditors:", epoch.netting.creditors.map((c) => `${c.account.slice(0, 10)}..=${fmtUsd(c.amountRaw)}`).join(", "));
  console.log(`epochRoot:          ${epoch.netting.epochRoot}`);
  console.log(`excludedRoot:       ${epoch.netting.excludedRoot}`);

  if (process.argv.includes("--live-rpc")) {
    const snap = await fetchLiveHashKeySnapshot();
    console.log("Live HashKey Mainnet (177) Snapshot:", JSON.stringify(snap, null, 2));
  }
}

async function runHspProbe() {
  const client = new HspMcpClient(process.env.HSP_MCP_URL ?? HSP_QA_MCP_URL);
  console.log(`Probing HSP Agentic Payment MCP at ${process.env.HSP_MCP_URL ?? HSP_QA_MCP_URL}...`);
  const health = await client.checkHealth();
  console.log("Health:", health);
  if (!health.ok) {
    console.log("Endpoint not yet allowlisted (expected until HSP ops processes Row 20 of the QA sheet). Stopping per Guide §1.");
    process.exit(0);
  }
  await client.initialize();
  const tools = await client.listTools();
  console.log("Tools exposed:", tools.names);
  if (tools.missing.length > 0) {
    throw new Error(`Missing required HSP tools: ${tools.missing.join(", ")}`);
  }
  const chainConfig = await client.callTool("get_chain_config", {});
  console.log("Day-1 Probe (a) — Live get_chain_config:", JSON.stringify(chainConfig, null, 2));

  // Optional Day-1 Probe (b): test per-order zero-code CREATE2 pay_to if --test-payto=0x... is passed
  const payToArg = process.argv.find((a) => a.startsWith("--test-payto="));
  if (payToArg) {
    const payTo = payToArg.split("=")[1] as `0x${string}`;
    const network = process.env.HSP_TEST_NETWORK ?? "base-sepolia";
    const chainId = Number(process.env.HSP_TEST_CHAIN_ID ?? "84532");
    const tokenAddress = (process.env.HSP_TEST_TOKEN ?? "0x036CbD53842c5426634e7929541eC2318f3dCF7e") as `0x${string}`;
    const orderId = `CLEARLINE-PROBE-${Date.now()}`;
    const cart = HspMcpClient.buildCartMandate({
      orderId,
      paymentRequestId: `PR-${orderId}`,
      merchantName: HSP_TEAM_NAME,
      payTo,
      network,
      chainId,
      tokenAddress,
      coin: "USDC",
      usdValue: "0.18",
      lineItemLabel: "Clearline CREATE2 pay_to Day-1 probe",
    });
    const created = await client.callTool("create_order", {
      merchant_name: HSP_TEAM_NAME,
      pay_to: payTo,
      cart_mandate: cart,
    });
    console.log("Day-1 Probe (b) — create_order with zero-code CREATE2 pay_to:", JSON.stringify(created, null, 2));
  }
}

const cmd = process.argv[2] ?? "demo-epoch";
if (cmd === "probe-hsp") {
  await runHspProbe();
} else {
  await runDemoEpoch();
}
