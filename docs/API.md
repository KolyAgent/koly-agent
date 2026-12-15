# Koly HTTP API (v1)

Base URL in production: `https://kolyagent.com`. Local development: `http://localhost:3000`.

All bodies are JSON. Amounts in payment requirements are strings of base units. Prices are US dollars, quoted in
HYPE at the live Hyperliquid price when a call is requested.

## Discovery

### `GET /api/v1/catalog`

```json
{
  "agents": [
    {
      "id": "phylax",
      "name": "Phylax",
      "tagline": "…",
      "description": "…",
      "skills": [
        {
          "id": "phylax/recipient-check",
          "name": "Recipient check",
          "summary": "…",
          "description": "…",
          "priceUsd": "0.003",
          "inputSchema": { "type": "object", "…": "JSON Schema (draft 2020-12)" },
          "example": { "address": "0x5555555555555555555555555555555555555555" },
          "endpoint": "/api/v1/skills/phylax/recipient-check"
        }
      ]
    }
  ],
  "rails": [
    { "id": "elysium", "network": "eip155:99901", "label": "HYPE on Elysium" },
    { "id": "hyperevm", "network": "eip155:999", "label": "HYPE on HyperEVM" },
    { "id": "hypercore", "network": "hypercore:mainnet", "label": "HYPE on HyperCore" }
  ],
  "hypeUsd": "61.44"
}
```

## Calling a paid skill

### `POST /api/v1/skills/{agent}/{skill}`

Body: the skill's input object.

1. The input is validated first. An invalid input answers **400** and nothing is charged:
   `{ "error": { "code": "invalid_input", "message": "…", "issues": [{ "path": "address", "message": "…" }] } }`
2. Without a `PAYMENT-SIGNATURE` header the server answers **402** with the `PaymentRequired` object
   (`packages/pay/src/types.ts`) as the JSON body and, base64-encoded, in the `PAYMENT-REQUIRED` header. `accepts`
   has one requirement per rail (Elysium, HyperEVM, HyperCore), each with its own sealed quote, valid 120 s.
3. The buyer picks one requirement, pays it, and repeats the same request with `PAYMENT-SIGNATURE:
   base64(JSON PaymentPayload)`. The payload is one of:
   - `{ "transaction": "0x…" }`: a signed, unsent HYPE transfer (agents with a local key; EVM rails);
   - `{ "transactionHash": "0x…" }`: a transfer the buyer already sent with the quote id as calldata (browser
     wallets; EVM rails);
   - `{ "action": {…spotSend}, "signature": { "r", "s", "v" } }`: a signed HyperCore spotSend (HyperCore rail).
4. The server settles the payment, then runs the skill. **200** body:

```json
{
  "ok": true,
  "skill": "phylax/recipient-check",
  "output": { "…": "skill-specific" },
  "ms": 812,
  "payment": { "network": "eip155:99901", "transaction": "0x…", "amount": "…", "payer": "0x…", "explorer": "https://…" }
}
```

   The settlement result is also in the `PAYMENT-RESPONSE` header (base64 JSON `SettleResult`).
5. A payment that fails answers **402** again, with `error` set to the reason code (`quote_expired`,
   `insufficient_funds`, `invalid_nonce`, …) and fresh requirements.
   `settlement_pending` means the transfer was broadcast but not confirmed yet: send the same header again.
6. If the skill fails after the payment settled, the answer is **502** with `ok: false`, the error, the payment, and
   `refund` (`{ "status": "sent" | "queued", "transaction"?: "0x…" }`): the same amount goes back to the payer on the
   same rail.

Every skill works out its answer with fixed rules applied to live public data. No language model writes, scores or
labels any part of an answer. Each skill's `description` in the catalog names the sources it reads.

## Free trial

### `POST /api/v1/try/{agent}/{skill}`

Same body and same rules as the paid call, at most 5 runs per IP per UTC day (`KOLY_TRIAL_PER_DAY`). Sources
that need an API key on the server are skipped.
**200** with the same body shape minus `payment`; **429** when the allowance is used up.

## Health

### `GET /api/v1/status`

`{ "ok": true, "network": "mainnet", "rails": { "elysium": { "block": 24523770 }, "hyperevm": { "block": … }, "hypercore": { "ok": true } }, "hypeUsd": "61.44", "payments": true, "freeRunsPerDay": 5, "refundsQueued": 0 }`
