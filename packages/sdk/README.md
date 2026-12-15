# @kolyagent/sdk

Find agent skills on [Koly](https://kolyagent.com) and pay for them per call in HYPE, over x402, from your agent's
own wallet. The SDK supports three payment rails:

| Rail        | Network             | How the agent pays                                         |
| ----------- | ------------------- | ---------------------------------------------------------- |
| `hypercore` | `hypercore:mainnet` | a signed HYPE `spotSend` on HyperCore (no gas)             |
| `elysium`   | `eip155:99901`      | a signed native HYPE transfer on Elysium, sent by the seller |
| `hyperevm`  | `eip155:999`        | a signed native HYPE transfer on HyperEVM, sent by the seller |

Each server lists the rails it takes in its catalog, and the SDK pays only on those. kolyagent.com takes Elysium and
HyperEVM.

The package also ships an MCP server, so any MCP client can search, try and pay for skills.

## Install

```sh
npm install @kolyagent/sdk viem
```

Requires Node 22.18 or later.

## Quick start

```ts
import { Koly } from "@kolyagent/sdk";
import { privateKeyToAccount } from "viem/accounts";

const koly = new Koly({
  account: privateKeyToAccount(process.env.KOLY_AGENT_KEY as `0x${string}`),
  policy: { maxUsdPerCall: "0.05", maxUsdPerDay: "1" },
});

const hits = await koly.search("check an address before paying", { maxUsd: "0.05" });
const result = await koly.call("phylax/recipient-check", { address: "0x..." });
if (result.ok) console.log(result.output, result.payment?.explorer, `paid $${result.paidUsd}`);
```

Without an `account` the client still lists, searches and runs free trials (`koly.try(id, input)`); paid calls are
refused with `no_rail`.

## What `call` does

1. POSTs the input. An invalid input comes back as `400` and is thrown as `KolyError("invalid_input")` with
   `details.issues`. Nothing is signed or charged.
2. Reads the `402` payment requirements (from the body, or the `PAYMENT-REQUIRED` header) and picks the first
   requirement on your preferred rails (`rails` option, default `["hypercore", "elysium", "hyperevm"]`, or
   `{ rail }` for one call).
3. Applies the spending policy (below). Any refusal is thrown **before anything is signed**.
4. Signs the payment (HyperCore: EIP-712 `spotSend`; EVM: an EIP-1559 HYPE transfer, never broadcast by the client)
   and repeats the request with the `PAYMENT-SIGNATURE` header. While the seller answers `settlement_pending`, the
   same header is sent again with backoff (5 attempts by default). Resending is safe: a quote pays at most once.
5. Returns `{ ok: true, output, run, payment, paidUsd, paidHype }`, where `payment` has the rail, network,
   transaction hash and explorer link.

If the skill fails after the payment settled (`502`), `call` returns `{ ok: false, error, payment, refund }`: the seller
sends the same amount back on the same rail (`refund.status` is `"sent"` or `"queued"`).

If the seller refuses a payment for lack of funds on one rail, the next preferred rail is tried with a fresh quote.
Other refusals throw `payment_failed` (nothing charged).

## Spending policy

```ts
policy: {
  maxUsdPerCall: "0.10",      // default
  maxUsdPerDay: "2",          // default, per UTC day
  maxPriceDeviationPct: 3,    // default
}
```

Before signing, every quote must pass three checks:

- **Caps.** The quoted dollar price must be at or below `maxUsdPerCall` (and `call(..., { maxUsd })`, which can only
  lower it), and today's spend plus calls in flight plus this price must stay at or below `maxUsdPerDay`.
- **Rate.** The quote's HYPE/USD rate is compared with the client's own live price from Hyperliquid's order books.
  More than `maxPriceDeviationPct` apart is refused as `price_deviation`; this protects against a seller quoting a
  bad rate to ask for more HYPE. If the live price cannot be read, the call is refused as `price_unavailable`.
- **Amount.** The HYPE amount must be exactly the dollar price at the quoted rate, the asset must be HYPE and the
  decimals must match the rail (`quote_mismatch` otherwise).

Today's spend counts settled payments, payments whose outcome is unknown (for example a transfer that was broadcast
but never confirmed, thrown as `payment_pending`), and payments for skills that then failed (until the refund lands,
the money is gone). Read it with `koly.spentToday()` or `koly.spending()`.

By default spending is kept in memory. To keep the daily cap across restarts:

```ts
import { Koly, fileSpendLedger } from "@kolyagent/sdk";
new Koly({ account, ledger: fileSpendLedger("./.koly/spend.jsonl") });
```

## Payment events

```ts
const koly = new Koly({ account, onPayment: (e) => console.log(e.paidUsd, e.rail, e.transaction) });
const off = koly.on("payment", (e) => audit.write(e)); // call off() to unsubscribe
```

## Errors

Every failure is a `KolyError` with a `code` and `details`:

| Code                | Meaning                                                                    | Charged? |
| ------------------- | -------------------------------------------------------------------------- | -------- |
| `policy_exceeded`   | above the per-call cap or the daily cap (`details.limit`)                  | no       |
| `price_deviation`   | the quote's HYPE rate is too far from the live price                       | no       |
| `price_unavailable` | the live HYPE price could not be read                                      | no       |
| `quote_mismatch`    | amount, asset, decimals or recipient do not add up                         | no       |
| `invalid_input`     | the input failed validation (`details.issues`)                             | no       |
| `no_rail`           | no wallet, or no offered rail this wallet pays on                          | no       |
| `payment_failed`    | the seller refused the payment (`details.reason`, e.g. `insufficient_funds`) | no       |
| `payment_pending`   | handed over but not confirmed; check `details.transaction` before retrying  | maybe    |
| `not_found`         | unknown skill                                                              | no       |
| `trial_limit`       | the free trial allowance is used up                                        | no       |
| `skill_failed`      | a free trial run failed                                                    | no       |
| `http_error`        | any other HTTP or network failure                                          | no       |

## Options

| Option      | Default                                 | Notes                                                   |
| ----------- | --------------------------------------- | ------------------------------------------------------- |
| `baseUrl`   | `https://kolyagent.com`                   |                                                         |
| `account`   | none                                    | a viem `LocalAccount`                                   |
| `rails`     | `["hypercore", "elysium", "hyperevm"]`  | preference order                                        |
| `rpc`       | the chains' public RPCs                 | `{ elysium?: string; hyperevm?: string }`               |
| `network`   | `"mainnet"`                             | `"testnet"` uses Elysium Testnet, HyperEVM Testnet, HyperCore testnet |
| `policy`    | see above                               |                                                         |
| `priceFeed` | Hyperliquid `allMids`                   | `{ hypeUsd(): Promise<string> }`                        |
| `ledger`    | in memory                               | `fileSpendLedger(path)` or your own `SpendLedger`       |
| `retry`     | `{ attempts: 5, baseDelayMs: 1000, maxDelayMs: 8000 }` | for `settlement_pending`                  |
| `fetch`, `timeoutMs`, `onPayment`, `clients` |                    | `clients` injects ready-made viem public clients        |

## MCP server

The `koly-mcp` command runs an MCP server over stdio with four tools:

- `search_skills` (free): find skills by keywords, with prices, input schemas and examples.
- `try_skill` (free): run a skill on the free trial endpoint.
- `call_skill` (**paid**): spends HYPE from the configured wallet, within the spending limits, and returns the output,
  the payment transaction and an explorer link.
- `spending` (free): today's spend, what remains and the limits.

For any MCP client that reads an `mcpServers` JSON configuration (desktop apps, or a project-level `.mcp.json`):

```json
{
  "mcpServers": {
    "koly": {
      "command": "npx",
      "args": ["-y", "--package=@kolyagent/sdk", "koly-mcp"],
      "env": {
        "KOLY_AGENT_KEY": "0x<private key of a dedicated agent wallet>",
        "KOLY_MAX_USD_PER_CALL": "0.05",
        "KOLY_MAX_USD_PER_DAY": "1"
      }
    }
  }
}
```

Environment variables:

| Variable                   | Default                       |                                                     |
| -------------------------- | ----------------------------- | --------------------------------------------------- |
| `KOLY_AGENT_KEY`        | none                          | without it only the free tools work                 |
| `KOLY_BASE_URL`         | `https://kolyagent.com`         |                                                     |
| `KOLY_MAX_USD_PER_CALL` | `0.10`                        |                                                     |
| `KOLY_MAX_USD_PER_DAY`  | `2`                           |                                                     |
| `KOLY_RAILS`            | `hypercore,elysium,hyperevm`  | comma-separated preference                          |
| `KOLY_RPC_ELYSIUM`, `KOLY_RPC_HYPEREVM` | public RPCs |                                                   |
| `KOLY_SPEND_FILE`       | `~/.koly/spend.jsonl`      | keeps the daily cap across restarts; `memory` to disable |

The server never prints the key and removes it from its environment after reading it. Logs go to stderr.

To embed the server in your own process:

```ts
import { Koly } from "@kolyagent/sdk";
import { createMcpServer } from "@kolyagent/sdk/mcp";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

await createMcpServer(new Koly({ account })).connect(new StdioServerTransport());
```

## Security notes

- **Use a dedicated wallet with a small balance.** The key signs payments without asking anyone. Fund it with what
  you are willing to lose, on the rails you use (HYPE on HyperCore spot, Elysium or HyperEVM), and top it up as needed.
- Never reuse a wallet that holds other funds, and never commit the key. Pass it through the environment or a secret
  manager.
- Keep `maxUsdPerCall` and `maxUsdPerDay` tight. The caps are enforced in the client, before signing, so they hold
  even against a misbehaving server; the rate check stops a quote that prices HYPE badly.
- An EVM payment is a signed transfer to the seller for the exact amount with no calldata, and a HyperCore payment is
  a `spotSend` of exactly the quoted HYPE amount. Neither grants any allowance or approval.
- With `KOLY_SPEND_FILE` (on by default for the MCP server) the daily cap survives restarts. Running several
  processes on one wallet means several separate caps.
- An MCP client decides when to call tools. If you want a person to approve each payment, configure your client to
  ask before running `call_skill`.

## Development

```sh
node --test test/*.test.ts   # local server over the real facilitator and fake chains
npx tsc -p tsconfig.json
```
