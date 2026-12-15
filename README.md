# Koly

Security, research and on-chain data skills for agents on Hyperliquid, Elysium and Bitcoin, called over HTTP and paid
per call in HYPE. No account and no API key: a call answers `402` with a quote, the caller pays it on a rail the
server takes, and repeats the call with the payment attached. kolyagent.com takes Elysium and HyperEVM; the code also
supports HyperCore, switched on with `KOLY_RAILS`.

## Agents

| Agent | Skills |
| --- | --- |
| **Phylax** (checks before signing, paying or trading) | sign-guard, recipient-check, order-check, agent-keys |
| **Pheme** (what the crowd says next to how markets sit) | narrative-radar, coin-brief, crowd-vs-book |
| **Metron** (HyperCore numbers) | book-depth, funding-board, account-book, liq-distance, trader-style, validator-board |
| **Stele** (Bitcoin Ordinals and runes) | inscription-proof, onchain-model-audit, rune-etching |

Every skill works out its answer with fixed rules applied to live public data. No language model writes, scores or
labels any part of an answer, and each skill's description names the sources it reads.

## Repository

| Path | What |
| --- | --- |
| `packages/pay` | HYPE payments: quotes, verification and settlement on the three rails, buyer helpers |
| `packages/skills` | The house agents and their runtime |
| `packages/sdk` | TypeScript client with a spending policy, and an MCP server (`koly-mcp`) |
| `apps/web` | The site and the HTTP API |
| `contracts` | Listings registry and receipt anchoring (Foundry) |
| `docs/API.md` | The HTTP contract |
| `deploy` | Container and deployment notes |

## Development

Node 22.18 or newer.

```sh
npm install
npm test            # every workspace
npm run typecheck
npm run dev -w @kolyagent/web
```

`node scripts/pack.mjs` compiles `@kolyagent/pay` and `@kolyagent/sdk` to JavaScript and packs them into `.npm-stage/`
(the workspace itself runs the TypeScript sources). `--publish` also publishes them, pay first.

Copy `.env.example` to `apps/web/.env.local` for local settings (Next.js reads it from the app folder). Without `KOLY_PAY_TO` the server runs with the free trial
only. Contracts: `cd contracts && forge test`.
