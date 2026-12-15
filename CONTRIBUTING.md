# Contributing to Koly Agent

Thanks for helping. This guide covers how to set up the repository, what a change needs before review, and how to add
a skill.

## Set up

You need Node 22.18 or newer (Node runs the TypeScript sources directly) and, for the contracts,
[Foundry](https://book.getfoundry.sh/).

```sh
npm ci
npm run check        # lint, typecheck and every workspace's tests
npm run dev -w @kolyagent/web
```

Copy `.env.example` to `apps/web/.env.local` for local settings. Without `KOLY_PAY_TO` the server runs the free trial
only, so no wallet is needed to work on the site or the skills.

Contracts:

```sh
git submodule update --init --depth 1   # forge-std and OpenZeppelin, once
cd contracts
forge fmt --check && forge build && forge test
```

## Before you open a pull request

- `npm run check` passes, and `forge test` passes if you touched `contracts/`.
- New behaviour has a test next to the code it covers (`test/*.test.ts` in each workspace). Tests use fakes for the
  network: no test may call a live service. Live checks belong in `packages/skills/e2e`.
- `npm audit --audit-level=moderate` stays clean. Add a dependency only when the standard library or an existing
  dependency cannot do the job.
- User-facing text is plain English in sentence case. It says what a thing does, not how it is built.
- One logical change per pull request, with a description of what changed and why.

## Adding or changing a skill

A skill lives in `packages/skills/src/agents/<agent>/`. Each one:

1. declares its input with a zod schema, its price in dollars and its time limit;
2. reads only the public sources it names in its description;
3. works out its answer with fixed rules: no language model writes, scores or labels any part of an answer;
4. fails with a `SkillError` and one of the codes in `packages/skills/src/types.ts` (`invalid_input`, `not_found`,
   `upstream_unavailable`, `timeout`), so callers get a typed error and paid runs that fail are refunded.

When a rule or threshold changes, update the matching notes in `docs/research/` and record a fresh sample with
`node scripts/record-samples.ts <agent>/<skill>`. The site publishes both.

## Security

Never commit a private key, an `.env` file or a token. Report a vulnerability privately as described in
[SECURITY.md](SECURITY.md), not in an issue.

## Conduct

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

## License

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).
