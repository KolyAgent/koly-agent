import { shellQuote } from "./format.ts";

// Code samples for a skill, built from its real id and example input. Pure strings.

export function curlPaid(base: string, skillId: string, example: unknown): string {
  const body = JSON.stringify(example);
  return [
    `# First call: no payment, so the answer is 402 and a quote for each rail`,
    `curl -i ${base}/api/v1/skills/${skillId} \\`,
    `  -H 'content-type: application/json' \\`,
    `  -d ${shellQuote(body)}`,
    ``,
    `# Second call: same body, plus the payment for the quote you chose`,
    `curl ${base}/api/v1/skills/${skillId} \\`,
    `  -H 'content-type: application/json' \\`,
    `  -H "PAYMENT-SIGNATURE: $PAYMENT" \\`,
    `  -d ${shellQuote(body)}`,
  ].join("\n");
}

export function curlTrial(base: string, skillId: string, example: unknown): string {
  return [`curl ${base}/api/v1/try/${skillId} \\`, `  -H 'content-type: application/json' \\`, `  -d ${shellQuote(JSON.stringify(example))}`].join("\n");
}

function tsValue(value: unknown, indent: string): string {
  return JSON.stringify(value, null, 2).replace(/\n/g, `\n${indent}`);
}

export function sdkSnippet(skillId: string, example: unknown, maxUsdPerCall = "0.05"): string {
  return [
    `import { Koly } from "@kolyagent/sdk";`,
    `import { privateKeyToAccount } from "viem/accounts";`,
    ``,
    `// A wallet used only by this agent, holding a small amount of HYPE.`,
    `const koly = new Koly({`,
    `  account: privateKeyToAccount(process.env.KOLY_AGENT_KEY as \`0x\${string}\`),`,
    `  policy: { maxUsdPerCall: "${maxUsdPerCall}", maxUsdPerDay: "1" },`,
    `});`,
    ``,
    `const result = await koly.call("${skillId}", ${tsValue(example, "")});`,
    ``,
    `if (result.ok) console.log(result.output, result.payment?.explorer);`,
    `else console.log(result.error, result.refund); // refund comes back on the same rail`,
  ].join("\n");
}

export const MCP_CONFIG = JSON.stringify(
  {
    mcpServers: {
      koly: {
        command: "npx",
        args: ["-y", "--package=@kolyagent/sdk", "koly-mcp"],
        env: {
          KOLY_AGENT_KEY: "0x<private key of a dedicated agent wallet>",
          KOLY_MAX_USD_PER_CALL: "0.05",
          KOLY_MAX_USD_PER_DAY: "1",
        },
      },
    },
  },
  null,
  2,
);

export function mcpCall(skillId: string, example: unknown, maxUsd: string): string {
  return JSON.stringify({ tool: "call_skill", arguments: { skill_id: skillId, input: example, max_usd: maxUsd } }, null, 2);
}
