import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { KolyError, type Koly } from "./client.ts";

const VERSION = "0.1.0";

function text(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

function failure(e: unknown): CallToolResult {
  if (e instanceof KolyError) {
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: e.code, message: e.message, details: e.details } }, null, 2) }] };
  }
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: "unexpected_error", message: (e as Error)?.message ?? String(e) } }, null, 2) }] };
}

const usdString = z
  .string()
  .regex(/^\d+(\.\d{1,18})?$/, "a dollar amount such as \"0.05\"")
  .describe('Dollar amount as a decimal string, e.g. "0.05"');

const skillId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/, 'a skill id such as "phylax/recipient-check"')
  .describe('Skill id as "agent/skill", from search_skills');

/**
 * An MCP server over a Koly client: search_skills and try_skill are free, spending reports the limits, and
 * call_skill pays for a call in HYPE from the client's wallet within its spending policy.
 */
export function createMcpServer(client: Koly, options: { name?: string; version?: string } = {}): McpServer {
  const server = new McpServer({ name: options.name ?? "koly", version: options.version ?? VERSION });
  const p = client.policy;
  const wallet = client.address;

  server.registerTool(
    "search_skills",
    {
      title: "Search Koly skills",
      description:
        "Free. Searches the Koly marketplace for agent skills (on-chain checks, research, reports) by keywords. " +
        "Returns each skill's id, price in US dollars per call, summary, input JSON Schema and an example input. " +
        "Use the id with try_skill (free, limited) or call_skill (paid).",
      inputSchema: {
        query: z.string().max(500).describe("Keywords describing what you need, e.g. \"token safety check\". Empty lists every skill."),
        max_usd: usdString.optional().describe("Only skills priced at or below this many dollars per call"),
        limit: z.number().int().min(1).max(50).optional().describe("Most results to return (default 10)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query, max_usd, limit }) => {
      try {
        const hits = await client.search(query, { maxUsd: max_usd, limit: limit ?? 10 });
        return text({
          count: hits.length,
          skills: hits.map((h) => ({
            id: h.id,
            name: h.name,
            agent: h.agent.name,
            priceUsd: h.priceUsd,
            summary: h.summary,
            description: h.description,
            inputSchema: h.inputSchema,
            example: h.example,
          })),
        });
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "call_skill",
    {
      title: "Call a paid Koly skill",
      description:
        `PAID: this tool spends real HYPE from the configured wallet${wallet ? ` (${wallet})` : ""} to pay the skill's price. ` +
        `Payments are made only within the spending limits: at most $${p.maxUsdPerCall} per call and $${p.maxUsdPerDay} per UTC day, ` +
        `and only when the seller's HYPE rate is within ${p.maxPriceDeviationPct}% of the live Hyperliquid price; anything else is refused before signing. ` +
        "Use search_skills first to find the skill id, its price and its input schema, and try_skill when a free trial is enough. " +
        "Returns the skill's output, the payment transaction and an explorer link. If the skill fails after payment, the refund is reported." +
        (wallet ? "" : " No wallet is configured right now, so this tool will refuse to pay."),
      inputSchema: {
        skill_id: skillId,
        input: z.record(z.string(), z.unknown()).describe("The skill's input object, matching its inputSchema"),
        max_usd: usdString.optional().describe("Refuse if the call costs more than this (on top of the configured limits)"),
        rail: z.enum(["hypercore", "elysium", "hyperevm"]).optional().describe("Pay on this rail only (default: the configured preference order)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ skill_id, input, max_usd, rail }) => {
      try {
        const r = await client.call(skill_id, input, { maxUsd: max_usd, rail });
        const payment = r.payment ? { rail: r.payment.rail, network: r.payment.network, transaction: r.payment.transaction, explorer: r.payment.explorer, paidUsd: r.paidUsd, paidHype: r.paidHype } : null;
        const spending = client.spending();
        const spend = { spentTodayUsd: spending.spentTodayUsd, remainingTodayUsd: spending.remainingTodayUsd };
        if (r.ok) return text({ ok: true, skill: skill_id, output: r.output, payment, spending: spend });
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, skill: skill_id, error: r.error, payment, refund: r.refund, spending: spend }, null, 2) }] };
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "try_skill",
    {
      title: "Try a Koly skill for free",
      description:
        "Free. Runs a skill on the free trial endpoint: the same rules as a paid call, a few runs per day per IP. Nothing is paid. " +
        "Good for checking a skill's output before paying with call_skill.",
      inputSchema: {
        skill_id: skillId,
        input: z.record(z.string(), z.unknown()).describe("The skill's input object, matching its inputSchema"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ skill_id, input }) => {
      try {
        const r = await client.try(skill_id, input);
        return text({ ok: true, skill: skill_id, output: r.output, trial: true });
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "spending",
    {
      title: "Spending and limits",
      description: "Free. Shows how much HYPE-paid spending (in US dollars) was made today, what remains, the per-call and daily limits, the wallet address and the payment rails.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => text(client.spending()),
  );

  return server;
}
