import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";
import { TUSD8_ADDRESS, EXPLORER } from "./constants";

/**
 * End-to-end evidence flow on QDay Aevum testnet. Produces the transaction
 * hashes judges can verify:
 *
 *   Flow A (funded):  create session -> two gasless EIP-3009 payments via a
 *                     relayer -> goal reached -> organizer withdraws.
 *   Flow B (failed):  create session -> two of three shares paid ->
 *                     organizer grants the agent a capped session key ->
 *                     deadline passes -> agent batch-refunds both payers.
 *
 * Wallets come from .env (scripts/gen-wallets.ts). Only the deployer needs
 * faucet funds (1 tQDAY + 5 tUSD8): this script redistributes 1.1 tUSD8 to
 * each payer and a little tQDAY to the relayer and agent. Payers never need
 * tQDAY for the gasless path.
 */

const GAS = { gasPrice: ethers.parseUnits("1", "gwei") };
const SHARE = 1_000_000n; // 1 tUSD8

const RECEIVE_TYPES = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

function wallet(role: string) {
  const key = process.env[`${role}_PRIVATE_KEY`];
  if (!key) throw new Error(`${role}_PRIVATE_KEY missing in .env. Run scripts/gen-wallets.ts first.`);
  return new ethers.Wallet(key, ethers.provider);
}

async function signAndRelay(
  warikan: ethers.Contract,
  payer: ethers.Wallet,
  relayer: ethers.Wallet,
  sessionId: bigint
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const message = {
    from: payer.address,
    to: await warikan.getAddress(),
    value: SHARE,
    validAfter: now - 60,
    validBefore: now + 1800,
    nonce: await warikan.authorizationNonce(sessionId, payer.address),
  };
  const signature = await payer.signTypedData(
    { name: "tUSD8", version: "2", chainId: 44005, verifyingContract: TUSD8_ADDRESS },
    RECEIVE_TYPES,
    message
  );
  const { v, r, s } = ethers.Signature.from(signature);
  const tx = await warikan
    .connect(relayer)
    .payWithAuthorization(sessionId, message.from, message.value, message.validAfter, message.validBefore, message.nonce, v, r, s, GAS);
  const receipt = await tx.wait();
  return receipt.hash;
}

async function createSession(warikan: ethers.Contract, organizer: ethers.Wallet, goal: bigint, deadline: number, title: string) {
  const tx = await warikan.connect(organizer).createSession(goal, SHARE, deadline, title, GAS);
  const receipt = await tx.wait();
  for (const log of receipt.logs) {
    try {
      const parsed = warikan.interface.parseLog(log);
      if (parsed?.name === "SessionCreated") return { sessionId: parsed.args.sessionId as bigint, txHash: receipt.hash as string };
    } catch {
      // not our event
    }
  }
  throw new Error("SessionCreated event not found");
}

async function waitUntil(timestamp: number) {
  for (;;) {
    const block = await ethers.provider.getBlock("latest");
    if (block && block.timestamp >= timestamp) return;
    console.log(`  waiting for deadline... chain time ${block?.timestamp}, target ${timestamp}`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

async function main() {
  const deployment = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", "aevum.json"), "utf8"));
  const organizer = wallet("DEPLOYER");
  const relayer = wallet("RELAYER");
  const agent = wallet("AGENT");
  const payer1 = wallet("PAYER1");
  const payer2 = wallet("PAYER2");

  const warikan = await ethers.getContractAt("Warikan", deployment.warikan);
  const token = new ethers.Contract(
    TUSD8_ADDRESS,
    ["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"],
    organizer
  );

  const evidence: Record<string, unknown> = {
    warikan: deployment.warikan,
    warikanExplorer: `${EXPLORER}/address/${deployment.warikan}`,
    token: TUSD8_ADDRESS,
    flows: {},
  };
  const flows = evidence.flows as Record<string, Record<string, string>>;

  console.log("Funding payers, relayer and agent from the deployer...");
  for (const payer of [payer1, payer2]) {
    const tx = await token.transfer(payer.address, 1_100_000n, GAS);
    await tx.wait();
  }
  for (const gasWallet of [relayer, agent]) {
    const tx = await organizer.sendTransaction({ to: gasWallet.address, value: ethers.parseEther("0.05"), ...GAS });
    await tx.wait();
  }

  // ---- Flow A: funded -> withdraw --------------------------------------
  console.log("\nFlow A: funded session, organizer withdraws");
  const nowA = Math.floor(Date.now() / 1000);
  const a = await createSession(warikan, organizer, 2n * SHARE, nowA + 3600, "Demo A: team dinner");
  console.log(`  session ${a.sessionId} created: ${EXPLORER}/tx/${a.txHash}`);
  const aPay1 = await signAndRelay(warikan, payer1, relayer, a.sessionId);
  console.log(`  payer1 gasless payment: ${EXPLORER}/tx/${aPay1}`);
  const aPay2 = await signAndRelay(warikan, payer2, relayer, a.sessionId);
  console.log(`  payer2 gasless payment: ${EXPLORER}/tx/${aPay2}`);
  const progressA = await warikan.getProgress(a.sessionId);
  console.log(`  progress: collected=${progressA.collected} funded=${progressA.funded}`);
  const withdrawTx = await warikan.connect(organizer).withdraw(a.sessionId, GAS);
  const withdrawReceipt = await withdrawTx.wait();
  console.log(`  organizer withdraw: ${EXPLORER}/tx/${withdrawReceipt.hash}`);
  flows.funded = {
    createSession: a.txHash,
    payer1GaslessPayment: aPay1,
    payer2GaslessPayment: aPay2,
    withdraw: withdrawReceipt.hash,
  };

  // ---- Flow B: failed -> agent batch refund ----------------------------
  console.log("\nFlow B: failed session, agent refunds under a capped session key");
  // Top the payers back up after flow A spent their shares.
  for (const payer of [payer1, payer2]) {
    const tx = await token.transfer(payer.address, 1_100_000n, GAS);
    await tx.wait();
  }
  const nowB = Math.floor(Date.now() / 1000);
  const deadlineB = nowB + 120;
  const b = await createSession(warikan, organizer, 3n * SHARE, deadlineB, "Demo B: trip deposit");
  console.log(`  session ${b.sessionId} created (goal 3 shares, deadline in 120s): ${EXPLORER}/tx/${b.txHash}`);
  const bPay1 = await signAndRelay(warikan, payer1, relayer, b.sessionId);
  console.log(`  payer1 gasless payment: ${EXPLORER}/tx/${bPay1}`);
  const bPay2 = await signAndRelay(warikan, payer2, relayer, b.sessionId);
  console.log(`  payer2 gasless payment: ${EXPLORER}/tx/${bPay2}`);
  const grantTx = await warikan.connect(organizer).grantAgentKey(b.sessionId, agent.address, 2n * SHARE, nowB + 3600, GAS);
  const grantReceipt = await grantTx.wait();
  console.log(`  agent key granted (cap 2 tUSD8, 1h): ${EXPLORER}/tx/${grantReceipt.hash}`);

  await waitUntil(deadlineB + 1);
  const payer1Before = await token.balanceOf(payer1.address);
  const batchTx = await warikan.connect(agent).agentRefundBatch(b.sessionId, [payer1.address, payer2.address], GAS);
  const batchReceipt = await batchTx.wait();
  console.log(`  agent batch refund: ${EXPLORER}/tx/${batchReceipt.hash}`);
  const payer1After = await token.balanceOf(payer1.address);
  console.log(`  payer1 balance restored by ${ethers.formatUnits(payer1After - payer1Before, 6)} tUSD8`);
  flows.failed = {
    createSession: b.txHash,
    payer1GaslessPayment: bPay1,
    payer2GaslessPayment: bPay2,
    grantAgentKey: grantReceipt.hash,
    agentBatchRefund: batchReceipt.hash,
  };

  const outPath = path.join(__dirname, "..", "deployments", "demo-evidence.json");
  fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2) + "\n");
  console.log(`\nEvidence saved to deployments/demo-evidence.json`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
