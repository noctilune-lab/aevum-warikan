import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * Local deployment for development, demos and screenshots.
 *
 * Deploys MockUSD8 + Warikan to the local Hardhat chain (`pnpm node:local`),
 * funds the demo accounts, seeds three collections in different states
 * (collecting / funded / refunding with an agent key), and writes
 * web/.env.local so `pnpm dev` works immediately.
 *
 * Accounts (Hardhat defaults, public test keys — local only):
 *   0 organizer · 1–3 payers · 4 relayer · 5 agent
 */

const SHARE = 10_000_000n; // 10 tUSD8 (6 decimals)
const HARDHAT_MNEMONIC = "test test test test test test test test test test test junk";

function hardhatKey(index: number): string {
  const wallet = ethers.HDNodeWallet.fromMnemonic(ethers.Mnemonic.fromPhrase(HARDHAT_MNEMONIC), `m/44'/60'/0'/0/${index}`);
  return wallet.privateKey;
}

async function latestTimestamp(): Promise<number> {
  const block = await ethers.provider.getBlock("latest");
  if (!block) throw new Error("No block from local chain. Is `pnpm node:local` running?");
  return block.timestamp;
}

async function signAndRelay(
  warikan: ethers.Contract,
  tokenAddress: string,
  payer: ethers.Signer & { address: string },
  relayer: ethers.Signer,
  sessionId: bigint
) {
  const now = await latestTimestamp();
  const message = {
    from: payer.address,
    to: await warikan.getAddress(),
    value: SHARE,
    validAfter: now - 60,
    validBefore: now + 1800,
    nonce: await warikan.authorizationNonce(sessionId, payer.address),
  };
  const signature = await (payer as ethers.HDNodeWallet).signTypedData(
    { name: "tUSD8", version: "2", chainId: 31337, verifyingContract: tokenAddress },
    {
      ReceiveWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    message
  );
  const { v, r, s } = ethers.Signature.from(signature);
  const tx = await warikan
    .connect(relayer)
    .payWithAuthorization(sessionId, message.from, message.value, message.validAfter, message.validBefore, message.nonce, v, r, s);
  await tx.wait();
}

async function createSession(warikan: ethers.Contract, organizer: ethers.Signer, goal: bigint, deadline: number, title: string) {
  const tx = await warikan.connect(organizer).createSession(goal, SHARE, deadline, title);
  const receipt = await tx.wait();
  for (const log of receipt.logs) {
    try {
      const parsed = warikan.interface.parseLog(log);
      if (parsed?.name === "SessionCreated") return parsed.args.sessionId as bigint;
    } catch {
      // not our event
    }
  }
  throw new Error("SessionCreated event not found");
}

async function main() {
  const network = await ethers.provider.getNetwork();
  if (network.chainId !== 31337n) {
    throw new Error(`deploy-local targets the local chain (31337), got ${network.chainId}. Run with --network localhost.`);
  }
  const signers = await ethers.getSigners();
  const [organizer, payer1, payer2, payer3, relayer, agent] = signers;
  console.log(`Organizer: ${organizer.address}`);
  console.log(`Relayer:   ${relayer.address}`);
  console.log(`Agent:     ${agent.address}`);

  const tokenFactory = await ethers.getContractFactory("MockUSD8");
  const token = await tokenFactory.deploy();
  await token.waitForDeployment();
  const tokenAddress = await token.getAddress();

  const warikanFactory = await ethers.getContractFactory("Warikan");
  const warikan = await warikanFactory.deploy(tokenAddress);
  const deployTx = warikan.deploymentTransaction();
  await warikan.waitForDeployment();
  const warikanAddress = await warikan.getAddress();
  const receipt = deployTx ? await deployTx.wait() : null;
  const deployBlock = receipt?.blockNumber ?? 0;
  console.log(`MockUSD8:  ${tokenAddress}`);
  console.log(`Warikan:   ${warikanAddress} (block ${deployBlock})`);

  for (const payer of [payer1, payer2, payer3, organizer]) {
    await (await token.mint(payer.address, 100_000_000n)).wait();
  }

  // ---- Seed: three collections in three states --------------------------
  const now = await latestTimestamp();

  // 0: collecting, 2 of 3 paid (one gasless, one standard)
  const s0 = await createSession(warikan, organizer, 3n * SHARE, now + 2 * 24 * 3600, "Team dinner at Izakaya");
  await signAndRelay(warikan, tokenAddress, payer1 as never, relayer, s0);
  await (await token.connect(payer2).approve(warikanAddress, SHARE)).wait();
  await (await warikan.connect(payer2).pay(s0)).wait();
  console.log(`Seeded session ${s0}: collecting (2/3 paid)`);

  // 1: funded, waiting for the organizer to withdraw
  const s1 = await createSession(warikan, organizer, 2n * SHARE, now + 24 * 3600, "Office coffee fund");
  await signAndRelay(warikan, tokenAddress, payer1 as never, relayer, s1);
  await signAndRelay(warikan, tokenAddress, payer2 as never, relayer, s1);
  console.log(`Seeded session ${s1}: funded (2/2 paid)`);

  // 2: missed goal -> refunds open, agent key granted, refunds pending
  const s2 = await createSession(warikan, organizer, 3n * SHARE, now + 120, "Weekend trip deposit");
  await signAndRelay(warikan, tokenAddress, payer1 as never, relayer, s2);
  await signAndRelay(warikan, tokenAddress, payer3 as never, relayer, s2);
  await (await warikan.connect(organizer).grantAgentKey(s2, agent.address, 3n * SHARE, now + 7 * 24 * 3600)).wait();
  await ethers.provider.send("evm_increaseTime", [3600]);
  await ethers.provider.send("evm_mine", []);
  console.log(`Seeded session ${s2}: refunding (2 paid, agent key granted, refunds pending)`);

  // ---- Records + web env -------------------------------------------------
  const deploymentsDir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(deploymentsDir, { recursive: true });
  const record = {
    network: "localhost",
    chainId: 31337,
    warikan: warikanAddress,
    token: tokenAddress,
    deployer: organizer.address,
    deployTxHash: deployTx?.hash,
    deployBlock,
    deployedAt: new Date().toISOString(),
    accounts: {
      organizer: organizer.address,
      payer1: payer1.address,
      payer2: payer2.address,
      payer3: payer3.address,
      relayer: relayer.address,
      agent: agent.address,
    },
    seededSessions: { collecting: s0.toString(), funded: s1.toString(), refunding: s2.toString() },
  };
  fs.writeFileSync(path.join(deploymentsDir, "local.json"), JSON.stringify(record, null, 2) + "\n");
  console.log("Saved deployments/local.json");

  const envLocal = [
    "# Written by scripts/deploy-local.ts — local demo only, never commit.",
    "NEXT_PUBLIC_NETWORKS=local,aevum",
    `NEXT_PUBLIC_WARIKAN_LOCAL=${warikanAddress}`,
    "NEXT_PUBLIC_WARIKAN_AEVUM=",
    `NEXT_PUBLIC_MOCK_WALLET=${payer3.address}`,
    `RELAYER_PRIVATE_KEY=${hardhatKey(4)}`,
    `AGENT_PRIVATE_KEY=${hardhatKey(5)}`,
    "",
  ].join("\n");
  fs.writeFileSync(path.join(__dirname, "..", "web", ".env.local"), envLocal);
  console.log("Wrote web/.env.local (local networks, relayer + agent test keys, mock wallet = payer3)");
  console.log("\nNext: pnpm dev  →  http://localhost:3000");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
