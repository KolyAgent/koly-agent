import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { decodeHeader, encodeHeader, MAINNET_RAILS, pickRequirement, signNativeTxPayment, type PaymentRequired } from "@kolyagent/pay";
import { fixedPriceFeed, HypeFacilitator, MemoryStore } from "@kolyagent/pay/server";
import { SkillError, type AgentDef, type Chains, type Net, type SkillDef } from "@kolyagent/skills";
import { buyer, fakeChain, fakeCore, fakeCoreApi, fakeEvmClient, seller, QUOTE_KEY } from "../../../../packages/pay/test/helpers.ts";
import { loadConfig } from "../config.ts";
import { handleCatalog, handleSkill, handleStatus, handleTry, type App } from "../handlers.ts";
import { GovernanceStore } from "../governance.ts";
import { clientIp, FailureLimiter, ResultCache, TrialLimiter } from "../limits.ts";
import { Refunder } from "../refunds.ts";

const echo = {
  id: "phylax/echo",
  agent: "phylax",
  name: "Echo",
  summary: "Echoes x.",
  description: "Test skill.",
  priceUsd: "0.01",
  input: z.object({ x: z.number() }).strict(),
  example: { x: 1 },
  run: async (i: unknown) => ({ x: (i as { x: number }).x }),
} as SkillDef;
const flaky: SkillDef = { ...echo, id: "phylax/flaky", name: "Flaky", run: async () => { throw new SkillError("upstream_unavailable", "upstream down"); } };
const keyed: SkillDef = { ...echo, id: "phylax/keyed", name: "Keyed", run: async (_i, ctx) => ({ keyed: Boolean(ctx.keys.xaiApiKey) }) };
const AGENTS: AgentDef[] = [{ id: "phylax", name: "Phylax", tagline: "t", description: "d", skills: [echo, flaky, keyed] }];

function setup(opts: { payTo?: boolean; hops?: number } = {}) {
  const ely = fakeChain({ chainId: 99901 });
  const core = fakeCore();
  const config = loadConfig({ KOLY_PAY_TO: opts.payTo === false ? "" : seller.address, KOLY_QUOTE_KEY: QUOTE_KEY, KOLY_PUBLIC_URL: "https://koly.test", KOLY_TRUST_PROXY_HOPS: String(opts.hops ?? 0) });
  const priceFeed = fixedPriceFeed("62.5");
  const payments = new MemoryStore();
  const facilitator = opts.payTo === false ? null : new HypeFacilitator({ rails: { elysium: { spec: MAINNET_RAILS.elysium, client: fakeEvmClient(ely) }, hypercore: { spec: MAINNET_RAILS.hypercore, api: fakeCoreApi(core) } }, quoteKey: QUOTE_KEY, store: payments, priceFeed });
  const refunds: { to: string; value: bigint }[] = [];
  const refunder = new Refunder({ evm: async (_r, to, value) => { refunds.push({ to, value }); return "0xrefund"; } }, null);
  const chains = { evm: () => ({ getBlockNumber: async () => 1n }), hlInfo: async () => ({}), explorerAddress: () => "", explorerTx: () => "" } as unknown as Chains;
  const app: App = { config, agents: AGENTS, facilitator, priceFeed, deps: { net: {} as Net, chains, keys: { xaiApiKey: "test-key" } }, refunder, trial: new TrialLimiter(config.trialPerDay), results: new ResultCache(), inFlight: new Map(), payments, ownerGuard: new FailureLimiter(), token: null, governance: new GovernanceStore(null) };
  return { app, ely, refunds };
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) => new Request(`https://koly.test${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

async function pay(s: ReturnType<typeof setup>, skill: string, body: unknown) {
  const r402 = await handleSkill(s.app, post(`/api/v1/skills/phylax/${skill}`, body), "phylax", skill);
  assert.equal(r402.status, 402);
  const pr = (await r402.json()) as PaymentRequired;
  const req = pickRequirement(pr, ["elysium"])!;
  const payload = await signNativeTxPayment(req, buyer, fakeEvmClient(s.ely));
  return { header: encodeHeader(payload), pr };
}

test("catalog lists agents, input schemas, endpoints and rails", async () => {
  const { app } = setup();
  const c = (await (await handleCatalog(app)).json()) as { agents: { skills: { endpoint: string; inputSchema: { type: string } }[] }[]; rails: { id: string }[]; hypeUsd: string };
  assert.equal(c.agents[0]!.skills[0]!.endpoint, "/api/v1/skills/phylax/echo");
  assert.equal(c.agents[0]!.skills[0]!.inputSchema.type, "object");
  assert.deepEqual(c.rails.map((r) => r.id), ["elysium", "hyperevm", "hypercore"]);
  assert.equal(c.hypeUsd, "62.5");
});

test("invalid input is 400 before any price is quoted; unknown skills and bad JSON", async () => {
  const { app } = setup();
  const r = await handleSkill(app, post("/api/v1/skills/phylax/echo", { x: "nope" }), "phylax", "echo");
  assert.equal(r.status, 400);
  assert.equal(r.headers.get("PAYMENT-REQUIRED"), null);
  assert.equal(((await r.json()) as { error: { issues: { path: string }[] } }).error.issues[0]!.path, "x");
  assert.equal((await handleSkill(app, post("/x", {}), "phylax", "nope")).status, 404);
  assert.equal((await handleSkill(app, post("/x", {}), "../etc", "echo")).status, 404);
  assert.equal((await handleSkill(app, post("/x", "{not json"), "phylax", "echo")).status, 400);
});

test("402 carries the requirements in body and header; a paid call runs once and its retry replays", async () => {
  const s = setup();
  const { header, pr } = await pay(s, "echo", { x: 7 });
  assert.equal(pr.accepts[0]!.extra.quote.resource, "/api/v1/skills/phylax/echo");

  const ok = await handleSkill(s.app, post("/api/v1/skills/phylax/echo", { x: 7 }, { "PAYMENT-SIGNATURE": header }), "phylax", "echo");
  assert.equal(ok.status, 200);
  const body = (await ok.json()) as { output: { x: number }; payment: { explorer: string; rail: string; payer: string } };
  assert.equal(body.output.x, 7);
  assert.equal(body.payment.rail, "elysium");
  assert.equal(body.payment.payer, buyer.address);
  assert.match(body.payment.explorer, /^https:\/\/.+\/tx\/0x/);
  assert.equal(decodeHeader<{ success: boolean }>(ok.headers.get("PAYMENT-RESPONSE"))!.success, true);
  assert.equal(s.ely.sent.length, 1);

  const again = await handleSkill(s.app, post("/api/v1/skills/phylax/echo", { x: 7 }, { "PAYMENT-SIGNATURE": header }), "phylax", "echo");
  assert.equal(again.status, 200);
  assert.equal(again.headers.get("x-koly-replay"), "1");
  assert.equal(s.ely.sent.length, 1, "no second broadcast");

  const other = await handleSkill(s.app, post("/api/v1/skills/phylax/echo", { x: 8 }, { "PAYMENT-SIGNATURE": header }), "phylax", "echo");
  assert.equal(other.status, 402, "one payment cannot buy a second, different call");
  assert.equal(((await other.json()) as { error: string }).error, "quote_already_used");
});

test("identical paid requests arriving together settle and run once", async () => {
  const s = setup();
  const { header } = await pay(s, "echo", { x: 1 });
  const rs = await Promise.all([1, 2, 3].map(() => handleSkill(s.app, post("/api/v1/skills/phylax/echo", { x: 1 }, { "PAYMENT-SIGNATURE": header }), "phylax", "echo")));
  assert.deepEqual(rs.map((r) => r.status), [200, 200, 200]);
  assert.equal(s.ely.sent.length, 1);
});

test("a payment for one skill cannot pay for another", async () => {
  const s = setup();
  const { header } = await pay(s, "echo", { x: 1 });
  const r = await handleSkill(s.app, post("/api/v1/skills/phylax/flaky", { x: 1 }, { "PAYMENT-SIGNATURE": header }), "phylax", "flaky");
  assert.equal(r.status, 402);
  assert.equal(((await r.json()) as { error: string }).error, "invalid_quote");
  assert.equal(s.ely.sent.length, 0);
});

test("a skill that fails after payment answers 502 and refunds once, even when retried", async () => {
  const s = setup();
  const { header } = await pay(s, "flaky", { x: 1 });
  const r = await handleSkill(s.app, post("/api/v1/skills/phylax/flaky", { x: 1 }, { "PAYMENT-SIGNATURE": header }), "phylax", "flaky");
  assert.equal(r.status, 502);
  const b = (await r.json()) as { refund: { status: string; transaction: string }; error: { code: string }; payment: { amount: string } };
  assert.deepEqual(b.refund, { status: "sent", transaction: "0xrefund" });
  assert.equal(b.error.code, "upstream_unavailable");
  assert.equal(s.refunds.length, 1);
  assert.equal(s.refunds[0]!.value, BigInt(b.payment.amount));
  assert.equal(s.refunds[0]!.to, buyer.address);
  await handleSkill(s.app, post("/api/v1/skills/phylax/flaky", { x: 1 }, { "PAYMENT-SIGNATURE": header }), "phylax", "flaky");
  assert.equal(s.refunds.length, 1);
});

test("garbage payment headers get a fresh 402 with a reason", async () => {
  const s = setup();
  const r = await handleSkill(s.app, post("/api/v1/skills/phylax/echo", { x: 1 }, { "PAYMENT-SIGNATURE": "!!!" }), "phylax", "echo");
  assert.equal(r.status, 402);
  assert.equal(((await r.json()) as { error: string }).error, "invalid_payload");
});

test("no payTo: paid calls are 503, the trial still works", async () => {
  const s = setup({ payTo: false });
  assert.equal((await handleSkill(s.app, post("/x", { x: 1 }), "phylax", "echo")).status, 503);
  assert.equal((await handleTry(s.app, post("/x", { x: 1 }), "phylax", "echo")).status, 200);
});

test("trial: N runs per client per day, invalid input and upstream failures do not count", async () => {
  const s = setup({ hops: 1 });
  const from = (ip: string) => ({ "x-forwarded-for": `9.9.9.9, ${ip}` });
  assert.equal((await handleTry(s.app, post("/x", { x: "bad" }, from("1.1.1.1")), "phylax", "echo")).status, 400);
  assert.equal((await handleTry(s.app, post("/x", { x: 1 }, from("1.1.1.1")), "phylax", "flaky")).status, 502);
  for (let i = 0; i < 5; i++) assert.equal((await handleTry(s.app, post("/x", { x: 1 }, from("1.1.1.1")), "phylax", "echo")).status, 200);
  const limited = await handleTry(s.app, post("/x", { x: 1 }, from("1.1.1.1")), "phylax", "echo");
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.equal((await handleTry(s.app, post("/x", { x: 1 }, from("2.2.2.2")), "phylax", "echo")).status, 200);
});

test("answers, the catalog and the status carry no model fields; free runs get no third-party keys", async () => {
  const s = setup();
  const catalog = (await (await handleCatalog(s.app)).json()) as { agents: { skills: Record<string, unknown>[] }[] };
  assert.ok(!("ai" in catalog.agents[0]!.skills[0]!));
  const status = (await (await handleStatus(s.app)).json()) as Record<string, unknown>;
  assert.ok(!("ai" in status));

  const free = (await (await handleTry(s.app, post("/x", { x: 1 }), "phylax", "keyed")).json()) as Record<string, unknown>;
  assert.deepEqual(free.output, { keyed: false });
  assert.ok(!("ai" in free));

  const { header } = await pay(s, "keyed", { x: 1 });
  const paid = (await (await handleSkill(s.app, post("/api/v1/skills/phylax/keyed", { x: 1 }, { "PAYMENT-SIGNATURE": header }), "phylax", "keyed")).json()) as Record<string, unknown>;
  assert.deepEqual(paid.output, { keyed: true });
  assert.ok(!("ai" in paid));
});

test("client IP: only the entry written by the trusted proxy counts", () => {
  const req = (xff: string) => new Request("https://x.test", { headers: { "x-forwarded-for": xff } });
  assert.equal(clientIp(req("6.6.6.6, 1.2.3.4"), 1), "1.2.3.4");
  assert.equal(clientIp(req("1.2.3.4"), 0), "local");
  assert.equal(clientIp(req("not-an-ip"), 1), "unknown");
});

test("config refuses unsafe setups", () => {
  assert.throws(() => loadConfig({ NODE_ENV: "production", KOLY_PAY_TO: seller.address }), /QUOTE_KEY is required/);
  assert.throws(() => loadConfig({ KOLY_PAY_TO: seller.address, KOLY_REFUND_KEY: `0x${"ab".repeat(32)}` }), /must be the key of KOLY_PAY_TO/);
  assert.throws(() => loadConfig({ KOLY_QUOTE_KEY: "short" }), /32 bytes/);
  assert.throws(() => loadConfig({ KOLY_RAILS: "solana" }), /unknown rail/);
  assert.equal(loadConfig({}).payTo, null);
});
