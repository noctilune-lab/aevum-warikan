import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * Local end-to-end verification against `pnpm node:local` + `pnpm deploy:local`.
 *
 *   Flow A (funded):  create -> gasless payment (via the web relayer API when
 *                     the dev server is up) -> standard payment -> goal
 *                     reached -> organizer withdraws -> double-withdraw reverts.
 *   Flow B (missed):  create -> two gasless payments -> agent key with a cap
 *                     too small for both refunds -> deadline passes -> agent
 *                     refunds exactly one (cap enforced) -> organizer re-grants
 *                     a bigger cap -> agent refunds the rest.
 *   Negatives:        double payment reverts; a signature bound to session A
 *                     is rejected by session B.
 *
 * Evidence (tx hashes, which path each step took) lands in
 * deployments/e2e-local-evidence.json. Exits non-zero if any check fails.
 */

const SHARE = 10_000_000n; // 10 tUSD8 (6 decimals)
const WEB = process.env.WEB_URL ?? "http://127.0.0.1:3000";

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

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

async function latestTimestamp(): Promise<number> {
  const block = await ethers.provider.getBlock("latest");
  if (!block) throw new Error("No block from local chain. Is `pnpm node:local` running?");
  return block.timestamp;
}

async function webReachable(): Promise<boolean> {
  try {
    const res = await fetch(`${WEB}/api/relay?chainId=31337`, { signal: AbortSignal.timeout(3000) });
    const data = (await res.json()) as { enabled?: boolean };
    return Boolean(data.enabled);
  } catch {
    return false;
  }
}

async function main() {
  const deployment = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", "local.json"), "utf8"));
  const [organizer, payer1, payer2, , relayer, agent] = await ethers.getSigners();
  const warikan = await ethers.getContractAt("Warikan", deployment.warikan);
  const token = await ethers.getContractAt("MockUSD8", deployment.token);
  const warikanAddress = deployment.warikan as string;
  const useHttp = await webReachable();
  console.log(`Warikan: ${warikanAddress}`);
  console.log(`Gasless/agent path: ${useHttp ? `HTTP APIs at ${WEB}` : "direct contract calls (web server not reachable)"}\n`);

  const evidence: Record<string, unknown> = { warikan: warikanAddress, token: deployment.token, httpPath: useHttp, flows: {} };
  const flows = evidence.flows as Record<string, Record<string, string>>;

  async function signShare(payer: typeof payer1, sessionId: bigint, nonceOverride?: string) {
    const now = await latestTimestamp();
    const message = {
      from: payer.address,
      to: warikanAddress,
      value: SHARE,
      validAfter: now - 60,
      validBefore: now + 1800,
      nonce: nonceOverride ?? (await warikan.authorizationNonce(sessionId, payer.address)),
    };
    const signature = await payer.signTypedData(
      { name: "tUSD8", version: "2", chainId: 31337, verifyingContract: deployment.token },
      RECEIVE_TYPES,
      message
    );
    return { message, signature };
  }

  async function gaslessPay(payer: typeof payer1, sessionId: bigint): Promise<string> {
    const { message, signature } = await signShare(payer, sessionId);
    if (useHttp) {
      const res = await fetch(`${WEB}/api/relay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chainId: 31337,
          sessionId: sessionId.toString(),
          from: message.from,
          value: message.value.toString(),
          validAfter: message.validAfter.toString(),
          validBefore: message.validBefore.toString(),
          nonce: message.nonce,
          signature,
        }),
      });
      const data = (await res.json()) as { hash?: string; error?: string };
      if (!res.ok || !data.hash) throw new Error(`relay API rejected payment: ${data.error ?? res.status}`);
      // Hardhat 3's ethers provider does not implement waitForTransaction;
      // poll the receipt directly.
      for (let i = 0; i < 50; i++) {
        const receipt = await ethers.provider.send("eth_getTransactionReceipt", [data.hash]);
        if (receipt) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      return data.hash;
    }
    const { v, r, s } = ethers.Signature.from(signature);
    const tx = await warikan
      .connect(relayer)
      .payWithAuthorization(sessionId, message.from, message.value, message.validAfter, message.validBefore, message.nonce, v, r, s);
    return (await tx.wait()).hash;
  }

  async function agentSweep(sessionId: bigint): Promise<{ hash: string; processedCount: bigint; totalAmount: bigint }> {
    if (useHttp) {
      const res = await fetch(`${WEB}/api/agent`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chainId: 31337, sessionId: sessionId.toString() }),
      });
      const data = (await res.json()) as { hash?: string; processedCount?: string; totalAmount?: string; error?: string };
      if (!res.ok || !data.hash) throw new Error(`agent API rejected sweep: ${data.error ?? res.status}`);
      return { hash: data.hash, processedCount: BigInt(data.processedCount ?? "0"), totalAmount: BigInt(data.totalAmount ?? "0") };
    }
    const tx = await warikan.connect(agent).agentRefundBatch(sessionId, [payer1.address, payer2.address]);
    const receipt = await tx.wait();
    for (const log of receipt.logs) {
      try {
        const parsed = warikan.interface.parseLog(log);
        if (parsed?.name === "AgentBatchRefund") {
          return { hash: receipt.hash, processedCount: parsed.args.processedCount, totalAmount: parsed.args.totalAmount };
        }
      } catch {
        // not our event
      }
    }
    throw new Error("AgentBatchRefund event not found");
  }

  async function createSession(goal: bigint, deadline: number, title: string) {
    const tx = await warikan.connect(organizer).createSession(goal, SHARE, deadline, title);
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

  // ---- Flow A: funded -> withdraw --------------------------------------
  console.log("Flow A: funded session, organizer withdraws");
  const nowA = await latestTimestamp();
  const a = await createSession(2n * SHARE, nowA + 3600, "E2E A: funded");
  const aPay1 = await gaslessPay(payer1, a.sessionId);
  check("A: gasless payment lands", (await warikan.hasContributed(a.sessionId, payer1.address)) === true, aPay1);

  // Negative: same payer paying again must revert.
  let doublePayReverted = false;
  try {
    await (await token.connect(payer1).approve(warikanAddress, SHARE)).wait();
    await warikan.connect(payer1).pay(a.sessionId);
  } catch {
    doublePayReverted = true;
  }
  check("A: double payment reverts", doublePayReverted);

  await (await token.connect(payer2).approve(warikanAddress, SHARE)).wait();
  const aPay2Tx = await warikan.connect(payer2).pay(a.sessionId);
  const aPay2 = (await aPay2Tx.wait()).hash;
  const progressA = await warikan.getProgress(a.sessionId);
  check("A: goal reached after standard payment", progressA.funded === true && progressA.collected === 2n * SHARE);

  const organizerBefore = await token.balanceOf(organizer.address);
  const withdrawTx = await warikan.connect(organizer).withdraw(a.sessionId);
  const withdrawHash = (await withdrawTx.wait()).hash;
  const organizerAfter = await token.balanceOf(organizer.address);
  check("A: withdraw moves the goal amount", organizerAfter - organizerBefore === 2n * SHARE, withdrawHash);

  let doubleWithdrawReverted = false;
  try {
    await warikan.connect(organizer).withdraw(a.sessionId);
  } catch {
    doubleWithdrawReverted = true;
  }
  check("A: double withdraw reverts", doubleWithdrawReverted);
  flows.funded = { createSession: a.txHash, gaslessPayment: aPay1, standardPayment: aPay2, withdraw: withdrawHash };

  // ---- Flow B: missed goal -> capped agent refunds ----------------------
  console.log("\nFlow B: missed goal, agent refunds under a capped session key");
  const nowB = await latestTimestamp();
  const deadlineB = nowB + 120;
  const b = await createSession(3n * SHARE, deadlineB, "E2E B: missed");
  const bPay1 = await gaslessPay(payer1, b.sessionId);
  const bPay2 = await gaslessPay(payer2, b.sessionId);
  check("B: two shares collected", (await warikan.getProgress(b.sessionId)).collected === 2n * SHARE);

  // Negative: a signature bound to session A must not pay into session B.
  const cross = await signShare(payer1, a.sessionId);
  const { v, r, s } = ethers.Signature.from(cross.signature);
  let crossReverted = false;
  try {
    await warikan
      .connect(relayer)
      .payWithAuthorization(b.sessionId, cross.message.from, cross.message.value, cross.message.validAfter, cross.message.validBefore, cross.message.nonce, v, r, s);
  } catch {
    crossReverted = true;
  }
  check("B: cross-session signature reverts", crossReverted);

  // Cap covers only ONE of the two pending refunds.
  const grantTx = await warikan.connect(organizer).grantAgentKey(b.sessionId, agent.address, SHARE, nowB + 3600);
  const grantHash = (await grantTx.wait()).hash;

  await ethers.provider.send("evm_increaseTime", [180]);
  await ethers.provider.send("evm_mine", []);
  const progressB = await warikan.getProgress(b.sessionId);
  check("B: refunds open after deadline", progressB.refundsOpen === true);

  const payer1Before = await token.balanceOf(payer1.address);
  const payer2Before = await token.balanceOf(payer2.address);
  const sweep1 = await agentSweep(b.sessionId);
  check("B: capped sweep refunds exactly one share", sweep1.processedCount === 1n && sweep1.totalAmount === SHARE, sweep1.hash);
  const refundedCount =
    ((await warikan.refunded(b.sessionId, payer1.address)) ? 1 : 0) + ((await warikan.refunded(b.sessionId, payer2.address)) ? 1 : 0);
  check("B: exactly one payer refunded so far", refundedCount === 1);
  const keyAfter1 = await warikan.getAgentKey(b.sessionId, agent.address);
  check("B: key cap fully used", keyAfter1.refundedTotal === SHARE && keyAfter1.refundCap === SHARE);

  // Organizer re-grants a bigger cap; the agent finishes the job.
  const regrantTx = await warikan.connect(organizer).grantAgentKey(b.sessionId, agent.address, 3n * SHARE, (await latestTimestamp()) + 3600);
  const regrantHash = (await regrantTx.wait()).hash;
  const sweep2 = await agentSweep(b.sessionId);
  check("B: second sweep refunds the remaining share", sweep2.processedCount === 1n && sweep2.totalAmount === SHARE, sweep2.hash);
  const payer1After = await token.balanceOf(payer1.address);
  const payer2After = await token.balanceOf(payer2.address);
  check(
    "B: both payers made whole",
    payer1After - payer1Before + (payer2After - payer2Before) === 2n * SHARE,
    `payer1 +${ethers.formatUnits(payer1After - payer1Before, 6)}, payer2 +${ethers.formatUnits(payer2After - payer2Before, 6)}`
  );
  flows.missed = {
    createSession: b.txHash,
    gaslessPayment1: bPay1,
    gaslessPayment2: bPay2,
    grantAgentKeyCapped: grantHash,
    agentSweepCapped: sweep1.hash,
    regrantAgentKey: regrantHash,
    agentSweepFinal: sweep2.hash,
  };

  const outPath = path.join(__dirname, "..", "deployments", "e2e-local-evidence.json");
  fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2) + "\n");
  console.log(`\nEvidence saved to deployments/e2e-local-evidence.json`);
  console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
