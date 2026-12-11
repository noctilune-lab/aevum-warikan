import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";

/**
 * Generate fresh testnet-only wallets and store them in .env (gitignored).
 * Prints addresses only; private keys never leave the .env file.
 * Refuses to overwrite an existing .env.
 */
async function main() {
  const envPath = path.join(__dirname, "..", ".env");
  if (fs.existsSync(envPath)) {
    console.log(".env already exists; refusing to overwrite. Delete it manually to regenerate.");
    return;
  }

  const roles = ["DEPLOYER", "RELAYER", "AGENT", "PAYER1", "PAYER2"] as const;
  const lines: string[] = [
    "# QDay Aevum TESTNET ONLY wallets. Generated for the Aevum Builder Challenge.",
    "# These hold test tokens with no value. Never reuse them anywhere else.",
  ];

  for (const role of roles) {
    const wallet = ethers.Wallet.createRandom();
    lines.push(`${role}_PRIVATE_KEY=${wallet.privateKey}`);
    console.log(`${role.padEnd(9)} ${wallet.address}`);
  }

  fs.writeFileSync(envPath, lines.join("\n") + "\n", { mode: 0o600 });
  console.log("\nKeys written to .env (mode 600, gitignored).");
  console.log("Fund the DEPLOYER address from the faucet next:");
  console.log("  Discord: join https://discord.gg/bYPhjmrSfK, verify, then /faucet <DEPLOYER address>");
  console.log("  Web:     https://faucet.qday.info");
  console.log("One claim (1 tQDAY + 5 tUSD8) is enough: the demo flow redistributes from the deployer.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
