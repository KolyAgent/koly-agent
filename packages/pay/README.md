# @kolyagent/pay

Pay-per-call in HYPE over x402 v2, on three rails:

| Rail | Network id | Payment |
| --- | --- | --- |
| Elysium | `eip155:99901` | a native HYPE transfer, sent by the buyer or signed for the server to broadcast |
| HyperEVM | `eip155:999` | the same, on HyperEVM |
| HyperCore | `hypercore:mainnet` | a signed `spotSend` of HYPE, submitted by the server |

Most people want [`@kolyagent/sdk`](https://www.npmjs.com/package/@kolyagent/sdk), which uses this package to pay for
Koly skills. Use this one directly to pay an x402 v2 endpoint that quotes HYPE, or to build a seller.

## Entry points

- `@kolyagent/pay`: browser-safe. Rail definitions (`MAINNET_RAILS`, `TESTNET_RAILS`), amount helpers, header
  encoding, `pickRequirement`, the buyer helpers `signNativeTxPayment`, `sendNativeTxPayment` and
  `signSpotSendPayment`, and a Hyperliquid price feed.
- `@kolyagent/pay/server`: Node only. The facilitator that seals quotes, verifies and settles payments, and the payment
  stores (in memory, or a JSON Lines file).

## Paying a 402 answer

```ts
import { decodeHeader, encodeHeader, pickRequirement, signSpotSendPayment, type PaymentRequired } from "@kolyagent/pay";

const first = await fetch(url, { method: "POST", body });
const required = (await first.json()) as PaymentRequired;
const req = pickRequirement(required, ["hypercore"]);
const payload = await signSpotSendPayment(req!, signer, { signatureChainId: 42161 });
const paid = await fetch(url, { method: "POST", body, headers: { "PAYMENT-SIGNATURE": encodeHeader(payload) } });
const settle = decodeHeader(paid.headers.get("PAYMENT-RESPONSE"));
```

Check the quoted amount against your own price before signing; `@kolyagent/sdk` does this for you.

Requires Node 22 or later. MIT licensed.
