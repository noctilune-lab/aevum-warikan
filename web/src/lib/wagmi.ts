import { connectorsForWallets } from "@rainbow-me/rainbowkit";
import {
  injectedWallet,
  metaMaskWallet,
  rabbyWallet,
  walletConnectWallet,
} from "@rainbow-me/rainbowkit/wallets";
import { isAddress, type Address, type Chain } from "viem";
import { createConfig, http, type Transport } from "wagmi";
import { mock } from "wagmi/connectors";
import { networks, walletConnectProjectId } from "./env";

const appName = "Warikan";

// With a WalletConnect project id: extension wallets + QR for mobile wallets.
// Without one: any injected browser wallet (MetaMask, Rabby, …) still works.
const walletConnectors = connectorsForWallets(
  walletConnectProjectId
    ? [
        { groupName: "Popular", wallets: [metaMaskWallet, rabbyWallet, walletConnectWallet] },
        { groupName: "More", wallets: [injectedWallet] },
      ]
    : [{ groupName: "Browser wallet", wallets: [injectedWallet] }],
  { appName, projectId: walletConnectProjectId ?? "not-set" },
);

/**
 * Local demo wallet (NEXT_PUBLIC_MOCK_WALLET=<address>): a wagmi mock
 * connector that forwards signing to the local chain's unlocked test
 * accounts. Only added when the local chain (31337) is configured, so it can
 * never appear on Aevum testnet. Handy for screenshots and demos without a
 * browser wallet. The address must be one of the local node's accounts.
 */
const mockAddress = process.env.NEXT_PUBLIC_MOCK_WALLET?.trim();
const hasLocalChain = networks.some((n) => n.chain.id === 31337);
export const mockWalletEnabled = Boolean(hasLocalChain && mockAddress && isAddress(mockAddress));
const connectors = mockWalletEnabled
  ? [...walletConnectors, mock({ accounts: [mockAddress as Address], features: { reconnect: true } })]
  : walletConnectors;

const chains = networks.map((n) => n.chain) as [Chain, ...Chain[]];

export const wagmiConfig = createConfig({
  chains,
  connectors,
  transports: Object.fromEntries(chains.map((c) => [c.id, http()])) as Record<number, Transport>,
  ssr: true,
});
