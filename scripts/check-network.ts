import { ethers } from "hardhat";
import { TUSD8_ADDRESS, AEVUM_CHAIN_ID } from "./constants";

const TUSD8_READ_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function balanceOf(address) view returns (uint256)",
  "function authorizationState(address,bytes32) view returns (bool)",
];

/**
 * Read-only checks against QDay Aevum testnet: chain id, latest block, gas
 * price, the real tUSD8's identity and EIP-712 domain separator (compared
 * against the value computed from name "tUSD8" / version "2"), and the
 * balances of our generated wallets. Sends no transactions.
 */
async function main() {
  const provider = ethers.provider;
  const network = await provider.getNetwork();
  console.log(`chainId:        ${network.chainId} (expected ${AEVUM_CHAIN_ID})`);
  console.log(`blockNumber:    ${await provider.getBlockNumber()}`);
  const feeData = await provider.getFeeData();
  console.log(`gasPrice:       ${feeData.gasPrice?.toString()} wei`);

  const token = new ethers.Contract(TUSD8_ADDRESS, TUSD8_READ_ABI, provider);
  console.log(`tUSD8 name:     ${await token.name()}`);
  console.log(`tUSD8 symbol:   ${await token.symbol()}`);
  console.log(`tUSD8 decimals: ${await token.decimals()}`);

  const onChainSeparator: string = await token.DOMAIN_SEPARATOR();
  const computedSeparator = ethers.TypedDataEncoder.hashDomain({
    name: "tUSD8",
    version: "2",
    chainId: AEVUM_CHAIN_ID,
    verifyingContract: TUSD8_ADDRESS,
  });
  console.log(`DOMAIN_SEPARATOR on-chain: ${onChainSeparator}`);
  console.log(`DOMAIN_SEPARATOR computed: ${computedSeparator}`);
  console.log(
    onChainSeparator.toLowerCase() === computedSeparator.toLowerCase()
      ? "Domain separator MATCHES name=tUSD8, version=2. EIP-3009 signing parameters confirmed."
      : "WARNING: domain separator does NOT match name=tUSD8/version=2. Do not sign until resolved."
  );

  const roles = ["DEPLOYER", "RELAYER", "AGENT", "PAYER1", "PAYER2"] as const;
  for (const role of roles) {
    const key = process.env[`${role}_PRIVATE_KEY`];
    if (!key) {
      console.log(`${role}: no key in .env (run scripts/gen-wallets.ts)`);
      continue;
    }
    const address = new ethers.Wallet(key).address;
    const [tqday, tusd8] = await Promise.all([provider.getBalance(address), token.balanceOf(address)]);
    console.log(
      `${role.padEnd(9)} ${address}  tQDAY=${ethers.formatEther(tqday)}  tUSD8=${ethers.formatUnits(tusd8, 6)}`
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
