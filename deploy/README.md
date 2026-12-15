# Deploying Koly

One container serves the site and the API (`Dockerfile` at the repository root, Next.js standalone output, Node 26,
non-root user). Payment and refund records live in `/data` as append-only JSON Lines: mount a persistent volume
there and back it up. Losing it would let an already-used quote or transaction be presented again.

## Before going live

1. **Payment address.** Choose the address that receives HYPE on Elysium, HyperEVM and HyperCore
   (`KOLY_PAY_TO`). The same key controls it everywhere. Fund it once on HyperCore before launch, so the first
   buyer is not the one creating the account there, and check Hyperliquid's current rules for new-account sends.
2. **Quote key.** `KOLY_QUOTE_KEY`: 32+ random bytes, hex. Keep it stable: changing it invalidates quotes in
   flight (at most two minutes' worth).
3. **Refunds (optional).** `KOLY_REFUND_KEY` is the private key of `KOLY_PAY_TO`; the server uses it only to
   send a refund when a paid skill fails. Without it refunds are queued in `/data/refunds.jsonl`. If you set it,
   sweep the balance to cold storage regularly so the hot key never holds much.
4. **Free runs.** `KOLY_TRIAL_PER_DAY` (default 5) sets the free runs per client IP per UTC day; `0` turns them
   off. Free runs use the same rules as paid ones but get no third-party API keys, so they never spend on them.
5. **Testnet first.** `KOLY_NETWORK=testnet` moves the three payment rails to Elysium testnet (99801), HyperEVM
   testnet (998) and Hyperliquid testnet. Skills still read mainnet data.

## Coolify (shared VPS)

- New resource → Docker Compose → this repository, compose file `deploy/docker-compose.yml`.
- Set the domain to `kolyagent.com` (and `www` redirect) in Coolify; it issues the certificate through its Traefik.
- Put every variable from `.env.example` in Coolify's environment settings. Mark keys as secrets.
- `KOLY_TRUST_PROXY_HOPS=1` (Traefik is the only proxy in front of the container).
- Touch nothing else on the server: this stack has its own network and volume.

## Checks after deploy

```sh
curl -s https://kolyagent.com/api/v1/status
curl -s https://kolyagent.com/api/v1/catalog | head -c 400
curl -si -X POST https://kolyagent.com/api/v1/skills/phylax/recipient-check -H 'content-type: application/json' -d '{"address":"0x5555555555555555555555555555555555555555"}' | head -5   # expect 402
```

Then make one real paid call per rail with a small balance (the SDK in `packages/sdk` or the site's console), and
confirm each payment on its explorer.

## Contracts

`contracts/` (Foundry) holds the listings registry and the receipt-anchoring contract. They are not needed for the
API to run. Deploying them to Elysium mainnet costs gas and is a separate, explicit step: see `contracts/README.md`.
