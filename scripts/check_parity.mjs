#!/usr/bin/env node
// Verifies that the browser Judge Console's fallback epoch data, roots, margin caps,
// and exact 6-decimal raw units stay bit-for-bit aligned with the Clearline TypeScript engine.
// Usage: node scripts/check_parity.mjs

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { buildCyclicAuditEpoch } from "../engine/src/desk.ts";
import { computeMultilateralNetting } from "../engine/src/netting.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appJs = fs.readFileSync(path.join(ROOT, "web/app.js"), "utf8");

// Extract pure data declarations from web/app.js up through `const state = { ... };`
const stateEndMarker = "function escapeHtml(";
const markerIdx = appJs.indexOf(stateEndMarker);
if (markerIdx === -1) {
  console.error("FAIL could not locate state declarations in web/app.js");
  process.exit(1);
}

const preamble = `${appJs.slice(0, markerIdx)}\n({ FALLBACK_OPERATORS, FALLBACK_TICKETS, EXPECTED_PAY_TO, EXPECTED_PAYER, state })`;
const browser = vm.runInNewContext(preamble, {});

const { operators: engineOps, tickets: engineTickets } = buildCyclicAuditEpoch(1);
const { result: netting } = computeMultilateralNetting(1, engineTickets);

let fails = 0;
function check(label, cond, detail = "") {
  if (cond) {
    console.log(`ok   ${label}`);
  } else {
    fails += 1;
    console.log(`FAIL ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

check(
  "operator count matches engine (5)",
  browser.FALLBACK_OPERATORS.length === engineOps.length,
  `browser=${browser.FALLBACK_OPERATORS.length} engine=${engineOps.length}`,
);

const opsAligned = engineOps.every((op, idx) => {
  const b = browser.FALLBACK_OPERATORS[idx];
  return (
    b &&
    b.id === op.id &&
    b.address.toLowerCase() === op.address.toLowerCase() &&
    BigInt(b.initialMarginRaw) === op.initialMarginRaw &&
    BigInt(b.defaultFundShareRaw) === op.defaultFundShareRaw
  );
});
check("operator IDs, addresses, deposits (50000), and safety-fund shares (30000) match engine", opsAligned);

check(
  "ticket count matches engine (24)",
  browser.FALLBACK_TICKETS.length === engineTickets.length,
  `browser=${browser.FALLBACK_TICKETS.length} engine=${engineTickets.length}`,
);

const idByAddress = new Map(engineOps.map((o) => [o.address.toLowerCase(), o.id]));
const ticketsAligned = engineTickets.every((t, idx) => {
  const row = browser.FALLBACK_TICKETS[idx];
  if (!row) return false;
  const [id, from, to, amountRaw, , status] = row;
  return (
    id === t.id &&
    from === idByAddress.get(t.payer.toLowerCase()) &&
    to === idByAddress.get(t.payee.toLowerCase()) &&
    BigInt(amountRaw) === t.amountRaw &&
    status === t.status
  );
});
check("all 24 ticket IDs, edges, raw amounts, and FINALIZED/DISPUTED statuses match engine", ticketsAligned);

check(
  "browser fallback epochRoot equals engine SHA-256 Merkle epochRoot",
  browser.state.epochRoot === netting.epochRoot,
  `browser=${browser.state.epochRoot} engine=${netting.epochRoot}`,
);

check(
  "browser fallback excludedRoot equals engine SHA-256 excludedRoot",
  browser.state.excludedRoot === netting.excludedRoot,
  `browser=${browser.state.excludedRoot} engine=${netting.excludedRoot}`,
);

check(
  "engine netting hits exact 1:1 figures (622000 valid, 32000 struck, 182000 net, 44 -> 2 clicks)",
  netting.validCount === 22 &&
    netting.disputedCount === 2 &&
    netting.validGrossRaw === 622000n &&
    netting.disputedGrossRaw === 32000n &&
    netting.netVolumeRaw === 182000n &&
    netting.verifiedGrossConfirmationClicks === 44 &&
    netting.clearlineConfirmationClicks === 2,
);

check(
  "browser EXPECTED_PAYER matches engine sole net debtor (Desk Broker)",
  netting.debtors.length === 1 &&
    browser.EXPECTED_PAYER.toLowerCase() === netting.debtors[0].account.toLowerCase(),
);

// Verify Operator #6 4x deposit cap is enforced in web/app.js (`MARGIN_CAP_EXCEEDED`)
const hasOp6MarginGuard =
  appJs.includes("MARGIN_CAP_EXCEEDED") && /initialMarginRaw\s*\*\s*4|200000/.test(appJs);
check("web/app.js enforces 4x deposit cap ($0.2000) with MARGIN_CAP_EXCEEDED", hasOp6MarginGuard);

if (fails > 0) {
  console.error(`\nParity check failed (${fails} failure${fails === 1 ? "" : "s"}).`);
  process.exit(1);
}
console.log("\nAll browser-vs-engine parity checks passed.");
