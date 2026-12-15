"use client";

import "@rainbow-me/rainbowkit/styles.css";
import { darkTheme, RainbowKitProvider, type Theme } from "@rainbow-me/rainbowkit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { WagmiProvider } from "wagmi";
import { elysium } from "@kolyagent/pay";
import { wagmiConfig } from "../lib/wagmi.ts";

// The wallet modal in Koly colours: black, Elysium cyan, rounded like the rest of the site.
const base = darkTheme({ accentColor: "#34B7DD", accentColorForeground: "#04181C", borderRadius: "large", overlayBlur: "small" });
const theme: Theme = {
  ...base,
  colors: {
    ...base.colors,
    modalBackground: "#030e11",
    modalBorder: "rgba(111, 205, 232, 0.25)",
    modalText: "#FAFAFA",
    modalTextSecondary: "#929292",
    profileForeground: "#030e11",
    closeButtonBackground: "rgba(111, 205, 232, 0.08)",
    closeButton: "#E8EEF0",
    actionButtonSecondaryBackground: "rgba(111, 205, 232, 0.08)",
    generalBorder: "rgba(111, 205, 232, 0.16)",
    menuItemBackground: "rgba(52, 183, 221, 0.10)",
    modalBackdrop: "rgba(0, 0, 0, 0.72)",
  },
  fonts: { body: "var(--font-archivo), system-ui, sans-serif" },
  shadows: { ...base.shadows, dialog: "0 40px 80px -30px rgba(0,0,0,0.9), 0 0 60px -30px rgba(52,183,221,0.45)" },
};

export function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false } } }));
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={client}>
        <RainbowKitProvider theme={theme} initialChain={elysium} modalSize="compact" appInfo={{ appName: "Koly Agent" }}>
          {children}
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
