// Wallet connection (wagmi + RainbowKit). Koly takes HYPE on Elysium and HyperEVM, so those are the two chains a
// wallet is asked to use; HyperCore payments are signed on whichever chain the wallet is on.

import { elysium, hyperEvm } from "@kolyagent/pay";
import { connectorsForWallets, type WalletList } from "@rainbow-me/rainbowkit";
import {
  binanceWallet,
  coinbaseWallet,
  injectedWallet,
  ledgerWallet,
  metaMaskWallet,
  okxWallet,
  phantomWallet,
  rabbyWallet,
  rainbowWallet,
  trustWallet,
  walletConnectWallet,
} from "@rainbow-me/rainbowkit/wallets";
import { createConfig, http } from "wagmi";
import { BRAND } from "./brand.ts";
// Only used while rendering on the server; in the browser the open page's origin is used.
const SITE_URL = "https://kolyagent.com";

/**
 * Public WalletConnect (Reown) project id. Mobile wallets and QR codes need it; without it only browser-extension
 * wallets are offered.
 */
const PROJECT_ID = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID?.trim() ?? "";

export const WALLET_CHAINS = [elysium, hyperEvm] as const;

function walletList(): WalletList {
  if (PROJECT_ID) {
    return [
      { groupName: "Popular", wallets: [rabbyWallet, metaMaskWallet, okxWallet, coinbaseWallet, walletConnectWallet] },
      { groupName: "More", wallets: [rainbowWallet, trustWallet, phantomWallet, binanceWallet, ledgerWallet, injectedWallet] },
    ];
  }
  // These connect straight to an installed extension and never fall back to WalletConnect.
  return [{ groupName: "Installed in this browser", wallets: [rabbyWallet, metaMaskWallet, okxWallet, coinbaseWallet, phantomWallet, injectedWallet] }];
}

const connectors = connectorsForWallets(walletList(), {
  appName: BRAND.fullName,
  appDescription: BRAND.description,
  appUrl: typeof window === "undefined" ? SITE_URL : window.location.origin,
  // RainbowKit insists on a string; with no id only wallets that never use WalletConnect are listed.
  projectId: PROJECT_ID || "unused",
});

export const wagmiConfig = createConfig({
  chains: WALLET_CHAINS,
  connectors,
  transports: {
    [elysium.id]: http(),
    [hyperEvm.id]: http(),
  },
  ssr: true,
});

export const walletConnectEnabled = PROJECT_ID !== "";
