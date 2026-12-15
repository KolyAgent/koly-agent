// A local Koly server that follows docs/API.md, backed by the real HypeFacilitator over fake chains.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import type { LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HypeFacilitator,
  MAINNET_RAILS,
  MemoryStore,
  decodeHeader,
  encodeHeader,
  explorerTxUrl,
  fixedPriceFeed,
  type Charge,
  type EvmClient,
  type HyperCoreApi,
  type PayerClient,
  type PaymentPayload,
  type PaymentRequired,
  type SettleResult,
} from "@kolyagent/pay/server";

export const BUYER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
export const SELLER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as const;
export const buyer = privateKeyToAccount(BUYER_KEY);
export const seller = privateKeyToAccount(SELLER_KEY);
export const QUOTE_KEY = "11".repeat(32);
export const SERVER_HYPE_USD = "62.0";

// ---------------------------------------------------------------------------------------------------------------
// Fake chains (same patterns as packages/pay/test/helpers.ts)

export interface FakeChain {
  chainId: number;
  nonce: number;
  balance: bigint;
  baseFee: bigint;
  /** Receipt outcomes, consumed one per wait; when empty, `receiptStatus` applies. */
  receiptPlan: ("success" | "reverted" | "timeout")[];
  receiptStatus: "success" | "reverted" | "timeout";
  sent: string[];
}

export function fakeChain(over: Partial<FakeChain> = {}): FakeChain {
  return { chainId: 99901, nonce: 3, balance: 10n ** 18n, baseFee: 500_000_000n, receiptPlan: [], receiptStatus: "success", sent: [], ...over };
}

export function fakeEvmClient(state: FakeChain): EvmClient & PayerClient {
  const client = {
    getChainId: async () => state.chainId,
    getTransactionCount: async () => state.nonce,
    getBalance: async () => state.balance,
    getBlock: async () => ({ baseFeePerGas: state.baseFee }),
    estimateFeesPerGas: async () => ({ maxFeePerGas: state.baseFee * 2n, maxPriorityFeePerGas: 0n }),
    estimateGas: async () => 21_000n,
    call: async () => ({ data: undefined }),
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: string }) => {
      state.sent.push(serializedTransaction);
      state.nonce++;
      return "0x" as const;
    },
    waitForTransactionReceipt: async () => {
      const status = state.receiptPlan.shift() ?? state.receiptStatus;
      if (status === "timeout") throw new Error("timed out");
      return { status };
    },
  };
  return client as unknown as EvmClient & PayerClient;
}

export interface FakeCore {
  balances: Record<string, { total: string; hold: string }>;
  exchanged: Record<string, unknown>[];
  ledger: unknown[];
}

export function fakeCore(over: Partial<FakeCore> = {}): FakeCore {
  return { balances: {}, exchanged: [], ledger: [], ...over };
}

/** A HyperCore API that accepts every spotSend and records it in the payer's ledger, as Hyperliquid would. */
export function fakeCoreApi(state: FakeCore, tokenIndex = 150): HyperCoreApi {
  return {
    info: async (body) => {
      if (body.type === "spotClearinghouseState") {
        const b = state.balances[String(body.user).toLowerCase()];
        return { balances: b ? [{ coin: "HYPE", token: tokenIndex, total: b.total, hold: b.hold }] : [] };
      }
      if (body.type === "userNonFundingLedgerUpdates") return state.ledger;
      throw new Error(`unexpected info ${String(body.type)}`);
    },
    exchange: async (body) => {
      state.exchanged.push(body);
      const action = body.action as { amount: string; destination: string; time: number };
      state.ledger.push({ time: action.time, hash: `0x${randomBytes(32).toString("hex")}`, delta: { type: "spotTransfer", token: "HYPE", amount: action.amount, destination: action.destination, nonce: action.time } });
      return { status: "ok", response: { type: "default" } };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Catalog

interface TestSkill {
  id: string;
  name: string;
  summary: string;
  description: string;
  priceUsd: string;
  run(input: Record<string, unknown>): Promise<unknown>;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

const SKILLS: TestSkill[] = [
  {
    id: "phylax/recipient-check",
    name: "Recipient check",
    summary: "Looks up a payee address before funds go to it.",
    description: "Reads the address on Elysium, HyperEVM and HyperCore and flags lookalikes.",
    priceUsd: "0.01",
    run: async (input) => ({ address: input.address, chain: input.chain, verdict: "no known risks" }),
  },
  {
    id: "phylax/flaky",
    name: "Flaky check",
    summary: "A wallet risk check whose upstream is down.",
    description: "Always fails after payment, to exercise refunds.",
    priceUsd: "0.01",
    run: async () => {
      throw new Error("upstream RPC unavailable");
    },
  },
  {
    id: "metron/deep-report",
    name: "Deep report",
    summary: "A long research report on a protocol.",
    description: "Gathers on-chain facts and writes a report.",
    priceUsd: "0.50",
    run: async (input) => ({ report: `Report on ${String(input.address)}` }),
  },
];

const INPUT_SCHEMA = {
  type: "object",
  properties: { chain: { type: "string", enum: ["elysium", "hyperevm"] }, address: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" } },
  required: ["chain", "address"],
  additionalProperties: false,
};

function validate(input: unknown): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  const o = (input ?? {}) as Record<string, unknown>;
  if (typeof o !== "object" || Array.isArray(o)) return [{ path: "", message: "expected an object" }];
  if (o.chain !== "elysium" && o.chain !== "hyperevm") issues.push({ path: "chain", message: 'expected "elysium" or "hyperevm"' });
  if (typeof o.address !== "string" || !ADDRESS.test(o.address)) issues.push({ path: "address", message: "expected a 0x address" });
  return issues;
}

export function catalogBody() {
  const agents = new Map<string, { id: string; name: string; tagline: string; description: string; skills: unknown[] }>();
  for (const s of SKILLS) {
    const agentId = s.id.split("/")[0]!;
    const a = agents.get(agentId) ?? { id: agentId, name: agentId[0]!.toUpperCase() + agentId.slice(1), tagline: `${agentId} agent`, description: `The ${agentId} agent.`, skills: [] };
    a.skills.push({ id: s.id, name: s.name, summary: s.summary, description: s.description, priceUsd: s.priceUsd, inputSchema: INPUT_SCHEMA, example: { chain: "elysium", address: seller.address }, endpoint: `/api/v1/skills/${s.id}` });
    agents.set(agentId, a);
  }
  return {
    agents: [...agents.values()],
    rails: [
      { id: "elysium", network: "eip155:99901", label: "HYPE on Elysium" },
      { id: "hyperevm", network: "eip155:999", label: "HYPE on HyperEVM" },
      { id: "hypercore", network: "hypercore:mainnet", label: "HYPE on HyperCore" },
    ],
    hypeUsd: SERVER_HYPE_USD,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Server

export interface TestServerOptions {
  hypeUsd?: string;
  ely?: Partial<FakeChain>;
  hevm?: Partial<FakeChain>;
  core?: Partial<FakeCore>;
  /** Edits the 402 body before it is sent (a dishonest or buggy seller). */
  tamper?: (pr: PaymentRequired) => void;
  trialPerDay?: number;
}

export interface TestServer {
  url: string;
  ely: FakeChain;
  hevm: FakeChain;
  core: FakeCore;
  store: MemoryStore;
  /** Requests that carried a PAYMENT-SIGNATURE header. */
  paidAttempts: number;
  /** Every request, as "METHOD path". */
  log: string[];
  clients: { elysium: EvmClient & PayerClient; hyperevm: EvmClient & PayerClient };
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

export async function startServer(options: TestServerOptions = {}): Promise<TestServer> {
  const ely = fakeChain({ chainId: 99901, ...options.ely });
  const hevm = fakeChain({ chainId: 999, ...options.hevm });
  const core = fakeCore({ balances: { [buyer.address.toLowerCase()]: { total: "5.0", hold: "0.0" } }, ...options.core });
  const store = new MemoryStore();
  const elyClient = fakeEvmClient(ely);
  const hevmClient = fakeEvmClient(hevm);
  const fac = new HypeFacilitator({
    rails: {
      elysium: { spec: MAINNET_RAILS.elysium, client: elyClient },
      hyperevm: { spec: MAINNET_RAILS.hyperevm, client: hevmClient },
      hypercore: { spec: MAINNET_RAILS.hypercore, api: fakeCoreApi(core) },
    },
    quoteKey: QUOTE_KEY,
    store,
    priceFeed: fixedPriceFeed(options.hypeUsd ?? SERVER_HYPE_USD),
  });
  const trialLimit = options.trialPerDay ?? 5;
  let trials = 0;

  const state = { paidAttempts: 0, log: [] as string[] };
  let base = "";

  // The facilitator itself resumes a payment left pending by an earlier attempt with the same header.
  const settle = (payload: unknown, charge: Charge): Promise<SettleResult> => fac.settle(payload, charge);

  async function paymentRequired(charge: Charge, error?: string): Promise<PaymentRequired> {
    const pr = await fac.paymentRequired(charge, error);
    options.tamper?.(pr);
    return pr;
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", base);
      state.log.push(`${req.method} ${url.pathname}`);
      if (req.method === "GET" && url.pathname === "/api/v1/catalog") return send(res, 200, catalogBody());

      const m = /^\/api\/v1\/(skills|try)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (req.method !== "POST" || !m) return send(res, 404, { error: { code: "not_found", message: "no such route" } });
      const id = `${m[2]}/${m[3]}`;
      const skill = SKILLS.find((s) => s.id === id);
      if (!skill) return send(res, 404, { error: { code: "not_found", message: `no skill ${id}` } });

      let input: Record<string, unknown>;
      try {
        input = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
      } catch {
        return send(res, 400, { error: { code: "invalid_input", message: "body is not JSON", issues: [] } });
      }
      const issues = validate(input);
      if (issues.length) return send(res, 400, { error: { code: "invalid_input", message: "The input does not match the skill's schema", issues } });

      if (m[1] === "try") {
        if (++trials > trialLimit) return send(res, 429, { error: { code: "trial_limit", message: "Free trial allowance used up for today" } });
        const output = await skill.run(input);
        return send(res, 200, { ok: true, skill: id, output, ms: 3 });
      }

      const path = `/api/v1/skills/${id}`;
      const charge: Charge = { resource: path, url: `${base}${path}`, priceUsd: skill.priceUsd, payTo: seller.address, description: skill.name };
      const header = req.headers["payment-signature"];
      if (typeof header !== "string") {
        const pr = await paymentRequired(charge);
        return send(res, 402, pr, { [HEADER_PAYMENT_REQUIRED]: encodeHeader(pr) });
      }
      state.paidAttempts++;
      const payload = decodeHeader(header);
      const result = await settle(payload, charge);
      if (!result.success) {
        const pr = await paymentRequired(charge, result.errorReason);
        return send(res, 402, pr, { [HEADER_PAYMENT_REQUIRED]: encodeHeader(pr), [HEADER_PAYMENT_RESPONSE]: encodeHeader(result) });
      }
      const p = payload as PaymentPayload;
      const spec = Object.values(MAINNET_RAILS).find((r) => r.network === p.accepted.network)!;
      const payment = { network: result.network, transaction: result.transaction, amount: result.amount, payer: result.payer, explorer: explorerTxUrl(spec, result.transaction) };
      const settledHeader = { [HEADER_PAYMENT_RESPONSE]: encodeHeader(result) };
      let output: unknown;
      try {
        output = await skill.run(input);
      } catch (e) {
        return send(res, 502, { ok: false, skill: id, error: { code: "skill_failed", message: (e as Error).message }, payment, refund: { status: "queued" } }, settledHeader);
      }
      return send(res, 200, { ok: true, skill: id, output, ms: 5, payment }, settledHeader);
    } catch (e) {
      send(res, 500, { error: { code: "internal", message: (e as Error).message } });
    }
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url: base,
    ely,
    hevm,
    core,
    store,
    get paidAttempts() {
      return state.paidAttempts;
    },
    get log() {
      return state.log;
    },
    clients: { elysium: elyClient, hyperevm: hevmClient },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** Wraps an account so every signature is counted. */
export function countingAccount(account: LocalAccount = buyer): { account: LocalAccount; signs: { transactions: number; typedData: number } } {
  const signs = { transactions: 0, typedData: 0 };
  const wrapped = {
    ...account,
    signTransaction: (async (...args: Parameters<LocalAccount["signTransaction"]>) => {
      signs.transactions++;
      return account.signTransaction(...args);
    }) as LocalAccount["signTransaction"],
    signTypedData: (async (...args: Parameters<LocalAccount["signTypedData"]>) => {
      signs.typedData++;
      return account.signTypedData(...args);
    }) as LocalAccount["signTypedData"],
  } as LocalAccount;
  return { account: wrapped, signs };
}
