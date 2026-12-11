import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";
import { TUSD8_ADDRESS, EXPLORER } from "./constants";

/**
 * Deploy Warikan to QDay Aevum testnet against the real tUSD8.
 * Requires the deployer wallet (DEPLOYER_PRIVATE_KEY in .env) to hold tQDAY
 * from the faucet. Sends a legacy (type 0) transaction, matching what
 * QDay's own tooling uses.
 */
async function main() {
  const [deployer] = await ethers.getSigners();
  if (!deployer) {
    throw new Error("No deployer account. Run scripts/gen-wallets.ts and fund the deployer from the faucet.");
  }

  const balance = await ethers.provider.getBalance(deployer.address);
  console.log(`Deployer: ${deployer.address}`);
  console.log(`Balance:  ${ethers.formatEther(balance)} tQDAY`);
  if (balance === 0n) {
    throw new Error(
      "Deployer has no tQDAY. Fund it via the Discord faucet (/faucet <address>) or https://faucet.qday.info, then re-run."
    );
  }

  const factory = await ethers.getContractFactory("Warikan");
  const warikan = await factory.deploy(TUSD8_ADDRESS, {
    gasPrice: ethers.parseUnits("1", "gwei"),
  });
  const deployTx = warikan.deploymentTransaction();
  await warikan.waitForDeployment();

  const address = await warikan.getAddress();
  const receipt = deployTx ? await deployTx.wait() : null;
  console.log(`Warikan deployed: ${address}`);
  console.log(`Explorer:         ${EXPLORER}/address/${address}`);
  console.log(`Deploy tx:        ${deployTx?.hash}`);
  console.log(`Deploy block:     ${receipt?.blockNumber}`);

  const deploymentsDir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(deploymentsDir, { recursive: true });
  const record = {
    network: "aevum-testnet",
    chainId: 44005,
    warikan: address,
    token: TUSD8_ADDRESS,
    deployer: deployer.address,
    deployTxHash: deployTx?.hash,
    deployBlock: receipt?.blockNumber,
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(deploymentsDir, "aevum.json"), JSON.stringify(record, null, 2) + "\n");
  console.log("Saved deployments/aevum.json");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
