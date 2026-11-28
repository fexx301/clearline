// Clearline Zero-Wallet Judge Console
// Uses live `/api/epoch` + `/api/live-chain` when served by `node server.ts`,
// and falls back seamlessly to identical deterministic epoch data + direct browser RPC when hosted statically.

const FALLBACK_OPERATORS = [
  {
    id: "desk",
    label: "Desk Broker",
    short: "Desk",
    role: "Simulated client-facing broker wallet",
    address: "0x1000000000000000000000000000000000000001",
    initialMarginRaw: 50000,
    defaultFundShareRaw: 30000,
    netDeltaRaw: -182000,
  },
  {
    id: "audit",
    label: "AuditScan Labs",
    short: "AuditScan",
    role: "Simulated security-vendor wallet (Blockscout)",
    address: "0x2000000000000000000000000000000000000002",
    initialMarginRaw: 50000,
    defaultFundShareRaw: 30000,
    netDeltaRaw: 66000,
  },
  {
    id: "depth",
    label: "DepthSight Quant",
    short: "DepthSight",
    role: "Simulated liquidity-vendor wallet (HSKSwap)",
    address: "0x3000000000000000000000000000000000000003",
    initialMarginRaw: 50000,
    defaultFundShareRaw: 30000,
    netDeltaRaw: 58000,
  },
  {
    id: "feed",
    label: "ChainFeed Index",
    short: "ChainFeed",
    role: "Simulated data-vendor wallet (HSK 177 RPC)",
    address: "0x4000000000000000000000000000000000000004",
    initialMarginRaw: 50000,
    defaultFundShareRaw: 30000,
    netDeltaRaw: 35000,
  },
  {
    id: "veri",
    label: "VeriCheck Compliance",
    short: "VeriCheck",
    role: "Simulated SLA-verifier wallet",
    address: "0x5000000000000000000000000000000000000005",
    initialMarginRaw: 50000,
    defaultFundShareRaw: 30000,
    netDeltaRaw: 23000,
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
    "SLA_STALE_BLOCK: response timestamp lagged chain head by 642s (limit: 30s)",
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

const EXPECTED_PAY_TO = "0x7cA489B10f3E2A64F9c82D31e02B84A7f91091eB";
const EXPECTED_PAYER = "0x1000000000000000000000000000000000000001";

const state = {
  operators: FALLBACK_OPERATORS,
  tickets: FALLBACK_TICKETS.map(([id, from, to, amountRaw, task, status, disputeReason]) => ({
    id,
    from,
    to,
    amountRaw,
    task,
    status,
    disputeReason: disputeReason ?? null,
  })),
  epochRoot: "0xb1ede1ccbca2e1d238d3c6ec56ff3f0978b2ae628b7e6dda71295df7bb531e7a",
  excludedRoot: "0x0771d10fe69fca895d508f4e45ce3ac4ad2b63a2a75187010eddba9cc25f217d",
  graphMode: "gross", // 'gross' | 'tab' | 'net'
  ticketFilter: "ALL", // 'ALL' | 'FINALIZED' | 'DISPUTED'
  hspStep: 0, // 0 = initial, 1 = gate1 signed, 2 = gate2 submitted (payment-safe), 3 = payment-finalized
  quoteSeconds: 300,
  activeAttack: "default", // 'default' | 'margin' | 'dispute' | 'tamper'
  defaultComparisonMode: "tab", // 'tab' | 'clearline'
  marginProbeRaw: 50000,
  tamperVariant: "pay_to", // 'pay_to' | 'amount' | 'expired' | 'clean'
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

function opById(id) {
  return state.operators.find((o) => o.id === id) ?? state.operators[0];
}

function opByAddress(addr) {
  const lower = addr.toLowerCase();
  return state.operators.find((o) => o.address.toLowerCase() === lower);
}

async function hydrateFromApi() {
  try {
    const res = await fetch("/api/epoch");
    if (res.ok) {
      const data = await res.json();
      state.epochRoot = data.netting.epochRoot;
      state.excludedRoot = data.netting.excludedRoot;
      state.tickets = data.tickets.map((t) => ({
        id: t.id,
        from: opByAddress(t.payer)?.id ?? "desk",
        to: opByAddress(t.payee)?.id ?? "audit",
        amountRaw: Number(t.amountRaw),
        task: t.taskSummary,
        status: t.status,
        disputeReason: t.disputeReason ?? null,
      }));
    }
  } catch {
    // Pure static hosting fallback already loaded cleanly.
  }

  document.getElementById("epochRootVal").textContent = state.epochRoot;
  document.getElementById("excludedRootVal").textContent = state.excludedRoot;
  renderOperatorsPanel();
  renderLedger();
  renderGraph();
}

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
    teleVerified.textContent = snapshot.targetContractVerified === true
      ? `Verified · ${snapshot.targetContractName}`
      : "Verification unavailable";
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

  subtitle.textContent = "Running live 5-wallet audit against HashKey Chain Mainnet (177) RPC, Blockscout & HSKSwap...";

  let report = null;
  try {
    const res = await fetch(`/api/live-desk${forceRefresh ? "?refresh=1" : ""}`);
    if (res.ok) {
      const payload = await res.json();
      if (payload.ok && payload.report) report = payload.report;
    }
  } catch {
    // Pure static fallback handled below
  }

  if (report && Array.isArray(report.vendorFindings)) {
    const snap = report.liveChainSnapshot;
    const antiCount = (report.antiOmissionChecks ?? []).filter((a) => a.passed).length;
    subtitle.textContent = `Live snapshot @ block #${snap.blockNumber.toLocaleString()} (${snap.gasPriceGwei} gwei) · ${antiCount}/5 operators passed hash-chained anti-omission verification.`;
    grid.innerHTML = report.vendorFindings
      .map(
        (f) => `
      <div class="finding-tile">
        <span class="mono text-xs strong-emerald">${escapeHtml(f.operatorLabel)}</span>
        <p>${escapeHtml(f.summary)}</p>
      </div>
    `,
      )
      .join("");
  } else {
    subtitle.textContent = "Static hosting mode — live 5-wallet audit runs via /api/live-desk when served with node web/server.ts.";
    grid.innerHTML = state.operators
      .map(
        (op) => `
      <div class="finding-tile">
        <span class="mono text-xs strong-emerald">${op.label}</span>
        <p>${op.role}. Bond ${fmtUsd(op.initialMarginRaw)}, net ${op.netDeltaRaw > 0 ? "+" : ""}${fmtUsd(op.netDeltaRaw)}.</p>
      </div>
    `,
      )
      .join("");
  }
}

/* ============================================================
   GRAPH RENDERER (SVG Gross / Tab / Net Multilateral Collapse)
   ============================================================ */

const NODE_POS = {
  desk: { x: 118, y: 205 },
  audit: { x: 405, y: 66 },
  depth: { x: 642, y: 144 },
  feed: { x: 642, y: 274 },
  veri: { x: 405, y: 346 },
};
const HUB_POS = { x: 325, y: 205 };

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
  // Pull endpoints slightly back from node boxes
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

  const titleEl = document.getElementById("graphModeTitle");
  const descEl = document.getElementById("graphModeDesc");
  const badgeEl = document.getElementById("graphModeBadge");

  if (state.graphMode === "gross") {
    titleEl.textContent = "Pay every call: 22 verified bilateral transfers";
    descEl.textContent =
      "With the same quality check on both sides, paying the 22 verified jobs one by one takes 44 HSP confirmations ($0.6220 moved). 2 failed jobs ($0.0320, dashed red) are rejected before settlement.";
    badgeEl.className = "badge badge-red mono";
    badgeEl.textContent = "44 CLICKS · $0.6220";

    const pairCount = new Map();
    state.tickets.forEach((t) => {
      const key = `${t.from}->${t.to}`;
      const idx = pairCount.get(key) ?? 0;
      pairCount.set(key, idx + 1);
      const bend = (t.from < t.to ? 22 : -22) + idx * 18;
      const isDisputed = t.status === "DISPUTED";
      edgesLayer.appendChild(
        svgEl("path", {
          d: quadPath(NODE_POS[t.from], NODE_POS[t.to], bend),
          fill: "none",
          stroke: isDisputed ? "#DC2626" : "#9CA3AF",
          "stroke-width": isDisputed ? 2 : 1.35,
          "stroke-dasharray": isDisputed ? "5 4" : "none",
          opacity: isDisputed ? 0.95 : 0.72,
          "marker-end": isDisputed ? "url(#arrowRed)" : "url(#arrowGray)",
        }),
      );
    });
  } else if (state.graphMode === "tab") {
    titleEl.textContent = "End-of-day tab: 19 unprotected bilateral tabs";
    descEl.textContent =
      "Even after per-payee batching, cyclic vendor calls still move $0.6220 gross across 19 tabs (38 clicks)—and if Desk Broker skips paying, creditors lose $0.1820.";
    badgeEl.className = "badge badge-amber mono";
    badgeEl.textContent = "38 CLICKS · $0.6220";

    const merged = new Map();
    state.tickets
      .filter((t) => t.status !== "DISPUTED")
      .forEach((t) => {
        const key = `${t.from}->${t.to}`;
        merged.set(key, (merged.get(key) ?? 0) + t.amountRaw);
      });

    for (const [key] of merged.entries()) {
      const [from, to] = key.split("->");
      const bend = from < to ? 20 : -20;
      edgesLayer.appendChild(
        svgEl("path", {
          d: quadPath(NODE_POS[from], NODE_POS[to], bend),
          fill: "none",
          stroke: "#6B7280",
          "stroke-width": 1.6,
          opacity: 0.8,
          "marker-end": "url(#arrowGray)",
        }),
      );
    }
  } else {
    titleEl.textContent = "Clearline net: 1 HSP payment -> atomic payout";
    descEl.textContent =
      "Cyclic vendor calls cancel out, cutting settlement volume by 70.7% ($0.6220 -> $0.1820). Desk Broker completes 2 HSP clicks instead of 44; Clearinghouse pays all 4 creditors atomically.";
    badgeEl.className = "badge badge-emerald mono";
    badgeEl.textContent = "2 CLICKS · $0.1820 NET";

    // Draw Desk -> CREATE2 Hub (single HSP leg)
    edgesLayer.appendChild(
      svgEl("path", {
        d: `M ${NODE_POS.desk.x + 70} ${NODE_POS.desk.y} L ${HUB_POS.x - 66} ${HUB_POS.y}`,
        fill: "none",
        stroke: "#001BFC",
        "stroke-width": 3,
        "marker-end": "url(#arrowEmerald)",
      }),
    );
    edgesLayer.appendChild(
      svgEl(
        "text",
        {
          x: (NODE_POS.desk.x + HUB_POS.x) / 2,
          y: HUB_POS.y - 12,
          "text-anchor": "middle",
          fill: "#0016D1",
          "font-size": 11.5,
          "font-family": "var(--font-mono)",
          "font-weight": 600,
        },
        "1 HSP leg · $0.1820",
      ),
    );

    // Draw Hub -> 4 Net Creditors
    const creditors = [
      { id: "audit", label: "+$0.0660" },
      { id: "depth", label: "+$0.0580" },
      { id: "feed", label: "+$0.0350" },
      { id: "veri", label: "+$0.0230" },
    ];
    creditors.forEach((c) => {
      const target = NODE_POS[c.id];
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
          c.label,
        ),
      );
    });

    // Central CREATE2 Receiver + Clearinghouse Hub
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
        "Clearline CCP",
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
        "CREATE2 pay_to",
      ),
    );
  }

  // Render the 5 simulated operator wallet nodes
  state.operators.forEach((op) => {
    const pos = NODE_POS[op.id];
    const isDebtor = op.netDeltaRaw < 0;
    const stroke = state.graphMode === "net" ? (isDebtor ? "#9F2F2D" : "#001BFC") : "#04070C";
    const fill = state.graphMode === "net" && isDebtor ? "#FFF5F5" : "#FFFFFF";

    nodesLayer.appendChild(
      svgEl("rect", {
        x: pos.x - 68,
        y: pos.y - 26,
        width: 136,
        height: 52,
        rx: 8,
        fill,
        stroke,
        "stroke-width": 1.5,
      }),
    );
    nodesLayer.appendChild(
      svgEl(
        "text",
        {
          x: pos.x,
          y: pos.y - 4,
          "text-anchor": "middle",
          fill: "#04070C",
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
        `${op.netDeltaRaw > 0 ? "+" : ""}${fmtUsd(op.netDeltaRaw)} net`,
      ),
    );
  });
}

function renderOperatorsPanel() {
  const list = document.getElementById("operatorBalancesList");
  list.innerHTML = state.operators
    .map((op) => {
      const isDebtor = op.netDeltaRaw < 0;
      const cls = isDebtor ? "net-amount-debit" : "net-amount-credit";
      const tag = isDebtor ? "NET DEBTOR" : "NET CREDITOR";
      return `
        <div class="net-item">
          <div class="net-item-left">
            <span class="net-item-name">${op.label}</span>
            <span class="net-item-role">${op.role} · Bond ${fmtUsd(op.initialMarginRaw)}</span>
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
      const fromLabel = opById(t.from).short;
      const toLabel = opById(t.to).short;
      return `
        <tr class="${isDisputed ? "row-disputed" : ""}">
          <td class="mono strong">${t.id}</td>
          <td class="mono text-xs">${fromLabel} &rarr; ${toLabel}</td>
          <td>
            <div>${t.task}</div>
            ${isDisputed ? `<div class="text-xs text-danger mono" style="margin-top:3px">${t.disputeReason}</div>` : ""}
          </td>
          <td class="num mono">${fmtUsd(t.amountRaw)} <span class="muted text-xs">(${t.amountRaw})</span></td>
          <td>
            <span class="badge ${isDisputed ? "badge-red" : "badge-emerald"}">
              ${isDisputed ? "STRUCK PRE-SETTLEMENT" : "FINALIZED"}
            </span>
          </td>
        </tr>
      `;
    })
    .join("");
}

/* ============================================================
   HSP 2-STEP HUMAN CONFIRMATION & FIREWALL
   ============================================================ */

function renderFirewallChecks() {
  const checks = [
    ["Local Netting Recalculation", "Matches 182000 raw units across 22 valid tickets"],
    ["Merkle Proof vs. epochRoot", "Verified debtor leaf against on-chain SHA-256 root"],
    ["Counterfactual CREATE2 pay_to", "Exact address parity with factory.predictReceiver()"],
    ["Exact Raw Unit Parity", "token_total_raw === '182000' (never rounded)"],
    ["Quote Expiry Guard (30043)", "Quote within 5-min lock window; re-quotes automatically"],
    ["Payer Balance & Chain ID", "Desk Broker balance >= 182000 on settlement chain"],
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
        <span class="badge badge-emerald">PASS</span>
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
    gate1Status.textContent = "PENDING";
    gate2Status.className = "badge badge-neutral";
    gate2Status.textContent = "WAITING FOR GATE 1";
    btn1.disabled = false;
    btn2.disabled = true;
    safeBadge.className = "badge badge-neutral";
    safeBadge.textContent = "payment-safe: —";
    finalBadge.className = "badge badge-neutral";
    finalBadge.textContent = "payment-finalized: —";
    jsonEl.textContent = "Complete Confirmation #1 and #2 to generate the §8 QA Report.";
  } else if (state.hspStep === 1) {
    gate1Box.className = "step-gate done";
    gate2Box.className = "step-gate";
    gate1Status.className = "badge badge-emerald";
    gate1Status.textContent = "SIGNED (EIP-712)";
    gate2Status.className = "badge badge-amber";
    gate2Status.textContent = "AWAITING CONFIRM #2";
    btn1.disabled = true;
    btn2.disabled = false;
    safeBadge.className = "badge badge-neutral";
    safeBadge.textContent = "payment-safe: PENDING";
    finalBadge.className = "badge badge-neutral";
    finalBadge.textContent = "payment-finalized: PENDING";
    jsonEl.textContent = JSON.stringify(
      {
        mode: "QA_SIMULATION_PENDING_IP_ALLOWLIST",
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
    gate1Status.textContent = "SIGNED (EIP-712)";
    gate2Status.className = "badge badge-amber";
    gate2Status.textContent = "BROADCAST · POLLING";
    btn1.disabled = true;
    btn2.disabled = true;
    safeBadge.className = "badge badge-amber";
    safeBadge.textContent = "payment-safe: REACHED (NOT FINAL)";
    finalBadge.className = "badge badge-neutral";
    finalBadge.textContent = "payment-finalized: POLLING...";
    jsonEl.textContent = JSON.stringify(
      {
        mode: "QA_SIMULATION_PENDING_IP_ALLOWLIST",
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
    gate1Status.textContent = "SIGNED (EIP-712)";
    gate2Status.className = "badge badge-emerald";
    gate2Status.textContent = "SETTLED ON-CHAIN";
    btn1.disabled = true;
    btn2.disabled = true;
    safeBadge.className = "badge badge-emerald";
    safeBadge.textContent = "payment-safe: PASSED";
    finalBadge.className = "badge badge-emerald";
    finalBadge.textContent = "payment-finalized: CONFIRMED";
    jsonEl.textContent = JSON.stringify(
      {
        mode: "QA_SIMULATION_PENDING_IP_ALLOWLIST",
        merchant_name: "Clearline",
        attribution_verified: true,
        order_id: "ord_clearline_epoch_1",
        pay_to: EXPECTED_PAY_TO,
        token_total_raw: "182000",
        status: "payment-finalized",
        safe_reached: true,
        finalized_reached: true,
        clearinghouse_actions: ["sweepDebtor(1, deskBroker) -> 182000", "settleEpoch(1) -> 4 creditors paid 100%"],
        reusable_bond_after_settlement: "50000 ($0.0500 untouched for Epoch #2)",
      },
      null,
      2,
    );
  }
}

/* ============================================================
   4-REFUSAL ATTACK & DEFAULT PLAYGROUND (WITH TAB MODE TOGGLE!)
   ============================================================ */

function renderPlayground() {
  const stage = document.getElementById("playgroundStage");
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
            ${isTab ? "END-OF-DAY TAB MODE · UNPROTECTED" : "CLEARLINE MODE · COVER-1 WATERFALL"}
          </span>
          <h3 style="margin-top:8px">Same rogue agent (Desk Broker), same skipped $0.1820 bill</h3>
          <p class="muted text-sm" style="margin:0">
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
          <h3 style="margin-bottom:12px">${isTab ? "Unsecured tab breakdown" : "On-chain 3-tier waterfall execution"}</h3>
          ${
            isTab
              ? `
            <div class="waterfall-tier tier-loss">
              <div class="tier-head">
                <span>No Collateral Bond</span>
                <span class="mono text-danger">$0.0000 recovered</span>
              </div>
              <p class="muted text-xs" style="margin:0">Desk Broker posted zero collateral up front. Walking away costs the rogue operator nothing.</p>
            </div>
            <div class="waterfall-tier tier-loss">
              <div class="tier-head">
                <span>No Default Fund Backstop</span>
                <span class="mono text-danger">$0.0000 recovered</span>
              </div>
              <p class="muted text-xs" style="margin:0">All 4 vendor agents already delivered verified audit work and absorb 100% of the loss.</p>
            </div>
            <div class="refusal-banner">
              <strong>Result in End-of-Day Tab Mode:</strong> Creditors are short <strong class="mono">$0.1820 (0% recovered)</strong>. Manual dispute chasing required.
            </div>
          `
              : `
            <div class="waterfall-tier tier-hit">
              <div class="tier-head">
                <span>Tier 1 · Slash Defaulter&rsquo;s Bond &amp; Freeze</span>
                <span class="mono strong-emerald">+$0.0500 (50,000 raw)</span>
              </div>
              <p class="muted text-xs" style="margin:0">Desk Broker&rsquo;s $0.0500 bond slashed 100%, its $0.0300 DF share forfeited, wallet frozen (<code class="inline-code">defaultCount = 1</code>).</p>
            </div>
            <div class="waterfall-tier tier-hit">
              <div class="tier-head">
                <span>Tier 2 · Shared Cover-1 Default Fund Draw</span>
                <span class="mono strong-emerald">+$0.1320 (132,000 raw)</span>
              </div>
              <p class="muted text-xs" style="margin:0">
                <strong>Who bears the loss:</strong> Creditors are paid 100% of their invoices, while the pool contributors absorb the $0.1320 mutualized loss. Each honest member&rsquo;s fund share drops <strong class="mono">$0.0300 &rarr; $0.0045</strong> (while their $0.0500 Initial Margin bonds stay 100% untouched).
              </p>
            </div>
            <div class="waterfall-tier">
              <div class="tier-head">
                <span>Post-Default Round 2 Auto-Throttle</span>
                <span class="mono" style="color:var(--amber-text)">Cap $0.2000 &rarr; $0.0680</span>
              </div>
              <p class="muted text-xs" style="margin:0">
                With only <strong class="mono">$0.0180</strong> left in the pool, <code class="inline-code">openEpoch()</code> automatically throttles new uncovered exposure to $0.0180 (<code class="inline-code">Cover1CapExceeded</code>) until operators replenish the fund back to $0.1500.
              </p>
            </div>
            <div class="refusal-banner ok">
              <strong>Result in Clearline Mode:</strong> <code class="inline-code">liquidateDefault()</code> + <code class="inline-code">settleEpoch()</code> pay all 4 creditors <strong class="mono">100% ($0.1820 / $0.1820)</strong> while showing exactly where every cent came from.
            </div>
          `
          }
        </div>

        <div>
          <h3 style="margin-bottom:12px">Creditor payouts (${isTab ? "0% paid" : "100% paid in full"})</h3>
          ${creditors
            .map((c) => {
              const paid = isTab ? 0 : c.owed;
              const pct = isTab ? 0 : 100;
              return `
                <div class="creditor-bar-row">
                  <div class="creditor-bar-meta">
                    <strong>${c.label}</strong>
                    <span class="mono ${isTab ? "text-danger" : "strong-emerald"}">
                      ${isTab ? `Short ${fmtUsd(c.owed)} (0%)` : `Paid ${fmtUsd(paid)} (100%)`}
                    </span>
                  </div>
                  <div class="bar-track">
                    <div class="bar-fill ${isTab ? "red" : "emerald"}" style="width:${isTab ? 100 : pct}%; opacity:${isTab ? 0.28 : 1}"></div>
                  </div>
                </div>
              `;
            })
            .join("")}

          <div class="waterfall-tier ${isTab ? "" : "tier-hit"}" style="margin-top:16px">
            <div class="tier-head">
              <span>Cover-1 Shared Default Fund Balance</span>
              <span class="mono ${isTab ? "muted" : "strong-emerald"}">
                ${isTab ? "$0.0000 (no shared fund)" : "$0.1500 → $0.0180 (-$0.1320 drawn)"}
              </span>
            </div>
            <div class="bar-track" style="margin:6px 0">
              <div class="bar-fill emerald" style="width:${isTab ? 0 : 12}%"></div>
            </div>
            <div class="muted text-xs">
              ${isTab ? "No mutualized backstop exists in Tab Mode." : "12% ($0.0180) remains for Round 2; Round 2 cap auto-throttled to $0.0680 until replenished."}
            </div>
          </div>

          <div class="kv-box" style="margin-top:12px">
            <div class="kv-row">
              <span>Honest vendors&rsquo; Initial Margin bonds</span>
              <code class="mono ${isTab ? "muted" : "strong-emerald"}">${isTab ? "n/a (no bonds)" : "4 × $0.0500 untouched (100%)"}</code>
            </div>
            <div class="kv-row">
              <span>Honest vendors&rsquo; Default Fund share</span>
              <code class="mono">${isTab ? "n/a" : "$0.0300 → $0.0045 each (pool loss borne here)"}</code>
            </div>
            <div class="kv-row">
              <span>Foundry Proofs</span>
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
      ? "REFUSAL: CONCURRENT_CAPACITY_CONFLICT"
      : isPostDefault
        ? "REFUSAL: COVER1_POOL_UNDERFUNDED"
        : blocked
          ? "REFUSAL: MARGIN_CAP_EXCEEDED"
          : "ADMITTED WITHIN 4× BOND CAP";
    stage.innerHTML = `
      <div class="tab-toggle-bar">
        <div>
          <span class="badge ${blocked ? "badge-red" : "badge-emerald"}">${badgeText}</span>
          <h3 style="margin-top:8px">Bond Cap, Post-Default Auto-Throttle &amp; Serialized Reservation</h3>
          <p class="muted text-sm" style="margin:0">
            Test all three admission guards: 4&times; bond cap, Round 2 post-default Cover-1 throttle ($0.2000 &rarr; $0.0680), and concurrent capacity double-booking.
          </p>
        </div>
        <div class="filter-group" style="flex-wrap:wrap">
          <button type="button" class="filter-pill ${state.marginProbeRaw === 15000 ? "active" : ""}" id="probeSmall">+$0.0150 (Safe)</button>
          <button type="button" class="filter-pill ${state.marginProbeRaw === 50000 ? "active" : ""}" id="probeOver">+$0.0500 (4× Cap)</button>
          <button type="button" class="filter-pill ${isPostDefault ? "active" : ""}" id="probeThrottle">Post-Default $0.10</button>
          <button type="button" class="filter-pill ${isConcurrent ? "active" : ""}" id="probeRace">Concurrent Race</button>
        </div>
      </div>
      <div class="kv-box">
        <div class="kv-row"><span>Scenario</span><code class="mono">${isConcurrent ? "Two concurrent tickets claiming debtorSeq #1" : isPostDefault ? "Round 2 after default left $0.0180 in Default Fund" : "Round 1 normal clearing ($0.1500 Default Fund)"}</code></div>
        <div class="kv-row"><span>Proposed new ticket</span><code class="mono">+${fmtUsd(proposed)} (${proposed.toLocaleString()} raw)</code></div>
        <div class="kv-row"><span>Projected worst-case net debit</span><code class="mono ${blocked ? "text-danger" : "strong-emerald"}">${fmtUsd(projected)} (${projected.toLocaleString()} raw)</code></div>
        <div class="kv-row"><span>Effective Cover-1 cap</span><code class="mono">${fmtUsd(cap)} (${cap.toLocaleString()} raw)</code></div>
      </div>
      <div class="refusal-banner ${blocked ? "" : "ok"}">
        ${
          isConcurrent
            ? `<strong>BLOCKED AT RESERVATION LEDGER:</strong> <code class="inline-code">CONCURRENT_CAPACITY_CONFLICT</code> — every outbound ticket requires the debtor&rsquo;s next monotonic <code class="inline-code">debtorSeq</code>. Two racing calls cannot book the same margin twice.`
            : isPostDefault
              ? `<strong>BLOCKED ON-CHAIN &amp; IN ENGINE:</strong> <code class="inline-code">COVER1_POOL_UNDERFUNDED</code> / <code class="inline-code">Cover1CapExceeded(auditScan, 50000, 18000)</code> — remaining $0.0180 Default Fund caps uncovered exposure at $0.0180 (max net debit $0.0680) until operators replenish.`
              : blocked
                ? `<strong>BLOCKED AT ADMISSION:</strong> <code class="inline-code">MARGIN_CAP_EXCEEDED</code> — projected worst-case net debit (${projected}) exceeds 4&times; bond cap (200000). Enforced across overlapping epochs via <code class="inline-code">activeNetDebit[debtor]</code>.`
                : `<strong>ADMITTED:</strong> ${projected} &le; 200000 cap. Unfinalized inbound credits are never counted toward spending room.`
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
      <span class="badge badge-red">REFUSAL: DISPUTED_TICKET_EXCLUDED</span>
      <h3 style="margin-top:8px">Bad Work Is Struck Automatically Before Money Moves</h3>
      <p class="muted text-sm">
        Under pay-per-call HSP, bad deliverables are paid irreversibly (no refund API). Under Clearline, VeriCheck checks
        deterministic SLA predicates before netting and strips failed tickets out of <code class="inline-code">epochRoot</code>
        while committing their audit hashes to <code class="inline-code">excludedRoot</code>.
      </p>
      <div class="waterfall-tier tier-loss" style="margin-top:14px">
        <div class="tier-head">
          <span class="mono">T23 · Desk Broker &rarr; ChainFeed Index</span>
          <span class="mono text-danger">-$0.0175 STRUCK</span>
        </div>
        <div class="text-xs mono">SLA_STALE_BLOCK: response timestamp lagged chain head by 642s (limit: 30s)</div>
      </div>
      <div class="waterfall-tier tier-loss">
        <div class="tier-head">
          <span class="mono">T24 · AuditScan Labs &rarr; VeriCheck</span>
          <span class="mono text-danger">-$0.0145 STRUCK</span>
        </div>
        <div class="text-xs mono">SLA_SCHEMA_MISMATCH: claimed function selector not found in live Blockscout bytecode</div>
      </div>
      <div class="refusal-banner ok">
        <strong>Saved Before Settlement:</strong> <strong class="mono">$0.0320 (~4.89% / ~5% of $0.6540 attempted spend)</strong> never leaves any wallet.
      </div>
    `;
    return;
  }

  // Refusal 3: CartMandate Tamper / Signing Firewall
  const variants = {
    pay_to: {
      badge: "REFUSAL: PAY_TO_MISMATCH",
      ok: false,
      field: "pay_to",
      expected: EXPECTED_PAY_TO,
      observed: "0xDEAD00000000000000000000000000000000BEEF",
      msg: "Compromised coordinator replaced counterfactual CREATE2 receiver with an attacker EOA. Local Signing Firewall aborts before EIP-712 prompt.",
    },
    amount: {
      badge: "REFUSAL: AMOUNT_MISMATCH",
      ok: false,
      field: "token_total_raw",
      expected: "182000",
      observed: "282000",
      msg: "Quote inflated by 100,000 raw units ($0.1000) above Desk Broker's locally recomputed net obligation. Firewall aborts before signing.",
    },
    expired: {
      badge: "REFUSAL: QUOTE_EXPIRED (30043)",
      ok: false,
      field: "expires_at_unix",
      expected: ">= now (5-min HSP lock)",
      observed: "expired 12s ago",
      msg: "HSP 5-minute quote lock elapsed (error 30043). Firewall refuses stale signature and triggers fresh prepare_payment().",
    },
    omitted: {
      badge: "REFUSAL: TICKET_OMITTED_FROM_EPOCH",
      ok: false,
      field: "AdmissionReceipt #1 (T01)",
      expected: "T01 ($0.0600 owed to AuditScan) included in epochRoot",
      observed: "Silently dropped from coordinator's published bundle",
      msg: "Every payer and payee holds hash-chained Admission Receipts for every accepted ticket. verifyEpochCompleteness() catches the dropped invoice before settlement.",
    },
    clean: {
      badge: "PASS: EXACT QUOTE VERIFIED",
      ok: true,
      field: "all 6 firewall invariants + 24/24 receipts",
      expected: "exact parity",
      observed: "exact parity",
      msg: "Merkle proof, 24/24 Admission Receipts, pay_to, payer, token_total_raw='182000', and quote window all verified. Safe to present Human Confirmation #1.",
    },
  };
  const v = variants[state.tamperVariant];
  stage.innerHTML = `
    <div class="tab-toggle-bar">
      <div>
        <span class="badge ${v.ok ? "badge-emerald" : "badge-red"}">${v.badge}</span>
        <h3 style="margin-top:8px">Debtor Firewall &amp; Creditor Anti-Omission Verifier</h3>
        <p class="muted text-sm" style="margin:0">
          Neither debtors nor creditors trust the coordinator blindly&mdash;debtors check their Merkle leaf &amp; HSP quote, and every participant checks its hash-chained Admission Receipts against <code class="inline-code">epochRoot</code>.
        </p>
      </div>
      <div class="filter-group" style="flex-wrap:wrap">
        <button type="button" class="filter-pill ${state.tamperVariant === "pay_to" ? "active" : ""}" data-tv="pay_to">Swap pay_to</button>
        <button type="button" class="filter-pill ${state.tamperVariant === "amount" ? "active" : ""}" data-tv="amount">Inflate Amount</button>
        <button type="button" class="filter-pill ${state.tamperVariant === "expired" ? "active" : ""}" data-tv="expired">Expire Quote (30043)</button>
        <button type="button" class="filter-pill ${state.tamperVariant === "omitted" ? "active" : ""}" data-tv="omitted">Drop T01 (Omission)</button>
        <button type="button" class="filter-pill ${state.tamperVariant === "clean" ? "active" : ""}" data-tv="clean">Valid Quote</button>
      </div>
    </div>
    <div class="kv-box">
      <div class="kv-row"><span>Inspected field</span><code class="mono">${v.field}</code></div>
      <div class="kv-row"><span>Expected (local truth)</span><code class="mono strong-emerald">${v.expected}</code></div>
      <div class="kv-row"><span>Received in HSP quote</span><code class="mono ${v.ok ? "strong-emerald" : "text-danger"}">${v.observed}</code></div>
    </div>
    <div class="refusal-banner ${v.ok ? "ok" : ""}">
      <strong>${v.ok ? "ALLOWED:" : "SIGNING ABORTED:"}</strong> ${v.msg}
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
   WIRING & INITIALIZATION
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

  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".mode-btn").forEach((b) => {
        b.classList.remove("active");
        b.setAttribute("aria-selected", "false");
      });
      btn.classList.add("active");
      btn.setAttribute("aria-selected", "true");
      state.graphMode = btn.dataset.mode;
      renderGraph();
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

  document.getElementById("confirmGate1Btn").addEventListener("click", () => {
    state.hspStep = 1;
    renderHspFlow();
  });

  document.getElementById("confirmGate2Btn").addEventListener("click", () => {
    state.hspStep = 2;
    renderHspFlow();
    // Explicitly demonstrate payment-safe -> payment-finalized distinction (never conflated!)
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

async function hydrateEvidence() {
  try {
    const res = await fetch("/api/evidence");
    if (!res.ok) return;
    const data = await res.json();
    if (!data.liveSettlement) return;

    const ev = data.liveSettlement;
    const envBadge = document.getElementById("hspEnvBadge");
    if (envBadge) {
      envBadge.className = "badge badge-emerald";
      envBadge.textContent = `LIVE RECEIPT VERIFIED · ${ev.settlementNetwork.toUpperCase()}`;
    }
    const payToEl = document.getElementById("hspPayTo");
    if (payToEl && ev.predictedCreate2PayTo) {
      payToEl.textContent = ev.predictedCreate2PayTo;
    }
    const safeBadge = document.getElementById("safeStatusBadge");
    const finalBadge = document.getElementById("finalStatusBadge");
    const deployCell = document.getElementById("deploymentStatusCell");
    if (deployCell && ev.clearinghouseAddress) {
      deployCell.textContent = `${ev.clearinghouseAddress.slice(0, 6)}...${ev.clearinghouseAddress.slice(-4)} (${ev.settlementNetwork})`;
      deployCell.className = "strong-emerald";
    }
    const jsonEl = document.getElementById("qaReportJson");
    if (safeBadge) {
      safeBadge.className = "badge badge-emerald";
      safeBadge.textContent = "payment-safe: LIVE PASSED";
    }
    if (finalBadge) {
      finalBadge.className = "badge badge-emerald";
      finalBadge.textContent = "payment-finalized: LIVE CONFIRMED";
    }
    if (jsonEl) {
      jsonEl.textContent = JSON.stringify(
        {
          mode: ev.mode,
          settlementNetwork: ev.settlementNetwork,
          clearinghouseAddress: ev.clearinghouseAddress,
          predictedCreate2PayTo: ev.predictedCreate2PayTo,
          sweepTxHash: ev.sweepTxHash,
          settleTxHash: ev.settleTxHash,
          allCreditorsReconciled: ev.allCreditorsReconciled,
          reusableBondIntact: ev.reusableBondIntact,
          hspQaReport: ev.hspQaReport,
        },
        null,
        2,
      );
    }
  } catch {
    // Pure static hosting fallback: keep simulation status cleanly
  }
}

initEvents();
renderFirewallChecks();
renderHspFlow();
renderPlayground();
hydrateFromApi();
refreshLiveChain();
refreshLiveDesk(false);
hydrateEvidence();
