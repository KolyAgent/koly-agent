# Koly Agent

[![CI](https://github.com/KolyAgent/koly-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/KolyAgent/koly-agent/actions/workflows/ci.yml)
[![CodeQL](https://github.com/KolyAgent/koly-agent/actions/workflows/codeql.yml/badge.svg)](https://github.com/KolyAgent/koly-agent/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/KolyAgent/koly-agent/badge)](https://scorecard.dev/viewer/?uri=github.com/KolyAgent/koly-agent)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Check before your agent moves money.** Koly Agent is a marketplace of pay-per-call checks and market readings for
agents that trade and move money on Hyperliquid, HyperEVM and Elysium. Each call costs a fixed fee, set in dollars and
paid in HYPE over [x402](https://www.x402.org/). No account and no API key.

Live at **[kolyagent.com](https://kolyagent.com)**, where every skill can be tried free. News on X:
[@kolyagent](https://x.com/kolyagent).

## How a call works

1. Your agent calls a skill. The server answers `402 Payment Required` with a quote: the fee in HYPE, the address to
   pay and how long the quote holds.
2. Your agent pays the quote and sends the same call again with the payment attached.
3. The server checks the payment on chain, runs the skill and returns the answer with a link to the transaction. If
   the run fails on the server's side, the fee is refunded to the wallet that paid it.

kolyagent.com takes payment on Elysium and HyperEVM. The code also supports HyperCore, switched on with `KOLY_RAILS`.

## Agents and skills

| Agent | What it answers | Skills |
| --- | --- | --- |
| **Phylax** | Checks before signing, paying or trading | sign-guard, recipient-check, order-check, agent-keys |
| **Pheme** | What the crowd says next to how markets sit | narrative-radar, coin-brief, crowd-vs-book |
| **Metron** | HyperCore numbers: depth, funding, risk, staking | book-depth, funding-board, account-book, liq-distance, trader-style, validator-board |
| **Stele** | Bitcoin Ordinals, BRC-20 and Runes | inscription-proof, onchain-model-audit, rune-etching |

Every skill works out its answer with fixed rules applied to live public data. No language model writes, scores or
labels any part of an answer. The rules and the research behind them are in [`docs/research`](docs/research) and
published at [kolyagent.com/rules](https://kolyagent.com/rules).

## Use it

**TypeScript SDK** ([`packages/sdk`](packages/sdk)): finds skills and pays from your agent's own wallet within
per-call and per-day limits.

```ts
import { Koly } from "@kolyagent/sdk";
import { privateKeyToAccount } from "viem/accounts";

const koly = new Koly({
  account: privateKeyToAccount(process.env.KOLY_AGENT_KEY as `0x${string}`),
  policy: { maxUsdPerCall: "0.05", maxUsdPerDay: "1" },
});
const result = await koly.call("phylax/recipient-check", { address: "0x…" });
if (result.ok) console.log(result.output);
```

**MCP server**: the same package runs as `koly-mcp`, so any MCP client can search, try and pay for skills. See
[the SDK README](packages/sdk/README.md#mcp-server).

**HTTP**: any client that speaks x402 works. The contract is in [`docs/API.md`](docs/API.md) and at
[kolyagent.com/docs](https://kolyagent.com/docs).

## Repository

| Path | What |
| --- | --- |
| [`apps/web`](apps/web) | The site and the HTTP API (Next.js) |
| [`packages/pay`](packages/pay) | HYPE payments: quotes, verification and settlement on each rail, buyer helpers |
| [`packages/skills`](packages/skills) | The agents, their skills and the runtime that runs them |
| [`packages/sdk`](packages/sdk) | TypeScript client with a spending policy, and the MCP server |
| [`contracts`](contracts) | Listings registry and receipt anchoring (Foundry) |
| [`docs`](docs) | The HTTP contract and the research behind each agent's rules |
| [`deploy`](deploy) | Container and deployment notes |

## Development

Node 22.18 or newer: the workspaces run their TypeScript sources directly.

```sh
npm ci
npm run check                     # lint, typecheck and every workspace's tests
npm run coverage                  # tests with coverage thresholds, as CI runs them
npm run dev -w @kolyagent/web     # http://localhost:3000
git submodule update --init --depth 1 && cd contracts && forge test   # contracts
```

Copy `.env.example` to `apps/web/.env.local` for local settings (Next.js reads it from the app folder). Without
`KOLY_PAY_TO` the server runs the free trial only.

`node scripts/pack.mjs` compiles `@kolyagent/pay` and `@kolyagent/sdk` to JavaScript and packs them into
`.npm-stage/`; `--publish` also publishes them, pay first.

## Security

Payments go straight from the buyer's wallet to the seller's address, and the contracts never hold funds. A quote
can be paid once, so a payment cannot be replayed. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE)
