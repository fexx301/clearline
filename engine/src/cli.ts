import { buildCyclicAuditEpoch } from "./desk.ts";
import { computeMultilateralNetting } from "./netting.ts";
import { fetchLiveHashKeySnapshot } from "./hskReader.ts";
import { HSP_QA_MCP_URL, HSP_TEAM_NAME, HspMcpClient } from "./hspClient.ts";
import { runLiveFiveWalletAudit } from "./liveDesk.ts";
import { operatorAddressesFromKeys, operatorKeysFromEnv, setupMembersAndOpenEpoch } from "./openEpochRunner.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { runLiveHspSettlementAndReconcile } from "./settleRunner.ts";
import type { HexAddress } from "./types.ts";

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

function compareWorkloads() {
  const epoch = buildCyclicAuditEpoch(1);
  // VeriCheck's service invoices and its batch rebate to Desk Broker.
  const invoiceIds = new Set(["T04", "T06", "T10", "T14", "T19", "T22", "T24"]);
  const invoices = epoch.tickets.filter(ticket => invoiceIds.has(ticket.id));
  const verificationBatch = computeMultilateralNetting(epoch.netting.epochId, invoices).result;

  for (const [label, result] of [
    ["Full cyclic audit", epoch.netting],
    ["Verification invoices and rebate", verificationBatch],
  ] as const) {
    console.log(label);
    console.log(`  ${result.validCount} verified, ${result.disputedCount} disputed, net debtors: ${result.debtors.length}`);
    console.log(`  Required HSP approvals: ${result.verifiedGrossConfirmationClicks} -> ${result.clearlineConfirmationClicks}`);
    console.log(`  Settlement volume: ${fmtUsd(result.validGrossRaw)} -> ${fmtUsd(result.netVolumeRaw)} (${result.settlementVolumeReductionPct}% reduction)`);
  }
}

async function runHspProbe() {
  const mcpUrl = process.env.HSP_MCP_URL ?? HSP_QA_MCP_URL;
  const client = new HspMcpClient(mcpUrl);
  console.log(`Probing HSP Agentic Payment MCP at ${mcpUrl}...`);
  const health = await client.checkHealth();
  console.log(`HSP health: HTTP ${health.status}`);
  if (!health.ok) {
    const hint = health.status === 403 ? " Check the runner's egress IP against the HSP QA allowlist." : "";
    throw new Error(`HSP health check failed (HTTP ${health.status}).${hint}`);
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

async function runLiveDeskCli() {
  const persist = process.argv.includes("--persist");
  const report = await runLiveFiveWalletAudit({ epochId: 1, persist });
  console.log("=== Clearline Live 5-Wallet Due-Diligence Desk (Real HashKey Chain 177 Data) ===");
  console.log(`Generated:    ${report.generatedAtIso}`);
  console.log(`Live Block:   #${report.liveChainSnapshot.blockNumber.toLocaleString()} (${report.liveChainSnapshot.gasPriceGwei} gwei)`);
  console.log(`WHSK/USDT:    $${report.liveChainSnapshot.whskSpotPriceUsdt.toFixed(4)} (tick ${report.liveChainSnapshot.poolTick})`);
  console.log(`USDT Supply:  $${report.liveChainSnapshot.usdtTotalSupplyFormatted.toLocaleString()} (verified=${report.liveChainSnapshot.targetContractVerified})`);
  for (const f of report.vendorFindings) {
    console.log(`- [${f.operatorLabel}] ${f.summary}`);
  }
  console.log("VeriCheck SLA Spot Checks:");
  for (const s of report.slaAuditSpotChecks) {
    console.log(`- [${s.ticketId} -> ${s.verdict}] ${s.observed} => ${s.action}`);
  }
  console.log(
    "Anti-Omission Checks:",
    report.antiOmissionChecks.map((a) => `${a.operatorId}:${a.heldReceipts}/${a.passed ? "PASS" : "FAIL"}`).join(", "),
  );
  if (persist) {
    console.log("Saved live evidence to clearline/evidence/live-desk-run.json");
  }
}

async function runOpenEpochCli() {
  const rpcUrl = process.env.SETTLEMENT_RPC_URL;
  const clearinghouse = process.env.CLEARINGHOUSE_ADDRESS as HexAddress | undefined;
  const coordinatorKey = process.env.COORDINATOR_PRIVATE_KEY as `0x${string}` | undefined;
  const operatorKeys = operatorKeysFromEnv();
  if (!rpcUrl || !clearinghouse || !coordinatorKey || !operatorKeys) {
    throw new Error(
      "Missing env vars for epoch:open: set SETTLEMENT_RPC_URL, CLEARINGHOUSE_ADDRESS, COORDINATOR_PRIVATE_KEY and OPERATOR_KEY_DESK/AUDIT/DEPTH/FEED/VERI (optional EPOCH_DEADLINE_SECONDS, default 21600).",
    );
  }
  const result = await setupMembersAndOpenEpoch({
    rpcUrl,
    clearinghouse,
    coordinatorKey,
    operatorKeys,
    deadlineSeconds: Number(process.env.EPOCH_DEADLINE_SECONDS ?? "21600"),
    assumeYes: process.env.ASSUME_YES === "1",
  });
  // Public record only (addresses, amounts, tx hashes); never keys.
  // Local test chains never write into the published evidence folder.
  const dir = new URL(result.chainId === 31337 ? "../../.clearline-state/local/epochs/" : "../../evidence/epochs/", import.meta.url);
  mkdirSync(dir, { recursive: true });
  const file = new URL(`chain${result.chainId}-epoch${result.epochId}.json`, dir);
  writeFileSync(file, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result, null, 2));
  console.log(`Saved ${file.pathname}`);
  for (const d of result.debtors) {
    console.log(`Next: HSP payment of ${d.amountRaw} raw to pay_to ${d.payTo}, then EPOCH_ID=${result.epochId} npm run hsp:settle`);
  }
}

async function runHspSettleCli() {
  const rpcUrl = process.env.SETTLEMENT_RPC_URL;
  const clearinghouseAddress = process.env.CLEARINGHOUSE_ADDRESS as HexAddress | undefined;
  // With the five operator keys set, settle against the same real wallets `epoch:open` used on-chain.
  const operatorKeys = operatorKeysFromEnv();
  const operatorAddresses = operatorKeys ? operatorAddressesFromKeys(operatorKeys) : undefined;
  const debtorPrivateKey = (process.env.DEBTOR_PRIVATE_KEY ?? operatorKeys?.desk) as `0x${string}` | undefined;
  if (!rpcUrl || !clearinghouseAddress || !debtorPrivateKey) {
    throw new Error(
      "Missing env vars for live HSP settlement: set SETTLEMENT_RPC_URL, CLEARINGHOUSE_ADDRESS, DEBTOR_PRIVATE_KEY (and optional HSP_NETWORK, HSP_CHAIN_ID, HSP_COIN, HSP_PROTOCOL, EPOCH_ID, USD_VALUE).",
    );
  }
  const epochId = Number(process.env.EPOCH_ID ?? "1");
  const epoch = buildCyclicAuditEpoch(epochId, Math.floor(Date.now() / 1000), operatorAddresses);
  const evidence = await runLiveHspSettlementAndReconcile({
    mcpUrl: process.env.HSP_MCP_URL ?? HSP_QA_MCP_URL,
    rpcUrl,
    chainId: Number(process.env.HSP_CHAIN_ID ?? "84532"),
    network: process.env.HSP_NETWORK ?? "base-sepolia",
    coin: process.env.HSP_COIN ?? "USDC",
    protocol: (process.env.HSP_PROTOCOL as "eip3009" | "permit2") ?? "eip3009",
    clearinghouseAddress,
    epochId,
    debtorPrivateKey,
    operatorAddresses,
    executorPrivateKey: process.env.EXECUTOR_PRIVATE_KEY as `0x${string}` | undefined,
    usdValue: process.env.USD_VALUE ?? "0.182",
    expectedCreditors: epoch.netting.creditors,
    expectedPermit2Spender: process.env.HSP_PERMIT2_SPENDER as HexAddress | undefined,
    minSecondsBeforeDeadline: process.env.MIN_SECONDS_BEFORE_DEADLINE ? Number(process.env.MIN_SECONDS_BEFORE_DEADLINE) : undefined,
    hspPollTimeoutSeconds: process.env.HSP_POLL_TIMEOUT_SECONDS ? Number(process.env.HSP_POLL_TIMEOUT_SECONDS) : undefined,
  });
  console.log(JSON.stringify(evidence, null, 2));
  const problems: string[] = [];
  if (!evidence.allCreditorsReconciled) problems.push("creditor reconciliation failed");
  if (evidence.attributionReported !== "true" && evidence.attributionReported !== "not-queried") {
    problems.push(`HSP attribution_verified is ${evidence.attributionReported}`);
  }
  if (problems.length > 0) {
    console.error(`LIVE SETTLEMENT INCOMPLETE: ${problems.join("; ")}`);
    process.exitCode = 1;
  } else {
    console.log(`SETTLEMENT + CREDITOR RECONCILIATION COMPLETE (${evidence.mode})`);
  }
}

// A blank line in .env (KEY=) means "not set", so the documented defaults apply instead of an empty string.
for (const [k, v] of Object.entries(process.env)) if (v !== undefined && v.trim() === "") delete process.env[k];

const cmd = process.argv[2] ?? "demo-epoch";
if (cmd === "compare-workloads") {
  compareWorkloads();
} else if (cmd === "probe-hsp") {
  await runHspProbe();
} else if (cmd === "live-desk") {
  await runLiveDeskCli();
} else if (cmd === "open-epoch") {
  await runOpenEpochCli();
} else if (cmd === "hsp-settle") {
  await runHspSettleCli();
} else {
  await runDemoEpoch();
}
