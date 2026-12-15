import { randomBytes } from "node:crypto";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { HypeRailId } from "@kolyagent/pay";
import { trimTrailingSlashes } from "../lib/format.ts";
import { BUYBACK, KOLY_TOKEN } from "../lib/token.ts";

// Everything the server reads from its environment, checked once at start. Secrets stay in this object and are
// never logged or sent to the browser.

export interface ServerConfig {
  network: "mainnet" | "testnet";
  publicUrl: string;
  /** Receives every payment, on all three rails. Null: paid calls answer 503 and only the free trial works. */
  payTo: Address | null;
  /** Private key of payTo, used only to send refunds. Null: refunds are queued for the operator. */
  refundKey: Hex | null;
  quoteKey: string;
  quoteKeyIsEphemeral: boolean;
  /** HYPE rails (KOLY_RAILS). The $KOLY rail is added on its own whenever a token is set. */
  rails: HypeRailId[];
  /** The $KOLY contract: KOLY_TOKEN, else lib/token.ts. Null switches every token feature off. */
  token: Address | null;
  /** Wallet whose incoming $KOLY is the buyback ledger: KOLY_BUYBACK_WALLET, else lib/token.ts. */
  buybackWallet: Address | null;
  dataDir: string;
  keys: Record<string, string | undefined>;
  elysiumRpc?: string[];
  hyperevmRpc?: string[];
  /** Reverse proxies in front of the app (Traefik = 1). Decides which X-Forwarded-For entry is the client. */
  trustProxyHops: number;
  trialPerDay: number;
  /** Bearer token for the owner's summary (/api/v1/owner/summary). Null: that endpoint answers 404. */
  ownerToken: string | null;
}

export class ConfigError extends Error {}

function list(v: string | undefined): string[] | undefined {
  const l = v?.split(",").map((s) => s.trim()).filter(Boolean);
  return l && l.length ? l : undefined;
}

function int(name: string, v: string | undefined, def: number, min: number, max: number): number {
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
  return n;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): ServerConfig {
  const network = (env.KOLY_NETWORK ?? "mainnet") as ServerConfig["network"];
  if (network !== "mainnet" && network !== "testnet") throw new ConfigError("KOLY_NETWORK must be mainnet or testnet");
  const production = env.NODE_ENV === "production";

  let payTo: Address | null = null;
  if (env.KOLY_PAY_TO) {
    if (!isAddress(env.KOLY_PAY_TO, { strict: false })) throw new ConfigError("KOLY_PAY_TO is not an address");
    payTo = getAddress(env.KOLY_PAY_TO);
  }

  let refundKey: Hex | null = null;
  if (env.KOLY_REFUND_KEY) {
    const k = env.KOLY_REFUND_KEY.trim();
    if (!/^0x[0-9a-fA-F]{64}$/.test(k)) throw new ConfigError("KOLY_REFUND_KEY must be a 0x-prefixed 32-byte hex private key");
    let addr: Address;
    try {
      addr = privateKeyToAccount(k as Hex).address;
    } catch {
      throw new ConfigError("KOLY_REFUND_KEY is not a valid private key");
    }
    if (!payTo || addr.toLowerCase() !== payTo.toLowerCase()) throw new ConfigError("KOLY_REFUND_KEY must be the key of KOLY_PAY_TO (refunds go out from the address that was paid)");
    refundKey = k as Hex;
  }

  let quoteKey = env.KOLY_QUOTE_KEY ?? "";
  let quoteKeyIsEphemeral = false;
  if (!quoteKey) {
    if (production && payTo) throw new ConfigError("KOLY_QUOTE_KEY is required in production (at least 32 random bytes, hex)");
    quoteKey = randomBytes(32).toString("hex");
    quoteKeyIsEphemeral = true;
  } else if (Buffer.byteLength(quoteKey.replace(/^0x/, ""), /^(0x)?[0-9a-fA-F]+$/.test(quoteKey) ? "hex" : "utf8") < 32) {
    throw new ConfigError("KOLY_QUOTE_KEY must be at least 32 bytes");
  }

  const ownerToken = env.KOLY_OWNER_TOKEN?.trim() || null;
  if (ownerToken && ownerToken.length < 32) throw new ConfigError("KOLY_OWNER_TOKEN must be at least 32 characters");

  const rails = (list(env.KOLY_RAILS) ?? ["elysium", "hyperevm", "hypercore"]) as HypeRailId[];
  for (const r of rails) if (!["elysium", "hyperevm", "hypercore"].includes(r)) throw new ConfigError(`KOLY_RAILS: unknown rail ${r}`);

  const address = (name: string, v: string | undefined | null): Address | null => {
    if (!v) return null;
    if (!isAddress(v, { strict: false })) throw new ConfigError(`${name} is not an address`);
    return getAddress(v);
  };
  const token = address("KOLY_TOKEN", env.KOLY_TOKEN || KOLY_TOKEN.address);
  const buybackWallet = address("KOLY_BUYBACK_WALLET", env.KOLY_BUYBACK_WALLET || BUYBACK.wallet);

  return {
    network,
    publicUrl: trimTrailingSlashes(env.KOLY_PUBLIC_URL ?? "http://localhost:3000"),
    payTo,
    refundKey,
    quoteKey,
    quoteKeyIsEphemeral,
    rails,
    token,
    buybackWallet,
    dataDir: env.KOLY_DATA_DIR ?? "./data",
    keys: { xaiApiKey: env.XAI_API_KEY || undefined },
    elysiumRpc: list(env.KOLY_RPC_ELYSIUM),
    hyperevmRpc: list(env.KOLY_RPC_HYPEREVM),
    trustProxyHops: int("KOLY_TRUST_PROXY_HOPS", env.KOLY_TRUST_PROXY_HOPS, 0, 0, 5),
    trialPerDay: int("KOLY_TRIAL_PER_DAY", env.KOLY_TRIAL_PER_DAY, 5, 0, 1000),
    ownerToken,
  };
}
