import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { createPublicClient, createWalletClient, http, parseEventLogs, parseSignature } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { OPERATOR_IDS, setupMembersAndOpenEpoch } from "../src/openEpochRunner.ts";
import { pollHspPayment, recordedHspFinality } from "../src/hspPolling.ts";
import { buildMockPreparePaymentReply } from "../src/hspClient.ts";
import { collectClaims, reconcileCreditorDeltas, signHspEip712Payload } from "../src/settleRunner.ts";

const [port, accountsFile] = process.argv.slice(2);
assert.match(port, /^\d+$/);
const rpcUrl = `http://127.0.0.1:${port}`;
const transport = http(rpcUrl);
const chain = createPublicClient({ chain: foundry, transport, cacheTime: 0, pollingInterval: 50 });
assert.equal(await chain.getChainId(), 31337);
const keys = JSON.parse(readFileSync(accountsFile, "utf8")).private_keys;
const account = privateKeyToAccount(keys[0]);
const wallet = createWalletClient({ account, chain: foundry, transport });
const operatorKeys = Object.fromEntries(OPERATOR_IDS.map((role, i) => [role, keys[i + 1]]));
const operators = Object.entries(operatorKeys).map(([role, key]) => ({ role, address: privateKeyToAccount(key).address }));

function readJson(relativePath) {
  return JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8"));
}
function artifact(name) {
  return readJson(`../../contracts/out/${name}.sol/${name}.json`);
}
async function mined(hash) {
  const receipt = await chain.waitForTransactionReceipt({ hash, timeout: 15000 });
  assert.equal(receipt.status, "success", hash);
  return receipt;
}
async function deploy(name, args = []) {
  const { abi, bytecode } = artifact(name);
  const receipt = await mined(await wallet.deployContract({ abi, bytecode: bytecode.object, args }));
  assert.ok(receipt.contractAddress);
  return { abi, address: receipt.contractAddress };
}
const write = async (contract, functionName, args) =>
  mined(await wallet.writeContract({ ...contract, functionName, args }));

console.log("Local recovery replay • epoch #2 incident • disposable Anvil chain 31337");
console.log("HSP replies are replayed. Token transfers and clearinghouse calls execute on this local chain.");
const incident = readJson("../../evidence/settlements/chain11155111-epoch2.json");
const token = await deploy("MockUSDC");
const factory = await deploy("ClearlineReceiverFactory");
const house = await deploy("ClearlineClearinghouse", [token.address, factory.address, account.address]);
for (const operator of operators) await write(token, "mint", [operator.address, 1_000_000n]);
const epoch = await setupMembersAndOpenEpoch({
  rpcUrl, clearinghouse: house.address, coordinatorKey: keys[0], operatorKeys, deadlineSeconds: 21600, assumeYes: true,
});
const [leg] = epoch.debtors;
const authorized = BigInt(incident.hspQaReport.rawAuthorizationAmount);
const creditors = epoch.creditors.map(c => ({ account: c.account, amountRaw: BigInt(c.amountRaw) }));
const net = creditors.reduce((sum, c) => sum + c.amountRaw, 0n);
assert.equal(net, BigInt(leg.amountRaw));
assert.equal(net, 182000n);
assert.equal(authorized, 182037n);
const desk = createWalletClient({ account: privateKeyToAccount(operatorKeys.desk), chain: foundry, transport });
assert.equal(leg.account.toLowerCase(), desk.account.address.toLowerCase());
const quote = buildMockPreparePaymentReply({
  paymentRequestId: "replay-request", payer: leg.account, payTo: leg.payTo,
  chainId: foundry.id, tokenAddress: token.address, tokenTotalRaw: authorized,
});
quote.eip712.domain.name = await chain.readContract({ ...token, functionName: "name" });
const { signature } = await signHspEip712Payload(desk.account, quote.eip712);
const { v, r, s } = parseSignature(signature);
const { validAfter, validBefore, nonce } = quote.eip712.message;
const payment = await write(token, "transferWithAuthorization", [
  leg.account, leg.payTo, authorized, BigInt(validAfter), BigInt(validBefore), nonce, Number(v), r, s,
]);

console.log("\nReplaying the HSP lookup failure with a fast-forwarded clock.");
let elapsed = 0;
let tracking;
const lookups = [];
const observed = incident.hspTracking.observations;
assert.deepEqual(observed.map(o => o.status), ["payment-submitted", "payment-included", "payment-safe"]);
await assert.rejects(pollHspPayment({
  merchantName: "Clearline", paymentRequestId: "replay-request", flowId: "replay-flow", timeoutSeconds: 1800,
  now: () => elapsed, wait: async ms => { elapsed += ms; }, save: state => { tracking = state; },
  log: message => { if (!message.includes("lookup returned")) console.log(message); },
  query: async args => {
    if (elapsed >= 17 * 60_000) {
      const code = elapsed < 27 * 60_000 ? "30001" : "10003";
      if (!lookups.includes(code)) { lookups.push(code); console.log(`Replayed gateway error ${code}`); }
      throw new Error(`gateway code ${code}`);
    }
    const replayTime = Date.parse(observed[0].observedAtIso) + elapsed;
    const row = observed.findLast(item => Date.parse(item.observedAtIso) <= replayTime);
    return { ...args, payment_request_id: "replay-request", flow_id: "replay-flow", status: row.status,
      attribution_verified: row.attributionVerified, payment: { tx_signature: row.transactionHash && payment.transactionHash } };
  },
}), /finality is pending.*last status=payment-safe.*10003/);
assert.deepEqual(lookups, ["30001", "10003"]);
assert.equal(recordedHspFinality(tracking), undefined);

const read = (contract, functionName, args, blockNumber) => chain.readContract({ ...contract, functionName, args, blockNumber });
const balance = (address, blockNumber) => read(token, "balanceOf", [address], blockNumber);
await chain.request({ method: "anvil_mine", params: ["0x4"] });
const finalized = await chain.getBlock({ blockTag: "finalized" });
const receipt = await chain.getTransactionReceipt({ hash: tracking.observations.at(-1).transactionHash });
assert.equal(receipt.status, "success");
assert.ok(finalized.number >= receipt.blockNumber);
assert.equal((await chain.getBlock({ blockNumber: receipt.blockNumber })).hash, receipt.blockHash);
const receiver = await read(house, "predictDebtorReceiver", [BigInt(epoch.epochId), leg.account], finalized.number);
assert.equal(receiver, leg.payTo);
const transferLogs = r => parseEventLogs({ abi: token.abi, eventName: "Transfer",
  logs: r.logs.filter(log => log.address.toLowerCase() === token.address.toLowerCase()) });
assert.ok(transferLogs(receipt).some(({ args }) =>
  args.from === desk.account.address && args.to === receiver && args.value === authorized));
assert.equal(await balance(receiver, finalized.number), authorized);
console.log(`Verified local finalized block ${finalized.number}, transfer ${receipt.transactionHash}, and receiver balance ${authorized} raw.`);
console.log("HSP final status unavailable. Recovery will sweep the existing transfer and pay four creditors.");
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
process.stdout.write("Type YES to approve local recovery: ");
let approved = false;
for await (const answer of input) { approved = answer.trim() === "YES"; break; }
input.close();
if (!approved) {
  assert.equal(await balance(receiver), authorized);
  console.log("\nRecovery declined. Funds remain in the local receiver. Ending replay.");
} else {
  const epochId = BigInt(epoch.epochId);
  const balances = async () => new Map(await Promise.all(creditors.map(async c =>
    [c.account.toLowerCase(), await balance(c.account)])));
  const before = await balances();
  const bondBefore = await read(house, "initialMargin", [leg.account]);
  await write(house, "sweepDebtor", [epochId, leg.account]);
  await write(house, "settleEpoch", [epochId]);
  const legs = () => read(house, "getEpochCreditors", [epochId]);
  const claim = async creditor => (await write(house, "claimFor", [epochId, creditor])).transactionHash;
  const first = await collectClaims(legs, claim);
  assert.deepEqual(first.claimFailures, []);
  assert.equal(first.claimTxHashes.length, 4);
  const after = await balances();
  const reconciliation = reconcileCreditorDeltas(creditors, before, after, {
    legs: new Map((await legs()).map(l => [l.creditor.toLowerCase(), l])), claimedThisRun: first.claimedThisRun,
  });
  assert.ok(reconciliation.allMatched);
  for (const row of reconciliation.rows) {
    const operator = operators.find(o => o.address.toLowerCase() === row.account.toLowerCase());
    console.log(`Paid ${operator.role}: ${row.deltaRaw} raw USDC`);
  }
  assert.equal(await read(house, "initialMargin", [leg.account]), bondBefore + authorized - net);
  assert.equal(await balance(receiver), 0n);
  const retry = await collectClaims(legs, claim);
  assert.deepEqual(retry.claimTxHashes, []);
  assert.deepEqual(retry.claimFailures, []);
  for (const c of creditors) {
    await assert.rejects(chain.simulateContract({ ...house, account, functionName: "claimFor", args: [epochId, c.account] }),
      error => error.cause?.data?.errorName === "NothingToClaim");
  }
  assert.deepEqual(await balances(), after);
  console.log("4/4 payouts reconciled. Deposit credited 37 raw. Retry issued zero transfers; all four duplicate claims reverted in simulation.");
}
