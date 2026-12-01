import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function read(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function countMatches(text: string, regex: RegExp): number {
  return [...text.matchAll(regex)].length;
}

test("doc counts across README, AGENTS, and web/index.html match actual tests and artifacts", () => {
  const clearlineTestsSrc = read("engine/src/__tests__/clearline.test.ts");
  const docTestsSrc = read("engine/src/__tests__/docCounts.test.ts");
  const unitContractSrc = read("contracts/test/ClearlineClearinghouse.t.sol");
  const invContractSrc = read("contracts/test/ClearlineInvariant.t.sol");
  const forkContractSrc = read("contracts/test/ClearlineMainnetFork.t.sol");

  const protocolEngineTests = countMatches(clearlineTestsSrc, /^\s*test\(/gm);
  const docGuardTests = countMatches(docTestsSrc, /^\s*test\(/gm);
  const totalEngineTests = protocolEngineTests + docGuardTests;

  const foundryUnitFuzzTests = countMatches(unitContractSrc, /^\s*function\s+test[A-Za-z0-9_]*\s*\(/gm);
  const foundryInvariants = countMatches(invContractSrc, /^\s*function\s+invariant_[A-Za-z0-9_]*\s*\(/gm);
  const foundryForkTests = countMatches(forkContractSrc, /^\s*function\s+test[A-Za-z0-9_]*\s*\(/gm);
  const foundryOfflineTotal = foundryUnitFuzzTests + foundryInvariants;
  const foundryTotal = foundryOfflineTotal + foundryForkTests;

  assert.equal(protocolEngineTests, 18, "Expected 18 protocol tests in clearline.test.ts");
  assert.equal(totalEngineTests, 20, "Expected 20 total engine tests (18 protocol + 2 doc guards)");
  assert.equal(foundryUnitFuzzTests, 17, "Expected 17 unit/fuzz tests in ClearlineClearinghouse.t.sol");
  assert.equal(foundryInvariants, 6, "Expected 6 invariants in ClearlineInvariant.t.sol");
  assert.equal(foundryForkTests, 2, "Expected 2 fork tests in ClearlineMainnetFork.t.sol");

  const docs: Array<[string, string]> = [
    ["README.md", read("README.md")],
    ["AGENTS.md", read("AGENTS.md")],
    ["web/index.html", read("web/index.html")],
    ["docs/architecture.svg", read("docs/architecture.svg")],
    ["scripts/review.sh", read("scripts/review.sh")],
  ];

  // Guard against known stale figures or dropped rival-comparison copy creeping back in
  const forbiddenPatterns: Array<[RegExp, string]> = [
    [/Other Track 2 entries/i, "stale rival comparison copy"],
    [/\b9 unit\b/i, `stale Foundry unit test count (should be ${foundryUnitFuzzTests})`],
    [/\b10 tests\b/i, `stale Foundry unit/fuzz test count (should be ${foundryUnitFuzzTests} tests)`],
    [/\b5 stateful\b/i, "stale Foundry invariant count (should be 6)"],
    [/20,480/, "stale invariant call count (should be 24,576)"],
    [/tests \(8\/8\)/i, `stale engine test count (should be ${totalEngineTests}/${totalEngineTests})`],
    [/Pay Every Call \(24\)/, "stale 24-call label (verified UI label is 22)"],
    [/\b11\s*\/\s*11\b/, "stale 11/11 engine test count"],
    [/\b(?:12\s*\/\s*12|14\s*\/\s*14|19\s*\/\s*19)\b/, "stale engine test count"],
    [/\b14 ENGINE TESTS\b/i, `stale architecture.svg engine test count (should be ${totalEngineTests} ENGINE TESTS)`],
  ];

  for (const [name, content] of docs) {
    for (const [re, reason] of forbiddenPatterns) {
      assert.equal(re.test(content), false, `${name} contains ${reason} (${re})`);
    }
  }

  // Assert current accurate figures are present in README.md, AGENTS.md, web/index.html, architecture.svg, and review.sh
  const readme = read("README.md");
  const judgeGuide = read("AGENTS.md");
  const indexHtml = read("web/index.html");
  const archSvg = read("docs/architecture.svg");
  const reviewSh = read("scripts/review.sh");
  assert.ok(readme.includes(`badge/Engine-${totalEngineTests}%2F${totalEngineTests}%20`), "README engine badge must match the engine suite");
  assert.ok(readme.includes(`badge/Foundry-${foundryTotal}%2F${foundryTotal}%20`), "README Foundry badge must include the fork tests");
  assert.ok(judgeGuide.includes(`**${foundryOfflineTotal}/${foundryOfflineTotal}** offline tests`), "AGENTS must state the offline Foundry count");
  assert.match(readme, new RegExp(`\\b${totalEngineTests}/${totalEngineTests}\\b`), "README must state exact engine test count");
  assert.match(readme, new RegExp(`\\b${foundryUnitFuzzTests}/${foundryUnitFuzzTests}\\b`), "README must state exact Foundry unit/fuzz count");
  assert.match(readme, new RegExp(`\\b${foundryInvariants}/${foundryInvariants}\\b`), "README must state exact Foundry invariant count");
  assert.match(readme, new RegExp(`\\b${foundryForkTests}/${foundryForkTests}\\b`), "README must state exact Mainnet fork count");
  assert.match(readme, /24,576/, "README must state 24,576 stateful invariant calls");
  assert.match(indexHtml, new RegExp(`${foundryTotal}\\s*/\\s*${foundryTotal}`), "web/index.html must state exact Foundry pass count");
  assert.match(indexHtml, new RegExp(`\\b${foundryUnitFuzzTests} tests\\b`), "web/index.html must state exact Foundry unit/fuzz test count");
  assert.match(indexHtml, new RegExp(`${totalEngineTests}\\s*/\\s*${totalEngineTests}`), "web/index.html must state exact engine pass count");
  assert.match(archSvg, new RegExp(`\\b${totalEngineTests} ENGINE TESTS\\b`), "docs/architecture.svg must state exact engine test count");
  assert.match(reviewSh, new RegExp(`\\(${totalEngineTests}/${totalEngineTests}\\)`), "scripts/review.sh must state exact engine test count");
});

test("every RefusalCode in types.ts and core Solidity custom error is documented in docs/REFUSALS.md", () => {
  const typesSrc = read("engine/src/types.ts");
  const refusalsDoc = read("docs/REFUSALS.md");

  const unionBlock = typesSrc.match(/export type RefusalCode =([\s\S]*?);/);
  assert.ok(unionBlock, "Could not locate RefusalCode union in engine/src/types.ts");
  const codes = [...unionBlock[1].matchAll(/"([A-Z0-9_]+)"/g)].map((m) => m[1]);
  assert.ok(codes.length >= 14, `Expected >= 14 refusal codes, found ${codes.length}`);

  const missingCodes = codes.filter((code) => !refusalsDoc.includes(code));
  assert.deepEqual(missingCodes, [], `Refusal codes missing from docs/REFUSALS.md: ${missingCodes.join(", ")}`);

  const coreSolidityErrors = [
    "MarginCapExceeded",
    "Cover1CapExceeded",
    "CounterpartyNotAllowed",
    "DefaultFundLockedWhileEpochsOpen",
    "MemberHasOpenEpochs",
    "MemberIsFrozen",
    "ConservationViolated",
    "UnsortedOrDuplicateAccount",
    "InsufficientHSPDeposit",
    "DeadlineNotReached",
    "EpochNotReady",
    "EpochAlreadySettled",
    "ParticipantSignatureMissing",
    "SignatureCountMismatch",
    "NothingToClaim",
    "CreditorNotFound",
    "DebtorLegNotSettled",
    "UnexpectedTransferAmount",
    "TokenHasNoCode",
  ];
  const missingErrors = coreSolidityErrors.filter((err) => !refusalsDoc.includes(err));
  assert.deepEqual(missingErrors, [], `Solidity errors missing from docs/REFUSALS.md: ${missingErrors.join(", ")}`);
});
