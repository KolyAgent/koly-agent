#!/usr/bin/env node
// Koly MCP server over stdio. Configuration comes from the environment:
//   KOLY_AGENT_KEY         private key of a dedicated agent wallet (optional; without it only free tools work)
//   KOLY_BASE_URL          default https://kolyagent.com
//   KOLY_MAX_USD_PER_CALL  default 0.10
//   KOLY_MAX_USD_PER_DAY   default 2
//   KOLY_RAILS             comma-separated preference, e.g. "hypercore,elysium,hyperevm"
//   KOLY_RPC_ELYSIUM, KOLY_RPC_HYPEREVM   optional JSON-RPC URLs
//   KOLY_SPEND_FILE        where spending is recorded (default ~/.koly/spend.jsonl); "memory" keeps it in memory
// Stdout carries the protocol; every message for humans goes to stderr. The key is never printed.

import { homedir } from "node:os";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { privateKeyToAccount } from "viem/accounts";
import type { HypeRailId as RailId } from "@kolyagent/pay";
import { Koly, type KolyOptions } from "./client.ts";
import { memoryLedger } from "./ledger.ts";
import { fileSpendLedger } from "./ledger-file.ts";
import { createMcpServer } from "./mcp.ts";

function fail(message: string): never {
  process.stderr.write(`koly-mcp: ${message}\n`);
  process.exit(1);
}

function readKey(): `0x${string}` | undefined {
  const raw = process.env.KOLY_AGENT_KEY?.trim();
  if (!raw) return undefined;
  const key = raw.startsWith("0x") ? raw : `0x${raw}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) fail("KOLY_AGENT_KEY must be a 32-byte hex private key");
  return key as `0x${string}`;
}

async function main(): Promise<void> {
  const env = process.env;
  const key = readKey();
  let account: KolyOptions["account"];
  try {
    account = key ? privateKeyToAccount(key) : undefined;
  } catch {
    fail("KOLY_AGENT_KEY is not a valid private key");
  }
  // Keep the key out of anything that could be inspected or inherited later.
  delete process.env.KOLY_AGENT_KEY;

  const rails = env.KOLY_RAILS
    ? (env.KOLY_RAILS.split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean) as RailId[])
    : undefined;
  const spendFile = env.KOLY_SPEND_FILE?.trim() || join(homedir(), ".koly", "spend.jsonl");

  let client: Koly;
  try {
    client = new Koly({
      baseUrl: env.KOLY_BASE_URL || undefined,
      account,
      rails,
      rpc: { elysium: env.KOLY_RPC_ELYSIUM || undefined, hyperevm: env.KOLY_RPC_HYPEREVM || undefined },
      policy: { maxUsdPerCall: env.KOLY_MAX_USD_PER_CALL || undefined, maxUsdPerDay: env.KOLY_MAX_USD_PER_DAY || undefined },
      ledger: spendFile === "memory" ? memoryLedger() : fileSpendLedger(spendFile),
      onPayment: (e) => process.stderr.write(`koly-mcp: paid $${e.paidUsd} (${e.paidHype} HYPE) on ${e.rail} for ${e.skill} [${e.status}] ${e.transaction}\n`),
    });
  } catch (e) {
    fail((e as Error).message);
  }

  const server = createMcpServer(client);
  await server.connect(new StdioServerTransport());
  const p = client.policy;
  process.stderr.write(
    account
      ? `koly-mcp: ready, wallet ${account.address}, rails ${client.rails.join(",") || "none"}, limits $${p.maxUsdPerCall}/call $${p.maxUsdPerDay}/day\n`
      : "koly-mcp: ready without a wallet (KOLY_AGENT_KEY not set): only free tools work\n",
  );
}

main().catch((e: unknown) => fail((e as Error)?.message ?? String(e)));
