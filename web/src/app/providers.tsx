"use client";

import "@rainbow-me/rainbowkit/styles.css";
import { RainbowKitProvider, darkTheme } from "@rainbow-me/rainbowkit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { WagmiProvider, useAccount, useConnect } from "wagmi";
import { NetworkProvider, useNetwork } from "@/lib/network";
import { mockWalletEnabled, wagmiConfig } from "@/lib/wagmi";

const theme = darkTheme({ accentColor: "#0257FF", borderRadius: "medium" });

/** Connect the wallet straight to the network picked in the header, not always the first one. */
function RainbowKit({ children }: { children: ReactNode }) {
  const { net } = useNetwork();
  return (
    <RainbowKitProvider initialChain={net.chain} locale="en-US" theme={theme} appInfo={{ appName: "Warikan" }}>
      {children}
    </RainbowKitProvider>
  );
}

/** Local demo only: connect the mock wallet on load (see lib/wagmi.ts). No-op in production setups. */
function MockAutoConnect() {
  const { isConnected } = useAccount();
  const { connect, connectors } = useConnect();
  useEffect(() => {
    if (!mockWalletEnabled || isConnected) return;
    const mockConnector = connectors.find((c) => c.id === "mock");
    if (mockConnector) connect({ connector: mockConnector, chainId: 31337 });
  }, [connect, connectors, isConnected]);
  return null;
}

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <NetworkProvider>
          <MockAutoConnect />
          <RainbowKit>{children}</RainbowKit>
        </NetworkProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
