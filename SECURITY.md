# Security policy

Koly Agent takes payments and reads wallets, so security reports get priority over feature work.

## Reporting a vulnerability

Report privately through GitHub: open [a private security advisory](https://github.com/KolyAgent/koly-agent/security/advisories/new) (the repository's **Security** tab, then **Report a vulnerability**). Do not open a public issue for a security problem.

GitHub's guide to [privately reporting a vulnerability](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability) explains the form.

Please include:

- what an attacker can do, and what it costs the victim;
- the steps or a request that reproduces it;
- the commit or the live URL you tested against.

You will get an answer within three working days. A confirmed problem is fixed before it is disclosed, and the report is credited in the fix unless you ask otherwise.

## Scope

In scope:

- the web app and HTTP API (`apps/web`), including the payment and refund flow;
- the payment library (`packages/pay`), the SDK and MCP server (`packages/sdk`) and the skills (`packages/skills`);
- the contracts in `contracts/src`.

Out of scope:

- third-party services the skills read (Hyperliquid, RPC providers, news feeds);
- findings that need a compromised wallet, browser or server;
- rate limits on the free trial, unless they let someone spend another person's funds.

## How the code protects funds

- The server never holds a private key for buyers. Buyers sign each payment in their own wallet.
- Payment quotes are signed with a server key (`KOLY_QUOTE_KEY`) and expire after 120 seconds.
- Each payment is settled once: a replayed payment is rejected.
- Keys and tokens are read from the environment only. `.env` files are never committed.
