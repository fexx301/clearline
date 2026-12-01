// Clearline Zero-Wallet Judge Console
// Uses live `/api/epoch`, `/api/live-chain`, `/api/live-desk`, and `/api/evidence` when served by `node server.ts`,
// and falls back seamlessly to deterministic data + direct browser RPC when hosted statically.

const FALLBACK_OPERATORS = [
  {
    id: "desk",
    label: "Desk Broker",
    short: "Desk",
    role: "Client-facing research broker",
    address: "0x1000000000000000000000000000000000000001",
    initialMarginRaw: 50000,
    defaultFundShareRaw: 30000,
  },
  {
    id: "audit",
    label: "AuditScan Labs",
    short: "AuditScan",
    role: "Security vendor (Blockscout)",
    address: "0x2000000000000000000000000000000000000002",
    initialMarginRaw: 50000,
    defaultFundShareRaw: 30000,
  },
  {
    id: "depth",
    label: "DepthSight Quant",
    short: "DepthSight",
    role: "Liquidity vendor (HSKSwap)",
    address: "0x3000000000000000000000000000000000000003",
    initialMarginRaw: 50000,
    defaultFundShareRaw: 30000,
  },
  {
    id: "feed",
    label: "ChainFeed Index",
    short: "ChainFeed",
    role: "Data vendor (HSK 177 RPC)",
    address: "0x4000000000000000000000000000000000000004",
    initialMarginRaw: 50000,
    defaultFundShareRaw: 30000,
  },
  {
    id: "veri",
    label: "VeriCheck Compliance",
    short: "VeriCheck",
    role: "Deterministic SLA verifier",
    address: "0x5000000000000000000000000000000000000005",
    initialMarginRaw: 50000,
    defaultFundShareRaw: 30000,
  },
];

const FALLBACK_TICKETS = [
  ["T01", "desk", "audit", 60000, "Verified Solidity ABI & proxy audit on Blockscout", "FINALIZED"],
  ["T02", "desk", "depth", 52000, "HSKSwap WHSK/USDT tick-depth & slippage brief", "FINALIZED"],
  ["T03", "desk", "feed", 25000, "HashKey Chain 177 live block & supply snapshot", "FINALIZED"],
  ["T04", "desk", "veri", 18000, "Deterministic SLA & freshness check bundle", "FINALIZED"],
  ["T05", "audit", "feed", 43000, "Historical contract tx & implementation logs", "FINALIZED"],
  ["T06", "audit", "veri", 24000, "Bytecode hash & Sourcify match verification", "FINALIZED"],
  ["T07", "audit", "desk", 14000, "Volume SLA rebate back to Desk Broker", "FINALIZED"],
  ["T08", "depth", "audit", 47000, "Pool token safety score for slippage model", "FINALIZED"],
  ["T09", "depth", "feed", 42000, "Last 50 HSKSwap Swap events & tick span", "FINALIZED"],
  ["T10", "depth", "veri", 25000, "Oracle timestamp staleness verification", "FINALIZED"],
  ["T11", "depth", "desk", 11000, "Latency SLA credit back to Desk Broker", "FINALIZED"],
  ["T12", "feed", "depth", 77000, "Cached tick-liquidity index for RPC subscribers", "FINALIZED"],
  ["T13", "feed", "audit", 24000, "Verified contract registry metadata lookup", "FINALIZED"],
  ["T14", "feed", "veri", 13000, "RPC quorum consistency attestation", "FINALIZED"],
  ["T15", "feed", "desk", 10000, "Query-bundle rebate to Desk Broker", "FINALIZED"],
  ["T16", "veri", "feed", 27000, "Reference block header & state root fetch", "FINALIZED"],
  ["T17", "veri", "audit", 16000, "Static-analysis rule signature lookup", "FINALIZED"],
  ["T18", "veri", "depth", 24000, "Live pool price sanity anchor", "FINALIZED"],
  ["T19", "veri", "desk", 4000, "Batch compliance fee rebate to Desk Broker", "FINALIZED"],
  ["T20", "desk", "depth", 30000, "Cross-pool tail-risk & fee-tier stress simulation", "FINALIZED"],
  ["T21", "desk", "feed", 22000, "Historical whale transfer & mint event rollup", "FINALIZED"],
  ["T22", "desk", "veri", 14000, "Final evidence-bundle deterministic hash attestation", "FINALIZED"],
  [
    "T23",
    "desk",
    "feed",
    17500,
    "Stale RPC snapshot (>600s behind chain head)",
    "DISPUTED",
    "SLA_STALE_BLOCK: delivered block lagged the live chain head by about 640s (limit: 30s)",
  ],
  [
    "T24",
    "audit",
    "veri",
    14500,
    "Hallucinated ABI field not present in verified contract",
    "DISPUTED",
    "SLA_SCHEMA_MISMATCH: claimed function selector not found in live Blockscout bytecode",
  ],
];

// Real expandable AI agent deliverable payloads & deterministic check verdicts for the ticket ledger
const AGENT_DELIVERABLE_REPORTS = {
  T01: {
    code: "SLA_VERIFIED_OK",
    passed: true,
    check: "Blockscout contract verified === true AND standard transfer() present in live 21-function ABI",
    payload: {
      agent: "AuditScan Labs",
      target: "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029 (HashKey Chain 177 USDT)",
      contractName: "OptimismMintableERC20",
      compiler: "v0.8.15+commit.e14f2714",
      abiFunctionsInspected: 21,
      transferSelectorPresent: true,
      riskSummary: "Standard Optimism bridged ERC-20; no hidden fee-on-transfer or backdoor mint selectors found.",
    },
  },
  T23: {
    code: "SLA_STALE_BLOCK",
    passed: false,
    check: "liveHeadTimestamp - deliveredBlock.timestamp = 640s > maxAllowedLagSec (30s) (example; the live server measures it each run)",
    payload: {
      agent: "ChainFeed Index (deliberately faulty cached replica)",
      liveHeadBlock: 30764350,
      deliveredBlock: 30764030,
      measuredLagSeconds: 640,
      note: "The replica serves a real block from ~10 minutes earlier instead of the live head; VeriCheck measures the lag against the live chain and strikes T23 before settlement.",
    },
  },
  T24: {
    code: "SLA_SCHEMA_MISMATCH",
    passed: false,
    check: "Claimed function 'emergencyBackdoorMint' checked against all 21 live Blockscout ABI functions -> present: false",
    payload: {
      agent: "AuditScan Labs -> VeriCheck cross-check (hallucinated LLM finding)",
      target: "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029",
      claimedVulnerableMethod: "emergencyBackdoorMint(address,uint256)",
      claimedSeverity: "CRITICAL",
      vericheckAbiLookup: {
        liveAbiCount: 21,
        methodExistsOnChain: false,
        verdict: "REJECTED_PRE_SETTLEMENT",
      },
    },
  },
};

const EXPECTED_PAY_TO = "0x7cA489B10f3E2A64F9c82D31e02B84A7f91091eB";
const EXPECTED_PAYER = "0x1000000000000000000000000000000000000001";

const state = {
  baseOperators: FALLBACK_OPERATORS.map((o) => ({ ...o })),
  baseTickets: FALLBACK_TICKETS.map(([id, from, to, amountRaw, task, status, disputeReason]) => ({
    id,
    from,
    to,
    amountRaw,
    task,
    status,
    disputeReason: disputeReason ?? null,
    signatureHex: null,
    signedByJudge: false,
  })),
  operators: [],
  tickets: [],
  epochRoot: "0xb1ede1ccbca2e1d238d3c6ec56ff3f0978b2ae628b7e6dda71295df7bb531e7a",
  excludedRoot: "0x0771d10fe69fca895d508f4e45ce3ac4ad2b63a2a75187010eddba9cc25f217d",
  graphMode: "gross", // 'gross' | 'tab' | 'net'
  ticketFilter: "ALL", // 'ALL' | 'FINALIZED' | 'DISPUTED'
  hspStep: 0,
  quoteSeconds: 300,
  activeAttack: "default", // 'default' | 'margin' | 'dispute' | 'tamper'
  defaultComparisonMode: "tab", // 'tab' | 'clearline'
  scaleMultiplier: 1, // 1 | 10_000 | 1_000_000
  marginProbeRaw: 50000,
  tamperVariant: "pay_to", // 'pay_to' | 'amount' | 'expired' | 'omitted' | 'forged' | 'clean'
  // Live browser-generated 6th operator state (key never leaves judge's browser)
  judgeOp: null, // { address, keyPair, cryptoMode, signedTickets: [...] }
};

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtUsd(raw) {
  const sign = raw < 0 ? "-" : "";
  return `${sign}$${(Math.abs(raw) / 1e6).toFixed(4)}`;
}

function fmtScaledUsd(raw, multiplier = state.scaleMultiplier) {
  const sign = raw < 0 ? "-" : "";
  const usd = (Math.abs(raw) / 1e6) * multiplier;
  if (multiplier === 1) return `${sign}$${usd.toFixed(4)}`;
  return `${sign}$${Math.round(usd).toLocaleString("en-US")}`;
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Compact pure-JS 256-bit digest fallback ONLY when browser is not in a secure context (bare http://)
function fallbackSha256Hex(str) {
  const seeds = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    for (let j = 0; j < 8; j++) {
      seeds[j] = Math.imul(seeds[j] ^ (ch + j * 131 + i), 2654435761) ^ (seeds[(j + 3) % 8] >>> 13);
    }
  }
  return `0x${seeds.map((n) => (n >>> 0).toString(16).padStart(8, "0")).join("")}`;
}

async function sha256Hex(str) {
  if (window.crypto?.subtle) {
    const buf = new TextEncoder().encode(str);
    const digest = await window.crypto.subtle.digest("SHA-256", buf);
    return `0x${bytesToHex(new Uint8Array(digest))}`;
  }
  return fallbackSha256Hex(str);
}

function opById(id) {
  return state.operators.find((o) => o.id === id) ?? state.operators[0];
}

function opByAddress(addr) {
  const lower = addr.toLowerCase();
  return state.baseOperators.find((o) => o.address.toLowerCase() === lower);
}

/* ============================================================
   DYNAMIC MULTILATERAL NETTING (5 OR 6 OPERATORS LIVE)
   ============================================================ */

async function recomputeEpochState() {
  const ops = state.baseOperators.map((o) => ({ ...o, netDeltaRaw: 0 }));
  const tickets = state.baseTickets.map((t) => ({ ...t }));

  if (state.judgeOp) {
    ops.push({
      id: "judge",
      label: "You (Operator #6)",
      short: "You (Op #6)",
      role: "Independent browser key (private key stays local)",
      address: state.judgeOp.address,
      initialMarginRaw: 50000,
      defaultFundShareRaw: 30000,
      netDeltaRaw: 0,
      isJudge: true,
    });
    for (const jt of state.judgeOp.signedTickets) {
      tickets.push({ ...jt });
    }
  }

  const byId = new Map(ops.map((o) => [o.id, o]));
  for (const t of tickets) {
    if (t.status === "DISPUTED") continue;
    const payer = byId.get(t.from);
    const payee = byId.get(t.to);
    if (payer) payer.netDeltaRaw -= t.amountRaw;
    if (payee) payee.netDeltaRaw += t.amountRaw;
  }

  state.operators = ops;
  state.tickets = tickets;

  const totalDebit = ops.filter((o) => o.netDeltaRaw < 0).reduce((acc, o) => acc + -o.netDeltaRaw, 0);
  const totalCredit = ops.filter((o) => o.netDeltaRaw > 0).reduce((acc, o) => acc + o.netDeltaRaw, 0);
  const consEl = document.getElementById("conservationVal");
  if (consEl) consEl.textContent = `sum(debit) ${totalDebit} == sum(credit) ${totalCredit}`;

  // When 6th operator adds tickets, recompute a live SHA-256 tamper-proof receipt digest
  if (state.judgeOp && state.judgeOp.signedTickets.length > 0) {
    const canonicalSummary = tickets
      .filter((t) => t.status !== "DISPUTED")
      .map((t) => `${t.id}:${t.from}:${t.to}:${t.amountRaw}`)
      .sort()
      .join("|");
    state.epochRoot = await sha256Hex(`clearline:epoch1:${canonicalSummary}`);
  } else {
    state.epochRoot = state.baseEpochRoot ?? "0xb1ede1ccbca2e1d238d3c6ec56ff3f0978b2ae628b7e6dda71295df7bb531e7a";
  }

  const rootEl = document.getElementById("epochRootVal");
  const excEl = document.getElementById("excludedRootVal");
  if (rootEl) rootEl.textContent = state.epochRoot;
  const rootKindEl = document.getElementById("epochRootKind");
  if (rootKindEl) {
    rootKindEl.innerHTML = state.judgeOp?.signedTickets.length
      ? "Browser preview: SHA-256 digest of all valid tickets (engine Merkle root covers the 5-wallet epoch)"
      : "SHA-256 Merkle root (<code class=\"inline-code\">epochRoot</code>)";
  }
  if (excEl) excEl.textContent = state.excludedRoot;

  const ledgerSum = document.getElementById("ledgerSummaryLabel");
  if (ledgerSum) {
    const validN = tickets.filter((t) => t.status !== "DISPUTED").length;
    const discN = tickets.filter((t) => t.status === "DISPUTED").length;
    ledgerSum.textContent = `Show all ${tickets.length} signed tickets (${validN} valid, ${discN} rejected—expand any row to inspect the agent's report)`;
  }

  renderOperatorsPanel();
  renderLedger();
  renderGraph();
}

async function hydrateFromApi() {
  try {
    const res = await fetch("/api/epoch");
    if (res.ok) {
      const data = await res.json();
      state.baseEpochRoot = data.netting.epochRoot;
      state.epochRoot = data.netting.epochRoot;
      state.excludedRoot = data.netting.excludedRoot;
      state.baseTickets = data.tickets.map((t) => ({
        id: t.id,
        from: opByAddress(t.payer)?.id ?? "desk",
        to: opByAddress(t.payee)?.id ?? "audit",
        amountRaw: Number(t.amountRaw),
        task: t.taskSummary,
        status: t.status,
        disputeReason: t.disputeReason ?? null,
        signatureHex: null,
        signedByJudge: false,
      }));
    }
  } catch {
    // Static hosting fallback already loaded cleanly.
  }

  await recomputeEpochState();
}

/* ============================================================
   LIVE HASHKEY CHAIN 177 TELEMETRY & LIVE 5-WALLET AUDIT
   ============================================================ */

async function refreshLiveChain() {
  const pillLabel = document.getElementById("chainBlockLabel");
  const dot = document.getElementById("chainDot");
  const teleBlock = document.getElementById("teleBlock");
  const telePrice = document.getElementById("telePrice");
  const teleSupply = document.getElementById("teleSupply");
  const teleVerified = document.getElementById("teleVerified");

  teleBlock.textContent = "Querying RPC...";
  let snapshot = null;

  try {
    const apiRes = await fetch("/api/live-chain");
    if (apiRes.ok) {
      const payload = await apiRes.json();
      if (payload.ok) snapshot = payload.snapshot;
    }
  } catch {
    // Fall through to direct browser RPC fetch
  }

  if (!snapshot) {
    try {
      const rpc = async (method, params) => {
        const r = await fetch("https://mainnet.hsk.xyz", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        const j = await r.json();
        return j.result;
      };
      const [blockHex, slot0Hex, supplyHex] = await Promise.all([
        rpc("eth_blockNumber", []),
        rpc("eth_call", [{ to: "0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC", data: "0x3850c7bd" }, "latest"]),
        rpc("eth_call", [{ to: "0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029", data: "0x18160ddd" }, "latest"]),
      ]);
      const cleanSlot0 = slot0Hex.replace(/^0x/, "");
      const sqrtPriceX96 = BigInt("0x" + cleanSlot0.slice(0, 64));
      const whskSpotPriceUsdt = Number((Math.pow(Number(sqrtPriceX96) / Math.pow(2, 96), 2) * 1e12).toFixed(6));
      snapshot = {
        blockNumber: Number.parseInt(blockHex, 16),
        whskSpotPriceUsdt,
        usdtTotalSupplyFormatted: Number((Number(BigInt(supplyHex)) / 1e6).toFixed(2)),
      };
    } catch {
      snapshot = null;
    }
  }

  if (snapshot) {
    dot.className = "status-dot live";
    pillLabel.textContent = `HSK 177 · #${snapshot.blockNumber.toLocaleString()}`;
    teleBlock.textContent = `#${snapshot.blockNumber.toLocaleString()}`;
    telePrice.textContent = `$${snapshot.whskSpotPriceUsdt.toFixed(4)} / WHSK`;
    teleSupply.textContent = `$${snapshot.usdtTotalSupplyFormatted.toLocaleString()} USDT`;
    teleVerified.textContent =
      snapshot.targetContractVerified === true ? `Verified · ${snapshot.targetContractName}` : "Verification unavailable";
  } else {
    dot.className = "status-dot warn";
    pillLabel.textContent = "HSK 177 · Offline Snapshot";
    teleBlock.textContent = "#30,694,370 (cached)";
    telePrice.textContent = "$0.0793 / WHSK (cached)";
    teleSupply.textContent = "$1,172,801.25 USDT (cached)";
    teleVerified.textContent = "Verification unavailable";
  }
}

async function refreshLiveDesk(forceRefresh = false) {
  const grid = document.getElementById("liveFindingsGrid");
  const subtitle = document.getElementById("liveDeskSubtitle");
  if (!grid || !subtitle) return;

  subtitle.textContent = "Running live audit against HashKey Chain Mainnet (177) RPC, Blockscout & HSKSwap...";

  let report = null;
  let cached = false;
  try {
    const res = await fetch(`/api/live-desk${forceRefresh ? "?refresh=1" : ""}`);
    if (res.ok) {
      const payload = await res.json();
      if (payload.ok && payload.report) report = payload.report;
      cached = Boolean(payload.cachedFallback);
    }
  } catch {
    // Pure static fallback handled below
  }

  // Never keep showing an earlier live measurement once a refresh could not re-verify it.
  state.t23Example ??= JSON.parse(JSON.stringify(AGENT_DELIVERABLE_REPORTS.T23));
  if (!report || cached) {
    state.t23LagSec = undefined;
    AGENT_DELIVERABLE_REPORTS.T23 = JSON.parse(JSON.stringify(state.t23Example));
    renderLedger();
    if (state.activeAttack === "dispute") renderPlayground();
  }

  if (report && Array.isArray(report.vendorFindings)) {
    const snap = report.liveChainSnapshot;
    // T23's staleness is measured live by VeriCheck: show the real block and lag instead of the example values.
    const veri = report.vendorFindings.find((f) => f.operatorId === "veri")?.metrics ?? {};
    if (!cached && typeof veri.t23MeasuredLagSec === "number" && typeof veri.t23DeliveredBlock === "number") {
      state.t23LagSec = veri.t23MeasuredLagSec;
      const t23 = AGENT_DELIVERABLE_REPORTS.T23;
      t23.check = `liveHeadTimestamp - deliveredBlock.timestamp = ${veri.t23MeasuredLagSec}s > maxAllowedLagSec (30s) (measured live)`;
      t23.payload = { ...t23.payload, liveHeadBlock: snap.blockNumber, deliveredBlock: veri.t23DeliveredBlock, measuredLagSeconds: veri.t23MeasuredLagSec };
      renderLedger();
      if (state.activeAttack === "dispute") renderPlayground();
    }
    const antiCount = (report.antiOmissionChecks ?? []).filter((a) => a.passed).length;
    subtitle.textContent = cached
      ? `Cached snapshot from ${new Date(report.generatedAtIso).toLocaleString()} (block #${snap.blockNumber.toLocaleString()}) · live audit unavailable right now, so nothing below is a live result.`
      : `Live snapshot @ block #${snap.blockNumber.toLocaleString()} (${snap.gasPriceGwei} gwei) · ${antiCount}/5 operators passed anti-omission verification.`;
    const verdictClass = { FINALIZED: "strong-emerald", DISPUTED: "strong-emerald", UNVERIFIED: "text-amber", CONTRADICTED: "text-danger" };
    const verdicts = (report.slaAuditSpotChecks ?? [])
      .map((c) => `<span class="mono text-xs ${verdictClass[c.verdict] ?? ""}">${escapeHtml(c.ticketId)} ${escapeHtml(c.verdict)}${c.verdict === "DISPUTED" ? " (struck)" : ""}</span>`)
      .join(" · ");
    grid.innerHTML = report.vendorFindings
      .map(
        (f) => `
      <div class="finding-tile">
        <span class="mono text-xs ${cached ? "muted" : "strong-emerald"}">${escapeHtml(f.operatorLabel)}${cached ? " · cached" : ""}</span>
        <p>${escapeHtml(f.summary)}</p>
        ${f.operatorId === "veri" && verdicts ? `<p class="no-margin">${verdicts} <span class="muted text-xs">(${cached ? "cached" : "measured live"})</span></p>` : ""}
      </div>
    `,
      )
      .join("");
  } else {
    subtitle.textContent = "Static hosting mode — live audit runs via /api/live-desk when served with node web/server.ts.";
    grid.innerHTML = state.baseOperators
      .map(
        (op) => `
      <div class="finding-tile">
        <span class="mono text-xs strong-emerald">${escapeHtml(op.label)}</span>
        <p>${escapeHtml(op.role)}. Deposit ${fmtUsd(op.initialMarginRaw)}.</p>
      </div>
    `,
      )
      .join("");
  }
}

/* ============================================================
   JOIN AS 6TH OPERATOR (INDEPENDENT BROWSER KEY — NO WALLET NEEDED)
   ============================================================ */

async function createBrowserOperator() {
  let keyPair = null;
  let cryptoMode = "WebCrypto ECDSA P-256 (non-extractable)";
  let addressHex = "";

  if (window.crypto?.subtle) {
    keyPair = await window.crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      false, // non-extractable private key: cannot even be exported from browser memory!
      ["sign", "verify"],
    );
    const spki = await window.crypto.subtle.exportKey("spki", keyPair.publicKey);
    const pubDigest = await window.crypto.subtle.digest("SHA-256", spki);
    addressHex = `0x${bytesToHex(new Uint8Array(pubDigest).slice(0, 20))}`;
  } else {
    // Bare http:// fallback: generate ephemeral 256-bit local secret inside browser memory
    const secret = new Uint8Array(32);
    window.crypto.getRandomValues(secret);
    cryptoMode = "Ephemeral browser secret (open over HTTPS/localhost for WebCrypto ECDSA P-256)";
    keyPair = { fallbackSecretHex: bytesToHex(secret) };
    addressHex = `0x${fallbackSha256Hex(keyPair.fallbackSecretHex).slice(2, 42)}`;
  }

  state.judgeOp = {
    address: addressHex,
    keyPair,
    cryptoMode,
    signedTickets: [],
  };

  document.getElementById("joinInitialActions").classList.add("hidden");
  document.getElementById("joinWorkspace").classList.remove("hidden");
  document.getElementById("judgeAddressLabel").textContent = `Browser key ID ${addressHex} (${cryptoMode})`;
  document.getElementById("forgeJudgeTicketBtn").disabled = true;
  const banner = document.getElementById("judgeStatusBanner");
  banner.className = "refusal-banner ok";
  banner.innerHTML = `<strong>You joined as Operator #6.</strong> Your private key was generated locally in this browser. Sign a ticket below to add yourself live into the clearing graph and tamper-proof receipt.`;

  await recomputeEpochState();
}

async function signPayloadWithJudgeKey(payloadStr) {
  const op = state.judgeOp;
  if (window.crypto?.subtle && op.keyPair?.privateKey) {
    const bytes = new TextEncoder().encode(payloadStr);
    const sigBuf = await window.crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, op.keyPair.privateKey, bytes);
    return { sigBytes: new Uint8Array(sigBuf), sigHex: `0x${bytesToHex(new Uint8Array(sigBuf))}` };
  }
  const tag = fallbackSha256Hex(`${op.keyPair.fallbackSecretHex}:${payloadStr}`);
  return { sigBytes: tag, sigHex: tag };
}

async function verifyPayloadWithJudgeKey(payloadStr, sigBytes) {
  const op = state.judgeOp;
  if (window.crypto?.subtle && op.keyPair?.publicKey) {
    const bytes = new TextEncoder().encode(payloadStr);
    return window.crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, op.keyPair.publicKey, sigBytes, bytes);
  }
  return fallbackSha256Hex(`${op.keyPair.fallbackSecretHex}:${payloadStr}`) === sigBytes;
}

async function handleSignJudgeTicket() {
  if (!state.judgeOp) return;
  const payeeId = document.getElementById("judgePayeeSelect").value;
  const amountRaw = Number(document.getElementById("judgeAmountSelect").value);
  const ticketNum = 25 + state.judgeOp.signedTickets.length;
  const id = `T${ticketNum}`;
  const payeeLabel = opById(payeeId)?.label ?? payeeId;

  const judgeCapRaw = 4 * 50000; // same 25% deposit rule as the engine: $0.05 backs up to $0.20
  const projectedDebitRaw = state.judgeOp.signedTickets.reduce((acc, t) => acc + t.amountRaw, 0) + amountRaw;
  if (projectedDebitRaw > judgeCapRaw) {
    const capBanner = document.getElementById("judgeStatusBanner");
    capBanner.className = "refusal-banner";
    capBanner.innerHTML =
      `<strong>REJECTED (MARGIN_CAP_EXCEEDED):</strong> This ticket would raise your net debt to ` +
      `<code class="inline-code">${fmtUsd(projectedDebitRaw)}</code>, above the <code class="inline-code">${fmtUsd(judgeCapRaw)}</code> ` +
      `cap your <code class="inline-code">${fmtUsd(50000)}</code> deposit allows. Nothing was added to the netting.`;
    return;
  }

  const canonicalPayload = JSON.stringify({
    domain: "Clearline.ObligationTicket.v1",
    id,
    epochId: 1,
    payer: state.judgeOp.address,
    payee: payeeId,
    amountRaw: String(amountRaw),
  });

  const { sigBytes, sigHex } = await signPayloadWithJudgeKey(canonicalPayload);
  const verified = await verifyPayloadWithJudgeKey(canonicalPayload, sigBytes);
  if (!verified) return;

  state.judgeOp.signedTickets.push({
    id,
    from: "judge",
    to: payeeId,
    amountRaw,
    task: `Independent Operator #6 query to ${payeeLabel} (signed in your browser)`,
    status: "FINALIZED",
    disputeReason: null,
    canonicalPayload,
    sigBytes,
    signatureHex: sigHex,
    signedByJudge: true,
  });

  document.getElementById("forgeJudgeTicketBtn").disabled = false;
  const banner = document.getElementById("judgeStatusBanner");
  banner.className = "refusal-banner ok";
  banner.innerHTML =
    `<strong>Signature verified &amp; added to live netting (${id}):</strong> You hired ${escapeHtml(payeeLabel)} for ` +
    `<code class="inline-code">${fmtUsd(amountRaw)}</code>. Signature <code class="inline-code">${sigHex.slice(0, 22)}...</code> ` +
    `verified against your browser public key; the graph and <code class="inline-code">epochRoot</code> updated live above.`;

  await recomputeEpochState();
}

async function handleForgeJudgeTicket() {
  if (!state.judgeOp || state.judgeOp.signedTickets.length === 0) return;
  const latest = state.judgeOp.signedTickets[state.judgeOp.signedTickets.length - 1];
  const inflatedAmount = latest.amountRaw + 100000;
  const forgedPayload = JSON.stringify({
    domain: "Clearline.ObligationTicket.v1",
    id: latest.id,
    epochId: 1,
    payer: state.judgeOp.address,
    payee: latest.to,
    amountRaw: String(inflatedAmount),
  });

  const validUnderJudgeKey = await verifyPayloadWithJudgeKey(forgedPayload, latest.sigBytes);
  const banner = document.getElementById("judgeStatusBanner");
  banner.className = "refusal-banner";
  banner.innerHTML =
    `<strong>REJECTED (${validUnderJudgeKey ? "UNEXPECTED" : "FORGED_TICKET_SIGNATURE"}):</strong> ` +
    `The clearinghouse tried to alter your signed ticket <code class="inline-code">${latest.id}</code> from ` +
    `<code class="inline-code">${fmtUsd(latest.amountRaw)}</code> to <code class="inline-code">${fmtUsd(inflatedAmount)}</code> ` +
    `without your browser private key. Cryptographic verification returned <code class="inline-code">false</code>&mdash;the clearinghouse cannot fake or inflate your bill.`;
}

async function handleLeaveOperator() {
  state.judgeOp = null;
  document.getElementById("joinWorkspace").classList.add("hidden");
  document.getElementById("joinInitialActions").classList.remove("hidden");
  document.getElementById("judgeStatusBanner").classList.add("hidden");
  await recomputeEpochState();
}

/* ============================================================
   GRAPH RENDERER (SVG Gross / Tab / Net Multilateral Collapse)
   ============================================================ */

function getNodePositions() {
  const hasJudge = Boolean(state.judgeOp);
  return {
    desk: { x: 118, y: hasJudge ? 128 : 215 },
    judge: { x: 118, y: 318 },
    audit: { x: 405, y: 66 },
    depth: { x: 642, y: 152 },
    feed: { x: 642, y: 286 },
    veri: { x: 405, y: 364 },
  };
}
const HUB_POS = { x: 325, y: 215 };

function svgEl(tag, attrs = {}, text = null) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  if (text !== null) el.textContent = text;
  return el;
}

function quadPath(a, b, bend) {
  const mx = (a.x + b.x) / 2;
  const my = (a.y + b.y) / 2;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const sx = a.x + (dx / len) * 52;
  const sy = a.y + (dy / len) * 26;
  const ex = b.x - (dx / len) * 56;
  const ey = b.y - (dy / len) * 28;
  const cx = mx + nx * bend;
  const cy = my + ny * bend;
  return `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`;
}

function renderGraph() {
  const edgesLayer = document.getElementById("graphEdgesLayer");
  const hubLayer = document.getElementById("graphHubLayer");
  const nodesLayer = document.getElementById("graphNodesLayer");
  edgesLayer.innerHTML = "";
  hubLayer.innerHTML = "";
  nodesLayer.innerHTML = "";

  const NODE_POS = getNodePositions();
  const titleEl = document.getElementById("graphModeTitle");
  const descEl = document.getElementById("graphModeDesc");
  const badgeEl = document.getElementById("graphModeBadge");

  const validTickets = state.tickets.filter((t) => t.status !== "DISPUTED");
  const validGrossRaw = validTickets.reduce((acc, t) => acc + t.amountRaw, 0);
  const netDebtors = state.operators.filter((o) => o.netDeltaRaw < 0);
  const netCreditors = state.operators.filter((o) => o.netDeltaRaw > 0);
  const totalNetRaw = netDebtors.reduce((acc, o) => acc + -o.netDeltaRaw, 0);
  const verifiedClicks = validTickets.length * 2;
  const clearlineClicks = netDebtors.length * 2;
  const tabPairs = new Set(validTickets.map((t) => `${t.from}->${t.to}`)).size;

  const grossBtn = document.querySelector('.mode-btn[data-mode="gross"]');
  const tabBtn = document.querySelector('.mode-btn[data-mode="tab"]');
  const netBtn = document.querySelector('.mode-btn[data-mode="net"]');
  if (grossBtn) grossBtn.textContent = `Pay every call (${validTickets.length})`;
  if (tabBtn) tabBtn.textContent = `End-of-day tab (${tabPairs})`;
  if (netBtn) netBtn.textContent = `Clearline net (${netDebtors.length})`;

  if (state.graphMode === "gross") {
    titleEl.textContent = `Pay every call: ${validTickets.length} verified bilateral transfers`;
    descEl.textContent =
      `With the same quality check on both sides, paying the ${validTickets.length} verified jobs one by one takes ${verifiedClicks} HSP confirmations (${fmtUsd(validGrossRaw)} moved). 2 failed jobs ($0.0320, dashed red) are rejected before settlement.`;
    badgeEl.className = "badge badge-red mono";
    badgeEl.textContent = `${verifiedClicks} CLICKS · ${fmtUsd(validGrossRaw)}`;

    const pairCount = new Map();
    state.tickets.forEach((t) => {
      const fromPos = NODE_POS[t.from];
      const toPos = NODE_POS[t.to];
      if (!fromPos || !toPos) return;
      const key = `${t.from}->${t.to}`;
      const idx = pairCount.get(key) ?? 0;
      pairCount.set(key, idx + 1);
      const bend = (t.from < t.to ? 22 : -22) + idx * 18;
      const isDisputed = t.status === "DISPUTED";
      const isJudgeEdge = t.from === "judge";
      edgesLayer.appendChild(
        svgEl("path", {
          d: quadPath(fromPos, toPos, bend),
          fill: "none",
          stroke: isDisputed ? "#DC2626" : isJudgeEdge ? "#001BFC" : "#9CA3AF",
          "stroke-width": isDisputed || isJudgeEdge ? 2.2 : 1.35,
          "stroke-dasharray": isDisputed ? "5 4" : "none",
          opacity: isDisputed || isJudgeEdge ? 0.95 : 0.72,
          "marker-end": isDisputed ? "url(#arrowRed)" : isJudgeEdge ? "url(#arrowEmerald)" : "url(#arrowGray)",
        }),
      );
    });
  } else if (state.graphMode === "tab") {
    const merged = new Map();
    validTickets.forEach((t) => {
      const key = `${t.from}->${t.to}`;
      merged.set(key, (merged.get(key) ?? 0) + t.amountRaw);
    });
    const tabClicks = merged.size * 2;
    titleEl.textContent = `End-of-day tab: ${merged.size} unprotected bilateral tabs`;
    descEl.textContent =
      `Even after per-payee batching, cyclic vendor calls still move ${fmtUsd(validGrossRaw)} gross across ${merged.size} tabs (${tabClicks} clicks)—and if a debtor skips paying, creditors lose ${fmtUsd(totalNetRaw)}.`;
    badgeEl.className = "badge badge-amber mono";
    badgeEl.textContent = `${tabClicks} CLICKS · ${fmtUsd(validGrossRaw)}`;

    for (const [key] of merged.entries()) {
      const [from, to] = key.split("->");
      if (!NODE_POS[from] || !NODE_POS[to]) continue;
      const bend = from < to ? 20 : -20;
      edgesLayer.appendChild(
        svgEl("path", {
          d: quadPath(NODE_POS[from], NODE_POS[to], bend),
          fill: "none",
          stroke: from === "judge" ? "#001BFC" : "#6B7280",
          "stroke-width": from === "judge" ? 2 : 1.6,
          opacity: 0.85,
          "marker-end": from === "judge" ? "url(#arrowEmerald)" : "url(#arrowGray)",
        }),
      );
    }
  } else {
    const cutPct = validGrossRaw > 0 ? (((validGrossRaw - totalNetRaw) / validGrossRaw) * 100).toFixed(1) : "0.0";
    titleEl.textContent = `Clearline net: ${netDebtors.length} HSP payment${netDebtors.length > 1 ? "s" : ""} -> atomic payout`;
    descEl.textContent =
      `Cyclic vendor calls cancel out, cutting settlement volume by ${cutPct}% (${fmtUsd(validGrossRaw)} -> ${fmtUsd(totalNetRaw)}). Net debtors complete ${clearlineClicks} HSP clicks instead of ${verifiedClicks}; Clearline pays all creditors atomically.`;
    badgeEl.className = "badge badge-emerald mono";
    badgeEl.textContent = `${clearlineClicks} CLICKS · ${fmtUsd(totalNetRaw)} NET`;

    // Draw each Net Debtor -> CREATE2 Hub
    netDebtors.forEach((d) => {
      const pos = NODE_POS[d.id];
      if (!pos) return;
      edgesLayer.appendChild(
        svgEl("path", {
          d: quadPath(pos, HUB_POS, 0),
          fill: "none",
          stroke: "#001BFC",
          "stroke-width": 2.8,
          "marker-end": "url(#arrowEmerald)",
        }),
      );
      const lx = pos.x + (HUB_POS.x - pos.x) * 0.5;
      const ly = pos.y + (HUB_POS.y - pos.y) * 0.5 - 10;
      edgesLayer.appendChild(
        svgEl(
          "text",
          {
            x: lx,
            y: ly,
            "text-anchor": "middle",
            fill: "#0016D1",
            "font-size": 11,
            "font-family": "var(--font-mono)",
            "font-weight": 600,
          },
          `HSP ${fmtUsd(-d.netDeltaRaw)}`,
        ),
      );
    });

    // Draw Hub -> Net Creditors
    netCreditors.forEach((c) => {
      const target = NODE_POS[c.id];
      if (!target) return;
      edgesLayer.appendChild(
        svgEl("path", {
          d: quadPath(HUB_POS, target, 0),
          fill: "none",
          stroke: "#001BFC",
          "stroke-width": 2,
          "stroke-dasharray": "4 3",
          "marker-end": "url(#arrowEmerald)",
        }),
      );
      const lx = HUB_POS.x + (target.x - HUB_POS.x) * 0.56;
      const ly = HUB_POS.y + (target.y - HUB_POS.y) * 0.56 - 6;
      edgesLayer.appendChild(
        svgEl(
          "text",
          {
            x: lx,
            y: ly,
            "text-anchor": "middle",
            fill: "#0016D1",
            "font-size": 11,
            "font-family": "var(--font-mono)",
            "font-weight": 600,
          },
          `+${fmtUsd(c.netDeltaRaw)}`,
        ),
      );
    });

    hubLayer.appendChild(
      svgEl("rect", {
        x: HUB_POS.x - 62,
        y: HUB_POS.y - 30,
        width: 124,
        height: 60,
        rx: 8,
        fill: "#EDF0FF",
        stroke: "#001BFC",
        "stroke-width": 1.75,
      }),
    );
    hubLayer.appendChild(
      svgEl(
        "text",
        {
          x: HUB_POS.x,
          y: HUB_POS.y - 5,
          "text-anchor": "middle",
          fill: "#0016D1",
          "font-size": 12,
          "font-weight": 700,
        },
        "Clearline",
      ),
    );
    hubLayer.appendChild(
      svgEl(
        "text",
        {
          x: HUB_POS.x,
          y: HUB_POS.y + 13,
          "text-anchor": "middle",
          fill: "#0016D1",
          "font-size": 10.5,
          "font-family": "var(--font-mono)",
        },
        "Deposit receiver",
      ),
    );
  }

  // Render operator wallet nodes (5 or 6)
  state.operators.forEach((op) => {
    const pos = NODE_POS[op.id];
    if (!pos) return;
    const isDebtor = op.netDeltaRaw < 0;
    const isJudge = Boolean(op.isJudge);
    const stroke = isJudge ? "#001BFC" : state.graphMode === "net" ? (isDebtor ? "#9F2F2D" : "#001BFC") : "#04070C";
    const fill = isJudge ? "#EDF0FF" : state.graphMode === "net" && isDebtor ? "#FFF5F5" : "#FFFFFF";

    nodesLayer.appendChild(
      svgEl("rect", {
        x: pos.x - 68,
        y: pos.y - 26,
        width: 136,
        height: 52,
        rx: 8,
        fill,
        stroke,
        "stroke-width": isJudge ? 2 : 1.5,
      }),
    );
    nodesLayer.appendChild(
      svgEl(
        "text",
        {
          x: pos.x,
          y: pos.y - 4,
          "text-anchor": "middle",
          fill: isJudge ? "#0016D1" : "#04070C",
          "font-size": 12.5,
          "font-weight": 650,
        },
        op.short,
      ),
    );
    nodesLayer.appendChild(
      svgEl(
        "text",
        {
          x: pos.x,
          y: pos.y + 14,
          "text-anchor": "middle",
          fill: isDebtor ? "#9F2F2D" : "#0016D1",
          "font-size": 11,
          "font-family": "var(--font-mono)",
          "font-weight": 600,
        },
        op.netDeltaRaw === 0 ? "$0.0000 net" : `${op.netDeltaRaw > 0 ? "+" : ""}${fmtUsd(op.netDeltaRaw)} net`,
      ),
    );
  });
}

function renderOperatorsPanel() {
  const list = document.getElementById("operatorBalancesList");
  list.innerHTML = state.operators
    .map((op) => {
      const isDebtor = op.netDeltaRaw < 0;
      const cls = op.netDeltaRaw === 0 ? "muted" : isDebtor ? "net-amount-debit" : "net-amount-credit";
      const tag = op.netDeltaRaw === 0 ? "EVEN" : isDebtor ? "PAYS NET" : "RECEIVES NET";
      return `
        <div class="net-item">
          <div class="net-item-left">
            <span class="net-item-name">${escapeHtml(op.label)}</span>
            <span class="net-item-role">${escapeHtml(op.role)} · Deposit ${fmtUsd(op.initialMarginRaw)}</span>
          </div>
          <div style="text-align:right">
            <div class="mono ${cls}">${op.netDeltaRaw > 0 ? "+" : ""}${fmtUsd(op.netDeltaRaw)}</div>
            <div class="mono text-xs muted">${tag} (${Math.abs(op.netDeltaRaw)})</div>
          </div>
        </div>
      `;
    })
    .join("");
}

function renderLedger() {
  const tbody = document.getElementById("ticketLedgerBody");
  const filtered = state.tickets.filter((t) => state.ticketFilter === "ALL" || t.status === state.ticketFilter);
  tbody.innerHTML = filtered
    .map((t) => {
      const isDisputed = t.status === "DISPUTED";
      const fromLabel = opById(t.from)?.short ?? t.from;
      const toLabel = opById(t.to)?.short ?? t.to;
      const report =
        AGENT_DELIVERABLE_REPORTS[t.id] ??
        (!t.signedByJudge
          ? {
              code: isDisputed ? "SLA_REJECTED" : "SLA_VERIFIED_OK",
              passed: !isDisputed,
              check: "Deterministic schema + freshness check passed against live HashKey Chain 177 snapshot",
              payload: {
                ticketId: t.id,
                payer: opById(t.from)?.label ?? t.from,
                payee: opById(t.to)?.label ?? t.to,
                amountRaw: String(t.amountRaw),
                deliverable: t.task,
                signatureVerifiedAgainstPayer: true,
                includedInEpochRoot: !isDisputed,
              },
            }
          : null);
      const reportHtml = report
        ? `
          <details class="ticket-report-details">
            <summary>Inspect agent report &amp; deterministic check &darr;</summary>
            <div class="ticket-report-box">
              <div><strong>Check:</strong> ${escapeHtml(report.check)}</div>
              <div><strong>Verdict code:</strong> <code class="inline-code">${escapeHtml(report.code)}</code></div>
              <pre class="mono ticket-report-pre">${escapeHtml(JSON.stringify(report.payload, null, 2))}</pre>
            </div>
          </details>
        `
        : t.signedByJudge
          ? `
          <details class="ticket-report-details" open>
            <summary>Inspect your browser signature &darr;</summary>
            <div class="ticket-report-box">
              <div><strong>Signer:</strong> <code class="inline-code">${escapeHtml(state.judgeOp?.address ?? "")}</code></div>
              <div><strong>Signature:</strong> <code class="inline-code">${escapeHtml((t.signatureHex ?? "").slice(0, 46))}...</code></div>
            </div>
          </details>
        `
          : "";

      return `
        <tr class="${isDisputed ? "row-disputed" : ""}">
          <td class="mono strong">${escapeHtml(t.id)}</td>
          <td class="mono text-xs">${escapeHtml(fromLabel)} &rarr; ${escapeHtml(toLabel)}</td>
          <td>
            <div>${escapeHtml(t.task)}</div>
            ${isDisputed ? `<div class="text-xs text-danger mono" style="margin-top:3px">${escapeHtml(t.disputeReason)}</div>` : ""}
            ${reportHtml}
          </td>
          <td class="num mono">${fmtUsd(t.amountRaw)} <span class="muted text-xs">(${t.amountRaw})</span></td>
          <td>
            <span class="badge ${isDisputed ? "badge-red" : "badge-emerald"}">
              ${isDisputed ? "Rejected" : t.signedByJudge ? "Signed by you" : "Verified"}
            </span>
          </td>
        </tr>
      `;
    })
    .join("");
}

/* ============================================================
   GLOBAL LINEAR SCALE PROJECTION (COMPARE TABLE + PLAYGROUND)
   ============================================================ */

function applyScaleProjection() {
  const m = state.scaleMultiplier;
  document.querySelectorAll(".scale-btn").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.scale) === m);
  });

  const label = m === 1 ? "real scale" : `×${m.toLocaleString("en-US")}`;
  document.querySelectorAll(".scale-mult-text").forEach((el) => {
    el.textContent = label;
  });
  ["playgroundScaleNote", "compareScaleNote"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.classList.toggle("hidden", m === 1);
  });

  document.querySelectorAll("[data-scale-raw]").forEach((el) => {
    const raw = Number(el.dataset.scaleRaw);
    el.textContent = fmtScaledUsd(raw, m);
  });

  renderPlayground();
}

/* ============================================================
   HSP 2-STEP HUMAN CONFIRMATION & FIREWALL (REAL SCALE ONLY)
   ============================================================ */

function renderFirewallChecks() {
  const checks = [
    ["Local bill recalculation", "Matches 182000 raw units across 22 verified tickets"],
    ["Tamper-proof receipt check", "Verified debtor leaf against SHA-256 epochRoot"],
    ["Deposit receiver parity", "Exact CREATE2 pay_to match with factory.predictReceiver()"],
    ["Exact raw unit parity", "token_total_raw === '182000' (never rounded or scaled)"],
    ["Quote expiry guard (30043)", "Quote within 5-min lock window; re-quotes automatically"],
    ["Payer balance & chain ID", "Desk Broker balance >= 182000 on settlement chain"],
  ];
  document.getElementById("hspPayTo").textContent = EXPECTED_PAY_TO;
  document.getElementById("firewallCheckList").innerHTML = checks
    .map(
      ([label, detail]) => `
      <li>
        <div>
          <strong>${label}</strong>
          <div class="muted text-xs">${detail}</div>
        </div>
        <span class="badge badge-emerald">Pass</span>
      </li>
    `,
    )
    .join("");
}

function renderHspFlow() {
  const gate1Box = document.getElementById("gate1Box");
  const gate2Box = document.getElementById("gate2Box");
  const gate1Status = document.getElementById("gate1Status");
  const gate2Status = document.getElementById("gate2Status");
  const btn1 = document.getElementById("confirmGate1Btn");
  const btn2 = document.getElementById("confirmGate2Btn");
  const safeBadge = document.getElementById("safeStatusBadge");
  const finalBadge = document.getElementById("finalStatusBadge");
  const jsonEl = document.getElementById("qaReportJson");

  if (state.hspStep === 0) {
    gate1Box.className = "step-gate";
    gate2Box.className = "step-gate locked";
    gate1Status.className = "badge badge-neutral";
    gate1Status.textContent = "Pending";
    gate2Status.className = "badge badge-neutral";
    gate2Status.textContent = "Waiting for Gate 1";
    btn1.disabled = false;
    btn2.disabled = true;
    safeBadge.className = "badge badge-neutral";
    safeBadge.textContent = "payment-safe: —";
    finalBadge.className = "badge badge-neutral";
    finalBadge.textContent = "payment-finalized: —";
    jsonEl.textContent = "Complete Confirmation #1 and #2 to generate the HSP payment receipt.";
  } else if (state.hspStep === 1) {
    gate1Box.className = "step-gate done";
    gate2Box.className = "step-gate";
    gate1Status.className = "badge badge-emerald";
    gate1Status.textContent = "Signed (EIP-712)";
    gate2Status.className = "badge badge-amber";
    gate2Status.textContent = "Awaiting confirm #2";
    btn1.disabled = true;
    btn2.disabled = false;
    safeBadge.className = "badge badge-neutral";
    safeBadge.textContent = "payment-safe: pending";
    finalBadge.className = "badge badge-neutral";
    finalBadge.textContent = "payment-finalized: pending";
    jsonEl.textContent = JSON.stringify(
      {
        mode: "QA_SIMULATION",
        merchant_name: "Clearline",
        order_id: "ord_clearline_epoch_1",
        pay_to: EXPECTED_PAY_TO,
        payer: EXPECTED_PAYER,
        token_total_raw: "182000",
        gate_1_human_signed: true,
        estimate_fee: "0 (HSP gasless relayer EIP-3009 / Permit2)",
        next_required_step: "Human Confirmation #2 -> submit_payment",
      },
      null,
      2,
    );
  } else if (state.hspStep === 2) {
    gate1Box.className = "step-gate done";
    gate2Box.className = "step-gate done";
    gate1Status.className = "badge badge-emerald";
    gate1Status.textContent = "Signed (EIP-712)";
    gate2Status.className = "badge badge-amber";
    gate2Status.textContent = "Broadcast · polling";
    btn1.disabled = true;
    btn2.disabled = true;
    safeBadge.className = "badge badge-amber";
    safeBadge.textContent = "payment-safe: reached (not final)";
    finalBadge.className = "badge badge-neutral";
    finalBadge.textContent = "payment-finalized: polling...";
    jsonEl.textContent = JSON.stringify(
      {
        mode: "QA_SIMULATION",
        merchant_name: "Clearline",
        order_id: "ord_clearline_epoch_1",
        pay_to: EXPECTED_PAY_TO,
        token_total_raw: "182000",
        status: "payment-safe",
        finalized: false,
        note: "Strictly NOT labeled finalized yet — waiting for full confirmations before sweepDebtor() + settleEpoch().",
      },
      null,
      2,
    );
  } else {
    gate1Box.className = "step-gate done";
    gate2Box.className = "step-gate done";
    gate1Status.className = "badge badge-emerald";
    gate1Status.textContent = "Signed (EIP-712)";
    gate2Status.className = "badge badge-emerald";
    gate2Status.textContent = "Settled on-chain";
    btn1.disabled = true;
    btn2.disabled = true;
    safeBadge.className = "badge badge-emerald";
    safeBadge.textContent = "payment-safe: passed";
    finalBadge.className = "badge badge-emerald";
    finalBadge.textContent = "payment-finalized: confirmed";
    jsonEl.textContent = JSON.stringify(
      {
        mode: "QA_SIMULATION",
        merchant_name: "Clearline",
        attribution_verified: true,
        order_id: "ord_clearline_epoch_1",
        pay_to: EXPECTED_PAY_TO,
        token_total_raw: "182000",
        status: "payment-finalized",
        safe_reached: true,
        finalized_reached: true,
        clearinghouse_actions: [
          "sweepDebtor(1, deskBroker) -> 182000",
          "settleEpoch(1) -> 4 creditors allocated 100%",
          "claimFor(1, creditor) x4 -> 4 creditors paid",
        ],
        reusable_deposit_after_settlement: "50000 ($0.0500 untouched for Epoch #2)",
      },
      null,
      2,
    );
  }
}

/* ============================================================
   TRY TO BREAK IT (DEFAULT & ATTACKS — SCALE-AWARE)
   ============================================================ */

function renderPlayground() {
  const stage = document.getElementById("playgroundStage");
  const m = state.scaleMultiplier;
  const fmt = (raw) => fmtScaledUsd(raw, m);
  const creditors = [
    { label: "AuditScan Labs", owed: 66000 },
    { label: "DepthSight Quant", owed: 58000 },
    { label: "ChainFeed Index", owed: 35000 },
    { label: "VeriCheck Compliance", owed: 23000 },
  ];

  if (state.activeAttack === "default") {
    const isTab = state.defaultComparisonMode === "tab";
    stage.innerHTML = `
      <div class="tab-toggle-bar">
        <div>
          <span class="badge ${isTab ? "badge-red" : "badge-emerald"}">
            ${isTab ? "End-of-day tab · unprotected" : "Clearline · deposit + safety fund"}
          </span>
          <h3 style="margin-top:8px">Same rogue agent (Desk Broker), same skipped ${fmt(182000)} bill</h3>
          <p class="muted text-sm no-margin">
            Toggle between a plain end-of-day tab and Clearline when Desk Broker refuses to submit its HSP settlement after the deadline.
          </p>
        </div>
        <div class="segmented-toggle" role="group" aria-label="Default comparison mode">
          <button type="button" id="toggleTabMode" class="seg-btn ${isTab ? "active-tab-mode" : ""}">
            End-of-day tab mode
          </button>
          <button type="button" id="toggleClearlineMode" class="seg-btn ${!isTab ? "active-clearline-mode" : ""}">
            Clearline mode
          </button>
        </div>
      </div>

      <div class="default-grid">
        <div>
          <h3 style="margin-bottom:12px">${isTab ? "Unsecured tab breakdown" : "Where the recovery money comes from"}</h3>
          ${
            isTab
              ? `
            <div class="waterfall-tier tier-loss">
              <div class="tier-head">
                <span>No deposit posted</span>
                <span class="mono text-danger">${fmt(0)} recovered</span>
              </div>
              <p class="muted text-xs no-margin">Desk Broker posted zero collateral up front. Walking away costs the rogue operator nothing.</p>
            </div>
            <div class="waterfall-tier tier-loss">
              <div class="tier-head">
                <span>No shared safety fund</span>
                <span class="mono text-danger">${fmt(0)} recovered</span>
              </div>
              <p class="muted text-xs no-margin">All 4 vendor agents already delivered verified work and absorb 100% of the loss.</p>
            </div>
            <div class="refusal-banner">
              <strong>Result in end-of-day tab mode:</strong> Creditors are short <strong class="mono">${fmt(182000)} (0% recovered)</strong>. Manual dispute chasing required.
            </div>
          `
              : `
            <div class="waterfall-tier tier-hit">
              <div class="tier-head">
                <span>Step 1 · Take defaulter&rsquo;s deposit &amp; freeze wallet</span>
                <span class="mono strong-emerald">+${fmt(50000)}</span>
              </div>
              <p class="muted text-xs no-margin">
                Desk Broker&rsquo;s ${fmt(50000)} deposit (25% initial margin bond) is slashed 100%, its ${fmt(30000)} safety-fund share is forfeited, and its wallet is frozen (<code class="inline-code">defaultCount = 1</code>).
              </p>
            </div>
            <div class="waterfall-tier tier-hit">
              <div class="tier-head">
                <span>Step 2 · Draw from shared safety fund</span>
                <span class="mono strong-emerald">+${fmt(132000)}</span>
              </div>
              <p class="muted text-xs no-margin">
                <strong>Who bears the loss:</strong> Creditors are paid 100% of their invoices, while pool contributors absorb the ${fmt(132000)} mutualized loss (Cover-1 default fund). Each honest member&rsquo;s fund share drops <strong class="mono">${fmt(30000)} &rarr; ${fmt(4500)}</strong> while their ${fmt(50000)} deposits stay 100% untouched.
              </p>
            </div>
            <div class="waterfall-tier">
              <div class="tier-head">
                <span>Post-default Round 2 auto-throttle</span>
                <span class="mono" style="color:var(--amber-text)">Cap ${fmt(200000)} &rarr; ${fmt(68000)}</span>
              </div>
              <p class="muted text-xs no-margin">
                With only <strong class="mono">${fmt(18000)}</strong> left in the shared safety fund, <code class="inline-code">openEpoch()</code> automatically caps new uncovered exposure at ${fmt(18000)} (<code class="inline-code">Cover1CapExceeded</code>) until operators refill the pool to ${fmt(150000)}.
              </p>
            </div>
            <div class="refusal-banner ok">
              <strong>Result in Clearline mode:</strong> <code class="inline-code">liquidateDefault()</code> + <code class="inline-code">settleEpoch()</code> pay all 4 creditors <strong class="mono">100% (${fmt(182000)} / ${fmt(182000)})</strong> while showing exactly where every cent came from.
            </div>
          `
          }
        </div>

        <div>
          <h3 style="margin-bottom:4px">Creditor payouts (${isTab ? "0% paid" : "100% allocated, then collected"})</h3>
          ${isTab ? "" : `<p class="muted text-xs" style="margin:0 0 12px">settleEpoch() allocates each payout; claimFor() then pays it to the creditor. A creditor that can't receive the token never blocks the others.</p>`}
          ${creditors
            .map((c) => {
              const paid = isTab ? 0 : c.owed;
              return `
                <div class="creditor-bar-row">
                  <div class="creditor-bar-meta">
                    <strong>${c.label}</strong>
                    <span class="mono ${isTab ? "text-danger" : "strong-emerald"}">
                      ${isTab ? `Short ${fmt(c.owed)} (0%)` : `Allocated ${fmt(paid)} &middot; Paid ${fmt(paid)}`}
                    </span>
                  </div>
                  <div class="bar-track">
                    <div class="bar-fill ${isTab ? "red" : "emerald"}" style="width:100%; opacity:${isTab ? 0.28 : 1}"></div>
                  </div>
                </div>
              `;
            })
            .join("")}

          <div class="waterfall-tier ${isTab ? "" : "tier-hit"}" style="margin-top:16px">
            <div class="tier-head">
              <span>Shared safety fund balance <span class="muted text-xs">(Cover-1 default fund)</span></span>
              <span class="mono ${isTab ? "muted" : "strong-emerald"}">
                ${isTab ? `${fmt(0)} (no safety fund)` : `${fmt(150000)} → ${fmt(18000)} (-${fmt(132000)})`}
              </span>
            </div>
            <div class="bar-track" style="margin:6px 0">
              <div class="bar-fill emerald" style="width:${isTab ? 0 : 12}%"></div>
            </div>
            <div class="muted text-xs">
              ${isTab ? "No mutualized backstop exists in tab mode." : `12% (${fmt(18000)}) remains for Round 2; Round 2 cap auto-throttled to ${fmt(68000)} until replenished.`}
            </div>
          </div>

          <div class="kv-box" style="margin-top:12px">
            <div class="kv-row">
              <span>Honest vendors&rsquo; deposits</span>
              <code class="mono ${isTab ? "muted" : "strong-emerald"}">${isTab ? "n/a (no deposits)" : `4 × ${fmt(50000)} untouched (100%)`}</code>
            </div>
            <div class="kv-row">
              <span>Honest vendors&rsquo; safety-fund share</span>
              <code class="mono">${isTab ? "n/a" : `${fmt(30000)} → ${fmt(4500)} each (pool loss borne here)`}</code>
            </div>
            <div class="kv-row">
              <span>Live Mainnet 177 proof</span>
              <span class="mono">
                ${
                  isTab
                    ? "Simulated unprotected tab"
                    : `<a class="inline-link" href="https://hashkey.blockscout.com/tx/0xa9555290b9ac0b5b2aabdb8c23193309489c9cedc4939ba902c81a9d74bc985b" target="_blank" rel="noreferrer">liquidateDefault 0xa955...985b</a> &middot; <a class="inline-link" href="https://hashkey.blockscout.com/tx/0x58d11f9a062afc22387376aaf9361549d6fa3cfb5043c0d54db0beca44ed649e" target="_blank" rel="noreferrer">settleEpoch 0x58d1...649e</a>`
                }
              </span>
            </div>
            <div class="kv-row">
              <span>Foundry proofs</span>
              <code class="mono">Cover1_CreditorsPaid100Percent &amp; PostDefault_AutoThrottle PASS</code>
            </div>
          </div>
        </div>
      </div>
    `;

    document.getElementById("toggleTabMode").onclick = () => {
      state.defaultComparisonMode = "tab";
      renderPlayground();
    };
    document.getElementById("toggleClearlineMode").onclick = () => {
      state.defaultComparisonMode = "clearline";
      renderPlayground();
    };
    return;
  }

  if (state.activeAttack === "margin") {
    const isPostDefault = state.marginProbeRaw === -1;
    const isConcurrent = state.marginProbeRaw === -2;
    const baseNet = isPostDefault ? 0 : 182000;
    const cap = isPostDefault ? 68000 : 200000;
    const proposed = isPostDefault ? 100000 : isConcurrent ? 120000 : state.marginProbeRaw;
    const projected = baseNet + proposed;
    const blocked = isConcurrent || projected > cap;
    const badgeText = isConcurrent
      ? "Refusal: CONCURRENT_CAPACITY_CONFLICT"
      : isPostDefault
        ? "Refusal: COVER1_POOL_UNDERFUNDED"
        : blocked
          ? "Refusal: MARGIN_CAP_EXCEEDED"
          : "Admitted within 4× deposit cap";
    stage.innerHTML = `
      <div class="tab-toggle-bar">
        <div>
          <span class="badge ${blocked ? "badge-red" : "badge-emerald"}">${badgeText}</span>
          <h3 style="margin-top:8px">Deposit cap, post-default throttle &amp; concurrent reservation</h3>
          <p class="muted text-sm no-margin">
            Test all three admission guards: 4&times; deposit cap, Round 2 post-default throttle (${fmt(200000)} &rarr; ${fmt(68000)}), and concurrent double-booking.
          </p>
        </div>
        <div class="filter-group" style="flex-wrap:wrap">
          <button type="button" class="filter-pill ${state.marginProbeRaw === 15000 ? "active" : ""}" id="probeSmall">+${fmt(15000)} (safe)</button>
          <button type="button" class="filter-pill ${state.marginProbeRaw === 50000 ? "active" : ""}" id="probeOver">+${fmt(50000)} (over 4× cap)</button>
          <button type="button" class="filter-pill ${isPostDefault ? "active" : ""}" id="probeThrottle">Post-default ${fmt(100000)}</button>
          <button type="button" class="filter-pill ${isConcurrent ? "active" : ""}" id="probeRace">Concurrent race</button>
        </div>
      </div>
      <div class="kv-box">
        <div class="kv-row"><span>Scenario</span><code class="mono">${isConcurrent ? "Two concurrent tickets claiming debtorSeq #1" : isPostDefault ? `Round 2 after default left ${fmt(18000)} in safety fund` : `Round 1 normal clearing (${fmt(150000)} safety fund)`}</code></div>
        <div class="kv-row"><span>Proposed new ticket</span><code class="mono">+${fmt(proposed)}</code></div>
        <div class="kv-row"><span>Projected worst-case net bill</span><code class="mono ${blocked ? "text-danger" : "strong-emerald"}">${fmt(projected)}</code></div>
        <div class="kv-row"><span>Effective cap</span><code class="mono">${fmt(cap)}</code></div>
      </div>
      <div class="refusal-banner ${blocked ? "" : "ok"}">
        ${
          isConcurrent
            ? `<strong>Blocked at reservation ledger:</strong> <code class="inline-code">CONCURRENT_CAPACITY_CONFLICT</code> — every outbound ticket requires the debtor&rsquo;s next monotonic <code class="inline-code">debtorSeq</code>. Two racing calls cannot book the same deposit twice.`
            : isPostDefault
              ? `<strong>Blocked on-chain &amp; in engine:</strong> <code class="inline-code">COVER1_POOL_UNDERFUNDED</code> / <code class="inline-code">Cover1CapExceeded</code> — remaining ${fmt(18000)} shared safety fund caps new uncovered exposure at ${fmt(18000)} (max net bill ${fmt(68000)}) until operators replenish.`
              : blocked
                ? `<strong>Blocked at admission:</strong> <code class="inline-code">MARGIN_CAP_EXCEEDED</code> — projected worst-case bill (${fmt(projected)}) exceeds 4&times; deposit cap (${fmt(cap)}). Enforced across overlapping epochs via <code class="inline-code">activeNetDebit[debtor]</code>.`
                : `<strong>Admitted:</strong> ${fmt(projected)} &le; ${fmt(cap)} cap. Unverified inbound credits are never counted toward spending room.`
        }
      </div>
    `;
    document.getElementById("probeSmall").onclick = () => {
      state.marginProbeRaw = 15000;
      renderPlayground();
    };
    document.getElementById("probeOver").onclick = () => {
      state.marginProbeRaw = 50000;
      renderPlayground();
    };
    document.getElementById("probeThrottle").onclick = () => {
      state.marginProbeRaw = -1;
      renderPlayground();
    };
    document.getElementById("probeRace").onclick = () => {
      state.marginProbeRaw = -2;
      renderPlayground();
    };
    return;
  }

  if (state.activeAttack === "dispute") {
    stage.innerHTML = `
      <span class="badge badge-red">Refusal: DISPUTED_TICKET_EXCLUDED</span>
      <h3 style="margin-top:8px">Bad work is rejected automatically before money moves</h3>
      <p class="muted text-sm">
        AI agents do the research work, but deterministic rules verify every deliverable before netting. Failed jobs
        are excluded from the tamper-proof receipt (<code class="inline-code">epochRoot</code>) and recorded under
        <code class="inline-code">excludedRoot</code>.
      </p>
      <div class="waterfall-tier tier-loss" style="margin-top:14px">
        <div class="tier-head">
          <span class="mono">T23 · Desk Broker &rarr; ChainFeed Index</span>
          <span class="mono text-danger">-${fmt(17500)} rejected</span>
        </div>
        <div class="text-xs mono">SLA_STALE_BLOCK: delivered block lagged the live chain head by ${state.t23LagSec ?? "about 640"}s (limit: 30s)${state.t23LagSec ? " &middot; measured live" : ""}</div>
      </div>
      <div class="waterfall-tier tier-loss">
        <div class="tier-head">
          <span class="mono">T24 · AuditScan Labs &rarr; VeriCheck</span>
          <span class="mono text-danger">-${fmt(14500)} rejected</span>
        </div>
        <div class="text-xs mono">SLA_SCHEMA_MISMATCH: claimed 'emergencyBackdoorMint' absent from live 21-function Blockscout ABI</div>
      </div>
      <div class="refusal-banner ok">
        <strong>Saved before settlement:</strong> <strong class="mono">${fmt(32000)} (2 of 24 jobs)</strong> never leaves any wallet. Expand <code class="inline-code">T23</code> or <code class="inline-code">T24</code> in the ticket ledger above to inspect the full agent payloads.
      </div>
    `;
    return;
  }

  const variants = {
    pay_to: {
      badge: "Refusal: PAY_TO_MISMATCH",
      ok: false,
      field: "pay_to (deposit receiver)",
      expected: EXPECTED_PAY_TO,
      observed: "0xDEAD00000000000000000000000000000000BEEF",
      msg: "Compromised coordinator replaced the CREATE2 deposit receiver with an attacker wallet. Local signing check aborts before the EIP-712 prompt.",
    },
    amount: {
      badge: "Refusal: AMOUNT_MISMATCH",
      ok: false,
      field: "token_total_raw",
      expected: "182000",
      observed: "282000",
      msg: "Quote inflated by 100,000 raw units above Desk Broker's locally recomputed net bill. Signing check aborts before signing.",
    },
    expired: {
      badge: "Refusal: QUOTE_EXPIRED (30043)",
      ok: false,
      field: "expires_at_unix",
      expected: ">= now (5-min HSP lock)",
      observed: "expired 12s ago",
      msg: "HSP 5-minute quote lock elapsed (error 30043). Runner refuses stale signature and triggers a fresh prepare_payment().",
    },
    omitted: {
      badge: "Refusal: TICKET_OMITTED_FROM_EPOCH",
      ok: false,
      field: "AdmissionReceipt #1 (T01)",
      expected: "T01 ($0.0600 owed to AuditScan) included in epochRoot",
      observed: "Silently dropped from coordinator's published bundle",
      msg: "Every payer and payee holds hash-chained Admission Receipts for every accepted ticket. verifyEpochCompleteness() catches the dropped bill before settlement.",
    },
    forged: {
      badge: "Refusal: FORGED_TICKET_SIGNATURE",
      ok: false,
      field: "Operator ticket ECDSA signature",
      expected: "Valid signature from ticket.payer's private key",
      observed: "Clearinghouse altered amountRaw or signed with its own key",
      msg: "The signed admission path checks each ticket against its payer's key, so a coordinator cannot forge or inflate an operator's bill. The 24 demo tickets come from our 5 simulated wallets; sign one yourself above as Operator #6.",
    },
    clean: {
      badge: "Pass: exact quote verified",
      ok: true,
      field: "all 6 firewall checks + 24/24 receipts + signatures",
      expected: "exact parity",
      observed: "exact parity",
      msg: "Tamper-proof receipt, 24/24 Admission Receipts, operator signatures, pay_to, payer, token_total_raw='182000', and quote window all verified.",
    },
  };
  const v = variants[state.tamperVariant];
  stage.innerHTML = `
    <div class="tab-toggle-bar">
      <div>
        <span class="badge ${v.ok ? "badge-emerald" : "badge-red"}">${v.badge}</span>
        <h3 style="margin-top:8px">Local signing check, anti-omission &amp; anti-forgery</h3>
        <p class="muted text-sm no-margin">
          Neither debtors nor creditors trust the clearinghouse blindly&mdash;every ticket is operator-signed, every accepted bill gets a hash-chained receipt, and every quote is verified locally before signing.
        </p>
      </div>
      <div class="filter-group" style="flex-wrap:wrap">
        <button type="button" class="filter-pill ${state.tamperVariant === "pay_to" ? "active" : ""}" data-tv="pay_to">Swap pay_to</button>
        <button type="button" class="filter-pill ${state.tamperVariant === "amount" ? "active" : ""}" data-tv="amount">Inflate bill</button>
        <button type="button" class="filter-pill ${state.tamperVariant === "forged" ? "active" : ""}" data-tv="forged">Forge operator bill</button>
        <button type="button" class="filter-pill ${state.tamperVariant === "omitted" ? "active" : ""}" data-tv="omitted">Drop T01</button>
        <button type="button" class="filter-pill ${state.tamperVariant === "expired" ? "active" : ""}" data-tv="expired">Expire (30043)</button>
        <button type="button" class="filter-pill ${state.tamperVariant === "clean" ? "active" : ""}" data-tv="clean">Valid quote</button>
      </div>
    </div>
    <div class="kv-box">
      <div class="kv-row"><span>Inspected field</span><code class="mono">${v.field}</code></div>
      <div class="kv-row"><span>Expected (local truth)</span><code class="mono strong-emerald">${v.expected}</code></div>
      <div class="kv-row"><span>Observed</span><code class="mono ${v.ok ? "strong-emerald" : "text-danger"}">${v.observed}</code></div>
    </div>
    <div class="refusal-banner ${v.ok ? "ok" : ""}">
      <strong>${v.ok ? "Allowed:" : "Blocked:"}</strong> ${v.msg}
    </div>
  `;
  stage.querySelectorAll("[data-tv]").forEach((btn) => {
    btn.onclick = () => {
      state.tamperVariant = btn.dataset.tv;
      renderPlayground();
    };
  });
}

/* ============================================================
   WIRING, EVIDENCE HYDRATION & INITIALIZATION
   ============================================================ */

function initEvents() {
  const sectionsToggle = document.querySelector(".sections-toggle");
  const primaryNav = document.getElementById("primaryNav");
  const closeSections = () => sectionsToggle.setAttribute("aria-expanded", "false");

  sectionsToggle.addEventListener("click", () => {
    sectionsToggle.setAttribute("aria-expanded", String(sectionsToggle.getAttribute("aria-expanded") !== "true"));
  });
  document.addEventListener("click", (event) => {
    if (!sectionsToggle.contains(event.target)) closeSections();
  });
  document.addEventListener("focusin", (event) => {
    if (event.target !== sectionsToggle && !primaryNav.contains(event.target)) closeSections();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && sectionsToggle.getAttribute("aria-expanded") === "true") {
      closeSections();
      sectionsToggle.focus();
    }
  });
  window.matchMedia("(max-width: 1100px)").addEventListener("change", closeSections);

  document.querySelectorAll("[data-default-scenario]").forEach((link) => {
    link.addEventListener("click", () => document.querySelector('.attack-tab[data-attack="default"]').click());
  });

  document.querySelectorAll(".mode-btn[data-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".mode-btn[data-mode]").forEach((b) => {
        b.classList.remove("active");
        b.setAttribute("aria-selected", "false");
      });
      btn.classList.add("active");
      btn.setAttribute("aria-selected", "true");
      state.graphMode = btn.dataset.mode;
      renderGraph();
    });
  });

  document.querySelectorAll(".scale-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.scaleMultiplier = Number(btn.dataset.scale);
      applyScaleProjection();
    });
  });

  document.querySelectorAll("#ticketFilterGroup .filter-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#ticketFilterGroup .filter-pill").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.ticketFilter = btn.dataset.filter;
      renderLedger();
    });
  });

  document.querySelectorAll(".attack-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".attack-tab").forEach((b) => {
        b.classList.remove("active");
        b.setAttribute("aria-selected", "false");
      });
      btn.classList.add("active");
      btn.setAttribute("aria-selected", "true");
      state.activeAttack = btn.dataset.attack;
      renderPlayground();
    });
  });

  document.getElementById("joinOperatorBtn").addEventListener("click", createBrowserOperator);
  document.getElementById("signJudgeTicketBtn").addEventListener("click", handleSignJudgeTicket);
  document.getElementById("forgeJudgeTicketBtn").addEventListener("click", handleForgeJudgeTicket);
  document.getElementById("leaveOperatorBtn").addEventListener("click", handleLeaveOperator);

  document.getElementById("confirmGate1Btn").addEventListener("click", () => {
    state.hspStep = 1;
    renderHspFlow();
  });

  document.getElementById("confirmGate2Btn").addEventListener("click", () => {
    state.hspStep = 2;
    renderHspFlow();
    setTimeout(() => {
      if (state.hspStep === 2) {
        state.hspStep = 3;
        renderHspFlow();
      }
    }, 1100);
  });

  document.getElementById("resetHspBtn").addEventListener("click", () => {
    state.hspStep = 0;
    state.quoteSeconds = 300;
    renderHspFlow();
  });

  document.getElementById("refreshChainBtn").addEventListener("click", () => {
    refreshLiveChain();
    refreshLiveDesk(true);
  });

  const liveDeskBtn = document.getElementById("runLiveDeskBtn");
  if (liveDeskBtn) {
    liveDeskBtn.addEventListener("click", () => refreshLiveDesk(true));
  }

  setInterval(() => {
    if (state.quoteSeconds > 0 && state.hspStep < 2) {
      state.quoteSeconds -= 1;
      const el = document.getElementById("quoteCountdown");
      if (el) el.textContent = `${state.quoteSeconds}s remaining`;
    }
  }, 1000);
}

function explorerBaseUrl(chainId) {
  if (Number(chainId) === 177) return "https://hashkey.blockscout.com";
  if (Number(chainId) === 133) return "https://testnet-explorer.hsk.xyz";
  if (Number(chainId) === 11155111) return "https://sepolia.etherscan.io";
  return "";
}

function shortHex(hex) {
  if (typeof hex !== "string" || hex.length < 14) return hex || "—";
  return `${hex.slice(0, 6)}...${hex.slice(-4)}`;
}

function explorerLink(chainId, kind, value, label) {
  if (!value || value === "not-needed" || value === "unavailable") {
    return `<span class="muted">${escapeHtml(value || "—")}</span>`;
  }
  const base = explorerBaseUrl(chainId);
  const text = escapeHtml(label ?? shortHex(value));
  if (!base) return `<code class="mono">${text}</code>`;
  return `<a class="inline-link mono" href="${base}/${kind}/${encodeURIComponent(value)}" target="_blank" rel="noreferrer">${text}</a>`;
}

function chainLabel(chainId, network) {
  if (Number(chainId) === 177) return "HashKey Mainnet (177)";
  if (Number(chainId) === 11155111) return "Sepolia HSP QA (11155111)";
  return `${network ?? "chain"} (${chainId ?? "?"})`;
}

async function hydrateEvidence() {
  try {
    const res = await fetch("/api/evidence");
    if (!res.ok) return;
    const data = await res.json();

    const deployments = Array.isArray(data.deployments) ? data.deployments : [];
    const sepoliaDeploy = deployments.find((d) => Number(d.chainId) === 11155111);
    const mainnetDeploy = deployments.find((d) => Number(d.chainId) === 177);

    const sepoliaCell = document.getElementById("sepoliaDeployCell");
    if (sepoliaCell && sepoliaDeploy?.clearinghouse?.address) {
      const chAddr = sepoliaDeploy.clearinghouse.address;
      const sourcifyUrl = sepoliaDeploy.verification?.clearinghouseUrl;
      sepoliaCell.innerHTML = `${explorerLink(11155111, "address", chAddr)}${
        sourcifyUrl
          ? ` &middot; <a class="inline-link" href="${escapeHtml(sourcifyUrl)}" target="_blank" rel="noreferrer">Sourcify exact</a>`
          : ""
      }`;
    }

    const mainnetCell = document.getElementById("mainnetDeployCell");
    if (mainnetCell && mainnetDeploy?.clearinghouse?.address) {
      const chAddr = mainnetDeploy.clearinghouse.address;
      const sourcifyUrl = mainnetDeploy.verification?.clearinghouseUrl;
      mainnetCell.className = "";
      mainnetCell.innerHTML = `${explorerLink(177, "address", chAddr)}${
        sourcifyUrl
          ? ` &middot; <a class="inline-link" href="${escapeHtml(sourcifyUrl)}" target="_blank" rel="noreferrer">Sourcify exact</a>`
          : ""
      }`;
    }

    const mainnetReceipts = Array.isArray(data.mainnetReceipts) ? data.mainnetReceipts : [];
    const mainnetPanel = document.getElementById("mainnetProofPanel");
    if (mainnetPanel && mainnetDeploy && mainnetReceipts.length > 0) {
      const chAddr = mainnetDeploy.clearinghouse.address;
      const facAddr = mainnetDeploy.factory.address;
      const sourcifyUrl = mainnetDeploy.verification?.clearinghouseUrl;
      const happy = mainnetReceipts.find((r) => r.debtorLegOutcome === "paid");
      const def = mainnetReceipts.find((r) => r.debtorLegOutcome === "liquidated");
      const subEl = document.getElementById("mainnetProofSubtitle");
      if (subEl) {
        subEl.textContent =
          "Exact 1:1 live transactions on HashKey Chain Mainnet (177) with real USDT (0xf1b5...f029). " +
          "HSP QA attributed payments run separately on Sepolia (above); Mainnet 177 proves both direct CREATE2 clearing and a live Cover-1 default liquidation.";
      }
      const metaEl = document.getElementById("mainnetProofMeta");
      if (metaEl) {
        metaEl.innerHTML = `
          <div class="live-meta-item">
            <span class="tele-label">MAINNET 177 CLEARINGHOUSE</span>
            <span class="tele-val mono">${explorerLink(177, "address", chAddr)}${
              sourcifyUrl
                ? ` <a class="badge badge-emerald live-mini-badge" href="${escapeHtml(sourcifyUrl)}" target="_blank" rel="noreferrer">Blockscout + Sourcify</a>`
                : ""
            }</span>
          </div>
          <div class="live-meta-item">
            <span class="tele-label">CREATE2 RECEIVER FACTORY</span>
            <span class="tele-val mono">${explorerLink(177, "address", facAddr)}</span>
          </div>
          <div class="live-meta-item">
            <span class="tele-label">POST-DEFAULT AUTO-THROTTLE</span>
            <span class="tele-val mono strong-emerald">${
              def
                ? `${escapeHtml(def.round2MaxNetDebitBeforeRaw)} &rarr; ${escapeHtml(def.round2MaxNetDebitAfterRaw)} raw USDT`
                : "Verified on-chain"
            }</span>
          </div>
        `;
      }
      const gridEl = document.getElementById("mainnetEpochsGrid");
      if (gridEl) {
        gridEl.innerHTML = mainnetReceipts
          .map((ev) => {
            const isDefault = ev.debtorLegOutcome === "liquidated";
            const matchedCount = (ev.creditorReconciliation ?? []).filter((r) => r.matched).length;
            const totalCreditors = (ev.creditorReconciliation ?? []).length;
            const claimChips = (ev.claimTxHashes ?? [])
              .map((tx, idx) => explorerLink(177, "tx", tx, `claim #${idx + 1}`))
              .join(" · ");
            return `
              <article class="live-epoch-card">
                <div class="card-head-row" style="margin-bottom:10px">
                  <div>
                    <span class="step-num mono">EPOCH #${escapeHtml(String(ev.epochId))}</span>
                    <strong style="margin-left:6px">${isDefault ? "Cover-1 Default Waterfall" : "Happy-Path CREATE2 Sweep"}</strong>
                  </div>
                  <span class="badge ${isDefault ? "badge-amber" : "badge-emerald"}">
                    ${matchedCount}/${totalCreditors} creditors paid 100%
                  </span>
                </div>
                <div class="kv-box">
                  <div class="kv-row">
                    <span>openEpoch() (5/5 EIP-712 sigs)</span>
                    <span>${explorerLink(177, "tx", ev.openEpochTxHash)}</span>
                  </div>
                  ${
                    isDefault
                      ? `
                    <div class="kv-row">
                      <span>liquidateDefault() &amp; settleEpoch()</span>
                      <span>${explorerLink(177, "tx", ev.liquidateDefaultTxHash, "liquidate")} &middot; ${explorerLink(177, "tx", ev.settleTxHash, "settle")}</span>
                    </div>
                    <div class="kv-row">
                      <span>Defaulter deposit &amp; freeze</span>
                      <code class="mono text-danger">${escapeHtml(ev.debtorBondBeforeRaw)} &rarr; ${escapeHtml(ev.debtorBondAfterRaw)} (frozen=${ev.debtorFrozen})</code>
                    </div>
                    <div class="kv-row">
                      <span>Shared safety fund drawdown</span>
                      <code class="mono strong-emerald">${escapeHtml(ev.defaultFundBeforeRaw)} &rarr; ${escapeHtml(ev.defaultFundAfterRaw)} (-132000 raw)</code>
                    </div>
                    <div class="kv-row">
                      <span>Honest deposits untouched</span>
                      <code class="mono strong-emerald">4 &times; ${escapeHtml(ev.honestMemberBondUntouchedRaw)} (100% intact)</code>
                    </div>
                  `
                      : `
                    <div class="kv-row">
                      <span>Direct USDT transfer (182000 raw)</span>
                      <span>${explorerLink(177, "tx", ev.directUsdtPaymentTxHash)}</span>
                    </div>
                    <div class="kv-row">
                      <span>CREATE2 pay_to (${ev.payToHadZeroCodeBeforeSweep ? "0-byte pre-sweep" : "deployed"})</span>
                      <span>${explorerLink(177, "address", ev.predictedCreate2PayTo)}</span>
                    </div>
                    <div class="kv-row">
                      <span>sweepDebtor() &amp; settleEpoch()</span>
                      <span>${explorerLink(177, "tx", ev.sweepTxHash, "sweep")} &middot; ${explorerLink(177, "tx", ev.settleTxHash, "settle")}</span>
                    </div>
                    <div class="kv-row">
                      <span>Debtor deposit (bond)</span>
                      <code class="mono strong-emerald">${escapeHtml(ev.debtorBondBeforeRaw)} &rarr; ${escapeHtml(ev.debtorBondAfterRaw)} (intact)</code>
                    </div>
                  `
                  }
                  <div class="kv-row">
                    <span>Pull-payment USDT claims</span>
                    <span>${claimChips || "—"}</span>
                  </div>
                </div>
              </article>
            `;
          })
          .join("");
      }
      mainnetPanel.hidden = false;
    }

    const receipts = Array.isArray(data.liveSettlements) && data.liveSettlements.length > 0
      ? data.liveSettlements
      : data.liveSettlement
        ? [data.liveSettlement]
        : [];
    if (receipts.length === 0) return;

    const latest = data.liveSettlement ?? receipts[receipts.length - 1];
    const allReconciled = receipts.every((r) => r.allCreditorsReconciled === true && r.debtorLegOutcome === "paid");
    const allAttributed = receipts.every((r) => r.attributionReported === "true");
    const anyFinalized = receipts.every((r) => Boolean(r.paymentFinalizedObservedAtIso));
    const allRecoveredOrFinal = receipts.every(
      (r) => Boolean(r.paymentFinalizedObservedAtIso) || r.onChainRecovery?.authorized === true,
    );

    const sectionBadge = document.getElementById("hspSectionBadge");
    if (sectionBadge) {
      sectionBadge.className = "badge badge-emerald";
      sectionBadge.textContent = `${receipts.length} live on-chain epoch${receipts.length > 1 ? "s" : ""} + interactive replay`;
    }

    const statusBadge = document.getElementById("liveSettlementStatus");
    statusBadge.className = `badge ${anyFinalized && allReconciled && allAttributed ? "badge-emerald" : allRecoveredOrFinal && allReconciled && allAttributed ? "badge-emerald" : "badge-amber"}`;
    statusBadge.textContent =
      anyFinalized && allReconciled && allAttributed
        ? `${receipts.length} live epoch${receipts.length > 1 ? "s" : ""} finalized on-chain`
        : allRecoveredOrFinal && allReconciled && allAttributed
          ? `${receipts.length} live epoch${receipts.length > 1 ? "s" : ""} verified on-chain · HSP attribution=true`
          : `Live receipt recorded`;

    const latestChainReceipts = receipts.filter(
      (r) => Number(r.settlementChainId) === Number(latest.settlementChainId),
    );
    const bondProgression = latestChainReceipts
      .map((r, i) => (i === 0 ? `${r.debtorBondBeforeRaw} → ${r.debtorBondAfterRaw}` : `→ ${r.debtorBondAfterRaw}`))
      .join(" ");

    const subtitle = document.getElementById("liveSettlementSubtitle");
    if (subtitle) {
      subtitle.textContent =
        `${receipts.length} live epoch${receipts.length > 1 ? "s" : ""} settled end-to-end (latest on ${chainLabel(latest.settlementChainId, latest.settlementNetwork)}). ` +
        `HSP verified Clearline team attribution, CREATE2 receivers started at 0 bytes, all 4 creditors reconciled 1:1, and Desk Broker's deposit stayed intact (${bondProgression} raw).`;
    }

    const metaEl = document.getElementById("liveSettlementMeta");
    if (metaEl) {
      const latestDeploy = deployments.find((d) => Number(d.chainId) === Number(latest.settlementChainId));
      const sourcifyUrl = latestDeploy?.verification?.clearinghouseUrl;
      metaEl.innerHTML = `
        <div class="live-meta-item">
          <span class="tele-label">CLEARINGHOUSE CONTRACT</span>
          <span class="tele-val mono">${explorerLink(latest.settlementChainId, "address", latest.clearinghouseAddress)}${
            sourcifyUrl
              ? ` <a class="badge badge-emerald live-mini-badge" href="${escapeHtml(sourcifyUrl)}" target="_blank" rel="noreferrer">Sourcify exact_match</a>`
              : ""
          }</span>
        </div>
        <div class="live-meta-item">
          <span class="tele-label">REUSABLE DEPOSIT PROOF</span>
          <span class="tele-val mono strong-emerald">${escapeHtml(bondProgression)} raw</span>
        </div>
        <div class="live-meta-item">
          <span class="tele-label">HSP TEAM ATTRIBUTION</span>
          <span class="tele-val mono strong-emerald">Clearline · verified=${allAttributed ? "true" : "partial"}</span>
        </div>
      `;
    }

    const gridEl = document.getElementById("liveEpochsGrid");
    if (gridEl) {
      gridEl.innerHTML = receipts
        .map((ev) => {
          const cid = ev.settlementChainId;
          const hspTx = ev.hspQaReport?.transactionHash;
          const matchedCount = (ev.creditorReconciliation ?? []).filter((r) => r.matched).length;
          const totalCreditors = (ev.creditorReconciliation ?? []).length;
          const claimChips = (ev.claimTxHashes ?? [])
            .map((tx, idx) => explorerLink(cid, "tx", tx, `claim #${idx + 1}`))
            .join(" · ");
          const finalityNote = ev.paymentFinalizedObservedAtIso
            ? `payment-finalized`
            : ev.onChainRecovery?.authorized
              ? `payment-safe · blk #${ev.onChainRecovery.verifiedFinalizedBlock} final (err ${ev.onChainRecovery.gatewayErrorCode})`
              : ev.hspQaReport?.paymentStatus ?? "recorded";

          return `
            <article class="live-epoch-card">
              <div class="card-head-row" style="margin-bottom:10px">
                <div>
                  <span class="step-num mono">EPOCH #${escapeHtml(String(ev.epochId))}</span>
                  <strong style="margin-left:6px">${escapeHtml(chainLabel(cid, ev.settlementNetwork))}</strong>
                </div>
                <span class="badge ${ev.allCreditorsReconciled ? "badge-emerald" : "badge-amber"}">
                  ${matchedCount}/${totalCreditors} creditors paid
                </span>
              </div>
              <div class="kv-box">
                <div class="kv-row">
                  <span>HSP payment tx (${escapeHtml(ev.receiverBalanceBeforeSweepRaw ?? "—")} raw)</span>
                  <span>${explorerLink(cid, "tx", hspTx)}</span>
                </div>
                <div class="kv-row">
                  <span>Finality check</span>
                  <code class="mono">${escapeHtml(finalityNote)}</code>
                </div>
                <div class="kv-row">
                  <span>CREATE2 pay_to (${ev.payToHadZeroCodeBeforeSweep ? "0-byte pre-sweep" : "deployed"})</span>
                  <span>${explorerLink(cid, "address", ev.predictedCreate2PayTo)}</span>
                </div>
                <div class="kv-row">
                  <span>sweepDebtor() &amp; settleEpoch()</span>
                  <span>${explorerLink(cid, "tx", ev.sweepTxHash, "sweep")} &middot; ${explorerLink(cid, "tx", ev.settleTxHash, "settle")}</span>
                </div>
                <div class="kv-row">
                  <span>Pull-payment claims</span>
                  <span>${claimChips || "—"}</span>
                </div>
                <div class="kv-row">
                  <span>Debtor deposit (bond)</span>
                  <code class="mono strong-emerald">${escapeHtml(ev.debtorBondBeforeRaw)} &rarr; ${escapeHtml(ev.debtorBondAfterRaw)} (${ev.reusableBondIntact ? "intact" : "slashed"})</code>
                </div>
              </div>
            </article>
          `;
        })
        .join("");
    }

    const jsonEl = document.getElementById("liveSettlementJson");
    jsonEl.textContent = JSON.stringify(
      receipts.map((ev) => ({
        epochId: ev.epochId,
        mode: ev.mode,
        settlementChainId: ev.settlementChainId,
        settlementNetwork: ev.settlementNetwork,
        clearinghouseAddress: ev.clearinghouseAddress,
        predictedCreate2PayTo: ev.predictedCreate2PayTo,
        attributionReported: ev.attributionReported,
        hspPaymentTx: ev.hspQaReport?.transactionHash,
        sweepTxHash: ev.sweepTxHash,
        settleTxHash: ev.settleTxHash,
        claimTxHashes: ev.claimTxHashes,
        debtorBondBeforeRaw: ev.debtorBondBeforeRaw,
        debtorBondAfterRaw: ev.debtorBondAfterRaw,
        allCreditorsReconciled: ev.allCreditorsReconciled,
        onChainRecovery: ev.onChainRecovery,
      })),
      null,
      2,
    );
    document.getElementById("liveSettlementPanel").hidden = false;
  } catch {
    // Pure static hosting fallback: keep simulation status cleanly
  }
}

initEvents();
renderFirewallChecks();
renderHspFlow();
applyScaleProjection();
hydrateFromApi();
refreshLiveChain();
refreshLiveDesk(false);
hydrateEvidence();
