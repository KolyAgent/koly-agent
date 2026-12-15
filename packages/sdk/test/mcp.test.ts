import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fixedPriceFeed } from "@kolyagent/pay/server";
import { Koly } from "../src/index.ts";
import { createMcpServer } from "../src/mcp.ts";
import { SERVER_HYPE_USD, buyer, seller, startServer, type TestServer } from "./helpers.ts";

const servers: TestServer[] = [];
const closers: (() => Promise<void>)[] = [];
after(async () => {
  await Promise.all(closers.map((c) => c()));
  await Promise.all(servers.map((s) => s.close()));
});

async function connect(options: { wallet?: boolean } = {}) {
  const s = await startServer();
  servers.push(s);
  const k = new Koly({
    baseUrl: s.url,
    account: options.wallet === false ? undefined : buyer,
    priceFeed: fixedPriceFeed(SERVER_HYPE_USD),
    clients: s.clients,
    policy: { maxUsdPerCall: "0.05", maxUsdPerDay: "1" },
  });
  const server = createMcpServer(k);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  closers.push(async () => {
    await client.close();
    await server.close();
  });
  return { s, k, client };
}

function json(result: unknown): Record<string, unknown> {
  const content = (result as { content: { type: string; text: string }[] }).content;
  assert.equal(content[0]?.type, "text");
  return JSON.parse(content[0]!.text) as Record<string, unknown>;
}

test("MCP: the four tools are listed and call_skill says it spends HYPE within limits", async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["call_skill", "search_skills", "spending", "try_skill"]);
  const call = tools.find((t) => t.name === "call_skill")!;
  assert.match(call.description!, /spends real HYPE from the configured wallet/);
  assert.match(call.description!, /\$0\.05 per call and \$1 per UTC day/);
  assert.match(call.description!, new RegExp(buyer.address));
  assert.deepEqual([...((call.inputSchema.required as string[]) ?? [])].sort(), ["input", "skill_id"]);
  assert.match(tools.find((t) => t.name === "search_skills")!.description!, /^Free\./);
  assert.equal(tools.find((t) => t.name === "search_skills")!.annotations?.readOnlyHint, true);
});

test("MCP: search_skills, call_skill, try_skill and spending work end to end", async () => {
  const { s, client } = await connect();

  const found = json(await client.callTool({ name: "search_skills", arguments: { query: "token check" } }));
  const skills = found.skills as { id: string; priceUsd: string; inputSchema: unknown }[];
  assert.equal(skills[0]?.id, "phylax/recipient-check");
  assert.equal(skills[0]?.priceUsd, "0.01");
  assert.ok(skills[0]?.inputSchema);

  const paid = await client.callTool({ name: "call_skill", arguments: { skill_id: "phylax/recipient-check", input: { chain: "elysium", address: seller.address } } });
  assert.notEqual(paid.isError, true);
  const body = json(paid);
  assert.equal(body.ok, true);
  assert.deepEqual(body.output, { address: seller.address, chain: "elysium", verdict: "no known risks" });
  const payment = body.payment as { transaction: string; explorer: string; rail: string; paidUsd: string };
  assert.equal(payment.rail, "hypercore");
  assert.match(payment.transaction, /^0x[0-9a-f]{64}$/);
  assert.match(payment.explorer, /^https:\/\/app\.hyperliquid\.xyz\/explorer\/tx\/0x/);
  assert.equal(payment.paidUsd, "0.01");
  assert.equal(s.core.exchanged.length, 1);

  const trial = json(await client.callTool({ name: "try_skill", arguments: { skill_id: "phylax/recipient-check", input: { chain: "hyperevm", address: seller.address } } }));
  assert.equal(trial.trial, true);

  const spending = json(await client.callTool({ name: "spending", arguments: {} }));
  assert.equal(spending.spentTodayUsd, "0.01");
  assert.equal(spending.remainingTodayUsd, "0.99");
  assert.equal(spending.maxUsdPerCall, "0.05");
  assert.equal(spending.wallet, buyer.address);
});

test("MCP: refusals come back as tool errors with the reason", async () => {
  const { s, client } = await connect();
  const tooDear = await client.callTool({ name: "call_skill", arguments: { skill_id: "metron/deep-report", input: { chain: "elysium", address: seller.address } } });
  assert.equal(tooDear.isError, true);
  assert.equal((json(tooDear).error as { code: string }).code, "policy_exceeded");

  const bad = await client.callTool({ name: "call_skill", arguments: { skill_id: "phylax/recipient-check", input: { chain: "solana" } } });
  assert.equal(bad.isError, true);
  const err = json(bad).error as { code: string; details: { issues: unknown[] } };
  assert.equal(err.code, "invalid_input");
  assert.ok(err.details.issues.length > 0);

  const failed = await client.callTool({ name: "call_skill", arguments: { skill_id: "phylax/flaky", input: { chain: "elysium", address: seller.address } } });
  assert.equal(failed.isError, true);
  assert.deepEqual(json(failed).refund, { status: "queued" });
  assert.equal(s.core.exchanged.length, 1, "only the flaky call was paid");
});

test("MCP: without a wallet the free tools work and call_skill refuses", async () => {
  const { s, client } = await connect({ wallet: false });
  const { tools } = await client.listTools();
  assert.match(tools.find((t) => t.name === "call_skill")!.description!, /No wallet is configured/);
  const found = json(await client.callTool({ name: "search_skills", arguments: { query: "" } }));
  assert.equal(found.count, 3);
  const r = await client.callTool({ name: "call_skill", arguments: { skill_id: "phylax/recipient-check", input: { chain: "elysium", address: seller.address } } });
  assert.equal(r.isError, true);
  assert.equal((json(r).error as { code: string }).code, "no_rail");
  assert.equal(s.paidAttempts, 0);
});
