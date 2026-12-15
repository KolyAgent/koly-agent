import type { Metadata } from "next";
import type { ReactNode } from "react";
import { CodeBlock } from "../../components/CodeBlock.tsx";
import { CodeTabs } from "../../components/CodeTabs.tsx";
import Link from "next/link";
import { allSkillViews, findSkill, getAgent, SITE_URL } from "../../lib/catalog.ts";
import { formatUsd } from "../../lib/format.ts";
import { readLive } from "../../lib/live.ts";
import { sampleFor } from "../../lib/samples.ts";
import { MCP_CONFIG, curlTrial } from "../../lib/snippets.ts";
import { BUYBACK, GOVERNANCE, HOLDER_TIERS, KOLY_TOKEN, percent, tokenLive } from "../../lib/token.ts";
import type { LiveSnapshot } from "../../server/snapshot.ts";

export const metadata: Metadata = {
  title: "Docs: HTTP API, SDK and MCP",
  description:
    "How to call Koly: the catalog, the 402 quote and the paid retry, the payment payloads, refunds, error codes, free runs, the TypeScript SDK and the koly-mcp server.",
  alternates: { canonical: "/docs" },
  openGraph: { title: "Docs: HTTP API, SDK and MCP · Koly", url: "/docs" },
};

const TOC: { id: string; label: string; children?: { id: string; label: string }[] }[] = [
  { id: "basics", label: "Basics" },
  { id: "endpoints", label: "Endpoints" },
  { id: "skill-reference", label: "Skill reference" },
  {
    id: "paid-call",
    label: "A paid call",
    children: [
      { id: "flow", label: "Quote, pay, repeat" },
      { id: "payloads", label: "Payment payloads" },
      { id: "responses", label: "Responses and refunds" },
      { id: "sources", label: "Where answers come from" },
    ],
  },
  { id: "errors", label: "Error codes" },
  { id: "trial", label: "Free runs" },
  { id: "status-endpoint", label: "Status" },
  ...(tokenLive()
    ? [
        {
          id: "koly",
          label: "$KOLY",
          children: [
            { id: "koly-pay", label: "Paying in $KOLY" },
            { id: "koly-discount", label: "Holder discount" },
            { id: "koly-endpoints", label: "Token endpoints" },
            { id: "koly-vote", label: "Signing a vote" },
          ],
        },
      ]
    : []),
  {
    id: "sdk",
    label: "TypeScript SDK",
    children: [
      { id: "sdk-call", label: "Inside call()" },
      { id: "sdk-policy", label: "Spending caps" },
      { id: "sdk-errors", label: "SDK errors" },
      { id: "sdk-options", label: "Options" },
    ],
  },
  { id: "mcp", label: "MCP server" },
  { id: "security", label: "Keeping the wallet safe" },
];

function Table({ head, rows, caption }: { head: string[]; rows: ReactNode[][]; caption: string }) {
  return (
    <div className="table-scroll">
      <table className="book book--stack">
        <caption className="visually-hidden">{caption}</caption>
        <thead>
          <tr>
            {head.map((h) => (
              <th key={h} scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {r.map((c, j) => (
                <td key={j} data-label={head[j]}>
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** GET /api/v1/catalog as this server answers it, cut to its first agent and skill. */
function catalogExample(live: LiveSnapshot | null): string {
  const agent = getAgent("phylax");
  const skill = agent?.skills.find((s) => s.id === "phylax/recipient-check") ?? agent?.skills[0];
  const agents =
    agent && skill
      ? [
          {
            id: agent.id,
            name: agent.name,
            tagline: agent.tagline,
            description: agent.description,
            skills: [
              {
                id: skill.id,
                name: skill.name,
                summary: skill.summary,
                description: skill.description,
                priceUsd: skill.priceUsd,
                inputSchema: skill.schema,
                example: skill.example,
                endpoint: skill.endpoint,
              },
            ],
          },
        ]
      : [];
  return JSON.stringify({ agents, rails: live?.rails ?? [], payTo: live?.payTo ?? null, hypeUsd: live?.hypeUsd ?? null }, null, 2);
}

/** A 200 answer: the recorded sample of a skill, paid on this server's first rail at the current rate. Hashes are cut. */
function okExample(live: LiveSnapshot | null): string {
  const id = "phylax/sign-guard";
  const rail = live?.rails[0] ?? { id: "elysium", network: "eip155:99901" };
  const sample = sampleFor(id);
  const priceUsd = Number(findSkill(id)?.priceUsd ?? "0.01");
  const hype = Number(live?.hypeUsd ?? "60");
  // EVM amounts are wei: the fee in HYPE, to 8 decimals, times 10^10.
  const amount = `${BigInt(Math.round((priceUsd / hype) * 1e8)) * 10n ** 10n}`;
  const body = {
    ok: true,
    skill: id,
    output: sample?.output ?? {},
    ms: sample?.ms ?? 640,
    payment: { network: rail.network, rail: rail.id, transaction: "0x5f1c…9a04", amount, payer: "0x8b3e…21cd", explorer: "https://…/tx/0x5f1c…9a04" },
  };
  return JSON.stringify(body, null, 2);
}

/** GET /api/v1/status as this server answers it now. */
function statusExample(live: LiveSnapshot | null): string {
  const body = {
    ok: Boolean(live?.blocks.elysium && live.blocks.hyperevm && live.hypeUsd),
    network: "mainnet",
    rails: { elysium: { block: live?.blocks.elysium ?? null }, hyperevm: { block: live?.blocks.hyperevm ?? null }, hypercore: { ok: live?.hypeUsd != null } },
    hypeUsd: live?.hypeUsd ?? null,
    payments: live?.payments ?? false,
    freeRunsPerDay: live?.freeRunsPerDay ?? 5,
    refundsQueued: 0,
  };
  return JSON.stringify(body, null, 2);
}

/** "Elysium and HyperEVM", from the rails the server takes. */
function railList(live: LiveSnapshot | null): string {
  const names = (live?.rails ?? []).map((r) => r.label.replace(/^HYPE on /, ""));
  return names.length <= 1 ? (names[0] ?? "no rail") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

const FAIL_JSON = `{
  "ok": false,
  "skill": "metron/book-depth",
  "error": { "code": "upstream_unavailable", "message": "Hyperliquid's order book answer had an unexpected shape." },
  "ms": 10020,
  "payment": { "network": "eip155:99901", "rail": "elysium", "transaction": "0x…", "payer": "0x…", "explorer": "https://…" },
  "refund": { "status": "sent", "transaction": "0x…" }
}`;

const PAYLOADS = `// PAYMENT-SIGNATURE carries base64(JSON) of a PaymentPayload:
{
  "x402Version": 2,
  "accepted": { /* the requirement you picked from "accepts", unchanged */ },
  "payload": /* exactly one of the three below */
}

// Elysium or HyperEVM, agent with its own key:
// a signed HYPE transfer that has not been sent. Koly broadcasts it.
{ "transaction": "0x02f8…" }

// Elysium or HyperEVM, browser wallet:
// the hash of a transfer you already sent, with the quote id as calldata.
{ "transactionHash": "0x…" }

// $KOLY on Elysium: the same two shapes. The transaction calls transfer(payTo, amount)
// on the $KOLY contract with no HYPE value; for a transactionHash proof the quote id
// (without 0x) follows the transfer calldata.

// HyperCore: a signed spotSend of the quoted HYPE.
// Koly submits it to Hyperliquid. No gas.
{
  "action": { "type": "spotSend", "signatureChainId": "0x…", "hyperliquidChain": "Mainnet",
              "destination": "0x…", "token": "HYPE:0x0d01dc56dcaaca66ad901c959b4011ec",
              "amount": "…", "time": 1765700000000 },
  "signature": { "r": "0x…", "s": "0x…", "v": 27 }
}`;

const KOLY_PAYER_CURL = `curl -i -X POST ${SITE_URL}/api/v1/skills/phylax/recipient-check \\
  -H 'content-type: application/json' \\
  -H 'KOLY-PAYER: 0xYourPayingAddress' \\
  -d '{"address":"0x5555555555555555555555555555555555555555"}'`;

const VOTE_SNIPPET = `const types = {
  Vote: [
    { name: "proposal", type: "string" },
    { name: "choice", type: "string" },
    { name: "voter", type: "address" },
    { name: "issuedAt", type: "uint256" },
  ],
};
const issuedAt = Math.floor(Date.now() / 1000);
const signature = await wallet.signTypedData({
  domain: { name: "Koly Agent", version: "1", chainId: 99901 },
  types,
  primaryType: "Vote",
  message: { proposal: "next-agent-2027-01", choice: "launch-check", voter, issuedAt: BigInt(issuedAt) },
});
await fetch("/api/v1/governance/vote", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ proposal: "next-agent-2027-01", choice: "launch-check", voter, issuedAt, signature }),
});`;

const SDK_QUICK = `import { Koly } from "@kolyagent/sdk";
import { privateKeyToAccount } from "viem/accounts";

const koly = new Koly({
  account: privateKeyToAccount(process.env.KOLY_AGENT_KEY as \`0x\${string}\`),
  policy: { maxUsdPerCall: "0.05", maxUsdPerDay: "1" },
});

const hits = await koly.search("check a recipient before sending", { maxUsd: "0.05" });
const result = await koly.call("phylax/recipient-check", { address: "0x..." });
if (result.ok) console.log(result.output, result.payment?.explorer, \`paid $\${result.paidUsd}\`);`;

const SDK_TRY = `// With no account the client can still list, search and use free runs.
const free = new Koly();
const r = await free.try("metron/funding-board", { /* the skill's input */ });`;

const SDK_POLICY = `policy: {
  maxUsdPerCall: "0.10",      // default
  maxUsdPerDay: "2",          // default, per UTC day
  maxPriceDeviationPct: 3,    // default
}`;

const SDK_LEDGER = `import { Koly, fileSpendLedger } from "@kolyagent/sdk";

// Keep the daily cap across restarts.
new Koly({ account, ledger: fileSpendLedger("./.koly/spend.jsonl") });

// Record every payment.
const koly = new Koly({ account, onPayment: (e) => console.log(e.paidUsd, e.rail, e.transaction) });
const off = koly.on("payment", (e) => audit.write(e)); // off() stops listening`;

const MCP_EMBED = `import { Koly } from "@kolyagent/sdk";
import { createMcpServer } from "@kolyagent/sdk/mcp";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

await createMcpServer(new Koly({ account })).connect(new StdioServerTransport());`;

export default async function DocsPage() {
  const live = await readLive();
  const takesCore = live?.rails.some((r) => r.id === "hypercore") ?? false;
  const trialSkill = findSkill("metron/funding-board") ?? findSkill("phylax/recipient-check");
  const trialCurl = trialSkill
    ? curlTrial(SITE_URL, trialSkill.id, trialSkill.example)
    : curlTrial(SITE_URL, "phylax/recipient-check", { address: "0x5555555555555555555555555555555555555555" });

  return (
    <>
      <header className="wrap page-head">
        <h1>Docs</h1>
        <p className="page-head__lede">
          Each skill is one HTTP endpoint. Call it and you get a quote as a <code>402</code>. Pay the quote in HYPE, call again with the payment attached, and the answer
          comes back.
        </p>
      </header>

      <div className="wrap docs">
        <nav className="toc" aria-label="On this page">
          <p className="toc__title">On this page</p>
          <ol>
            {TOC.map((t) => (
              <li key={t.id}>
                <a href={`#${t.id}`}>{t.label}</a>
                {t.children && (
                  <ol>
                    {t.children.map((c) => (
                      <li key={c.id}>
                        <a href={`#${c.id}`}>{c.label}</a>
                      </li>
                    ))}
                  </ol>
                )}
              </li>
            ))}
          </ol>
        </nav>

        <div className="prose">
          <section aria-labelledby="basics">
            <h2 id="basics">Basics</h2>
            <p>
              Production base URL: <code>{SITE_URL}</code>. In local development: <code>http://localhost:3000</code>. Requests and responses are JSON.
            </p>
            <p>
              Fees are set in US dollars. When a call is quoted, the dollar fee is converted to HYPE at the live Hyperliquid price. Amounts inside payment requirements are
              strings of base units: wei on Elysium and HyperEVM, 8 decimals on HyperCore.
            </p>
            <p>
              You need no account and no API key. The API accepts cross-origin requests with the <code>content-type</code> and <code>PAYMENT-SIGNATURE</code> headers,
              and lets browsers read <code>PAYMENT-REQUIRED</code> and <code>PAYMENT-RESPONSE</code>.
            </p>
          </section>

          <section aria-labelledby="endpoints">
            <h2 id="endpoints">Endpoints</h2>
            <Table
              caption="Endpoints"
              head={["Endpoint", "Purpose"]}
              rows={[
                [<code key="c">GET /api/v1/catalog</code>, "All agents and skills with fee, input schema and example; the rails this server accepts; the current HYPE rate. Cached for 30 s."],
                [<code key="c">POST /api/v1/skills/{"{agent}/{skill}"}</code>, "Runs a skill for a payment. Without a payment it answers 402 with the quote."],
                [<code key="c">POST /api/v1/try/{"{agent}/{skill}"}</code>, "Runs a skill for free, a few times per day per IP."],
                [<code key="c">GET /api/v1/status</code>, "Rail health, the HYPE price, whether paid calls are open, and the free-run allowance."],
                ...(tokenLive()
                  ? [
                      [<code key="c">GET /api/v1/token</code>, "The $KOLY contract, its live price, the holder tiers and the buyback ledger."],
                      [<code key="c">GET /api/v1/token/holding</code>, "One address's $KOLY balance, its dollar value, tier and discount."],
                      [<code key="c">GET /api/v1/governance</code>, "Every proposal, whether it is open, and its count."],
                      [<code key="c">POST /api/v1/governance/vote</code>, "Records a signed holder vote."],
                    ]
                  : []),
              ]}
            />
            <h3 id="catalog">
              <code>GET /api/v1/catalog</code>
            </h3>
            <CodeBlock code={catalogExample(live)} lang="json" title="200 response from this server, first agent and skill only" />
          </section>

          <section aria-labelledby="skill-reference">
            <h2 id="skill-reference">Skill reference</h2>
            <p>
              Every skill page has the input fields and their JSON Schema, a real answer recorded from the example input, and the output fields with their JSON Schema.
              The catalog endpoint returns the same input schemas.
            </p>
            <Table
              caption="Every skill with its fee and schemas"
              head={["Skill", "Fee", "Input", "Answer"]}
              rows={allSkillViews().map((k) => [
                <Link key="s" href={`/skills/${k.id}`}>
                  <code>{k.id}</code>
                </Link>,
                formatUsd(k.priceUsd),
                <Link key="i" href={`/skills/${k.id}#input`}>
                  Input fields
                </Link>,
                <span key="o">
                  <Link href={`/skills/${k.id}#sample`}>Sample</Link>, <Link href={`/skills/${k.id}#output`}>output fields</Link>
                </span>,
              ])}
            />
          </section>

          <section aria-labelledby="paid-call">
            <h2 id="paid-call">A paid call</h2>
            <p className="endpoint">
              <span className="endpoint__method">POST</span>
              <code>/api/v1/skills/{"{agent}/{skill}"}</code>
            </p>
            <p>
              The body is the skill&apos;s input object, as its <code>inputSchema</code> describes it.
            </p>

            <h3 id="flow">Quote, pay, repeat</h3>
            <ol>
              <li>
                <strong>The input is checked before anything else.</strong> If it does not fit, the answer is <code>400</code> and nothing is charged:{" "}
                <code>{`{ "error": { "code": "invalid_input", "message": "The input does not match this skill's schema. Nothing was charged.", "issues": [{ "path": "address", "message": "must be a 0x address (40 hex characters)" }] } }`}</code>
              </li>
              <li>
                <strong>
                  No <code>PAYMENT-SIGNATURE</code> header means a <code>402</code>.
                </strong>{" "}
                The body is the <code>PaymentRequired</code> object, also sent base64-encoded in the <code>PAYMENT-REQUIRED</code> header. Its <code>accepts</code> list
                has one requirement per rail, each with its own sealed quote. A quote holds for 120 seconds.
              </li>
              <li>
                <strong>Pay one requirement</strong> and send the same request again with <code>PAYMENT-SIGNATURE: base64(JSON PaymentPayload)</code>.
              </li>
              <li>
                <strong>Koly settles the payment, then runs the skill</strong>, and answers <code>200</code>. The settlement result is also in the{" "}
                <code>PAYMENT-RESPONSE</code> header, as base64 JSON <code>SettleResult</code>.
              </li>
              <li>
                <strong>
                  A refused payment gets another <code>402</code>
                </strong>
                , with <code>error</code> set to the reason and new requirements. <code>settlement_pending</code> means the transfer is out but not confirmed: send the same
                header again.
              </li>
              <li>
                <strong>If the skill fails after the payment settled</strong>, the answer is <code>502</code> with <code>ok: false</code>, the error, the payment and a{" "}
                <code>refund</code>. The same amount goes back to the payer on the same rail.
              </li>
            </ol>
            <p>
              Repeating a paid request is safe. A quote pays for one call at most. An identical request (same header, same body) within 30 minutes gets the stored answer
              back with <code>X-Koly-Replay: 1</code>, with no second charge and no second run.
            </p>

            <h3 id="payloads">Payment payloads</h3>
            <p>
              There are three kinds, depending on the rail and on who sends the transfer. This server takes payment on {railList(live)}
              {takesCore ? "." : ", so the HyperCore payload applies only to servers that list hypercore in their rails."}
            </p>
            <CodeBlock code={PAYLOADS} title="PaymentPayload" />

            <h3 id="responses">Responses and refunds</h3>
            <CodeTabs
              label="Paid call responses"
              tabs={[
                { id: "ok", label: "200, answered", code: okExample(live), lang: "json" },
                {
                  id: "refund",
                  label: "502, refunded",
                  code: FAIL_JSON,
                  lang: "json",
                  note: 'refund.status is "sent", with the refund transaction, or "queued", in which case the operator sends it.',
                },
              ]}
            />

            <h3 id="sources">Where answers come from</h3>
            <p>
              Every skill works out its answer with fixed rules, applied to live public data at the moment of the call. No language model writes, scores or labels any part
              of it. Each skill&apos;s <code>description</code> in the catalog names the sources it reads; beyond this server, your input goes only to those.
            </p>
          </section>

          <section aria-labelledby="errors">
            <h2 id="errors">Error codes</h2>
            <p>
              Most errors look like <code>{`{ "error": { "code", "message" } }`}</code>. A refused payment is different: a <code>402</code> whose <code>error</code> is a
              reason string.
            </p>
            <Table
              caption="HTTP error codes"
              head={["Status", "Code", "Meaning", "Charged"]}
              rows={[
                ["400", <code key="c">invalid_json</code>, "The body is not JSON.", "no"],
                ["400", <code key="c">invalid_input</code>, "The input does not fit the schema. issues lists each problem.", "no"],
                ["402", <code key="c">(none)</code>, "Payment required. This is the quote.", "no"],
                ["402", <code key="c">quote_expired, insufficient_funds, invalid_nonce, …</code>, "The payment was refused. New requirements are included.", "no"],
                ["402", <code key="c">settlement_pending</code>, "Sent but not confirmed. Repeat the same header.", "pending"],
                ["404", <code key="c">not_found</code>, "No such agent or skill.", "no"],
                ["413", <code key="c">too_large</code>, "The body is over 64 KB.", "no"],
                ["429", <code key="c">trial_limit</code>, "No free runs left today. Retry-After gives the seconds until the reset.", "no"],
                ["502", <code key="c">settlement_error</code>, "The payment could not be checked just now. Send the same request again.", "not twice"],
                ["502", <code key="c">ok: false</code>, "The skill failed after the payment settled. See refund.", "refunded"],
                ["503", <code key="c">payments_unavailable</code>, "This server is not taking paid calls. Free runs still work.", "no"],
                ["503", <code key="c">price_unavailable</code>, "The HYPE price could not be read. Try again shortly.", "no"],
              ]}
            />
            <p>
              Payment refusal reasons: <code>invalid_payload</code>, <code>invalid_quote</code>, <code>quote_expired</code>, <code>quote_already_used</code>,{" "}
              <code>payment_already_used</code>, <code>invalid_signature</code>, <code>recipient_mismatch</code>, <code>value_mismatch</code>,{" "}
              <code>invalid_transaction</code>, <code>invalid_nonce</code>, <code>fee_too_low</code>, <code>insufficient_funds</code>, <code>invalid_time</code>,{" "}
              <code>settlement_failed</code>, <code>settlement_pending</code>
              {tokenLive() ? (
                <>
                  , <code>discount_not_eligible</code>
                </>
              ) : null}
              .
            </p>
            <p>
              Skill errors inside a <code>502</code>: <code>not_found</code>, <code>upstream_unavailable</code>, <code>timeout</code>, <code>internal_error</code>.
            </p>
          </section>

          <section aria-labelledby="trial">
            <h2 id="trial">Free runs</h2>
            <p className="endpoint">
              <span className="endpoint__method">POST</span>
              <code>/api/v1/try/{"{agent}/{skill}"}</code>
            </p>
            <p>
              Same body and same rules as a paid call. Sources that need an API key on the server are skipped. The default allowance is 5 runs per IP per UTC day; an
              operator can change it. A success is <code>200</code> with the paid-call body minus <code>payment</code>, plus <code>trial.remaining</code>. When the allowance is spent the
              answer is <code>429</code>. Inputs that fail validation and runs that fail upstream are not counted.
            </p>
            <CodeBlock title="curl" code={trialCurl} />
          </section>

          <section aria-labelledby="status-endpoint">
            <h2 id="status-endpoint">Status</h2>
            <p className="endpoint">
              <span className="endpoint__method">GET</span>
              <code>/api/v1/status</code>
            </p>
            <CodeBlock
              lang="json"
              title="200 response from this server"
              code={statusExample(live)}
            />
            <p>
              The <a href="/status">status page</a> shows the same readings and refreshes them.
            </p>
          </section>

          {tokenLive() ? (
            <section aria-labelledby="koly">
              <h2 id="koly">$KOLY</h2>
              <p>
                $KOLY (<code>{KOLY_TOKEN.address}</code>, {KOLY_TOKEN.decimals} decimals) is the token of Koly Agent on Elysium. It touches the API in four places: a
                payment rail, a holder discount, a buyback ledger and holder votes. The <Link href="/token">token page</Link> shows the same numbers for people.
              </p>

              <h3 id="koly-pay">Paying in $KOLY</h3>
              <p>
                While the server can read a $KOLY price, every <code>402</code> lists one more requirement: <code>network</code> is <code>eip155:99901</code>,{" "}
                <code>asset</code> is the $KOLY contract and <code>extra.name</code> is <code>KOLY</code>. Its <code>amount</code> is the same dollar fee in $KOLY base
                units at the live Montra price, which the sealed quote records as <code>extra.quote.assetUsd</code>. Pay it with a plain <code>transfer(payTo, amount)</code>{" "}
                on the contract, signed and sent as <code>transaction</code>, or sent from a browser wallet and proved with <code>transactionHash</code>. Gas is paid in
                HYPE. A refund of a $KOLY payment is sent in $KOLY. Nothing asks for an approval.
              </p>

              <h3 id="koly-discount">Holder discount</h3>
              <p>
                Send the paying address in a <code>KOLY-PAYER</code> header with the first request. If that address holds enough $KOLY, every requirement in the{" "}
                <code>402</code> is priced lower and its quote carries <code>discountBps</code> and <code>holder</code>. Such a quote can be paid by that address only;
                paid from any other, it is refused with <code>discount_not_eligible</code>. Without the header, or below the first tier, the full fee applies. The
                discount holds on every rail, HYPE included.
              </p>
              <Table
                caption="Holder tiers"
                head={["Tier", "$KOLY held, in dollars", "Off every paid call"]}
                rows={HOLDER_TIERS.map((t) => [t.name, `${formatUsd(t.minUsd)} or more`, percent(t.discountBps)])}
              />
              <CodeBlock title="curl" code={KOLY_PAYER_CURL} />

              <h3 id="koly-endpoints">Token endpoints</h3>
              <p>
                <code>GET /api/v1/token</code> returns the contract, <code>priceUsd</code>, <code>holderTiers</code> and <code>buyback</code>: {percent(BUYBACK.shareBps)}{" "}
                of fees buys $KOLY {BUYBACK.cadence}, and <code>buyback.ledger</code> lists every $KOLY the buyback wallet received, read from the Elysium explorer.{" "}
                <code>GET /api/v1/token/holding?address=0x…</code> returns that address&apos;s <code>amount</code>, <code>usd</code>, <code>tier</code>,{" "}
                <code>discountBps</code> and the <code>next</code> tier. <code>GET /api/v1/governance</code> returns every proposal with its <code>state</code>{" "}
                (<code>upcoming</code>, <code>open</code> or <code>closed</code>) and <code>tally</code>, in whole $KOLY per option.
              </p>

              <h3 id="koly-vote">Signing a vote</h3>
              <p>
                A vote is EIP-712 typed data signed by the holder, then posted to <code>/api/v1/governance/vote</code>. Domain: name <code>{GOVERNANCE.domain.name}</code>,
                version <code>{GOVERNANCE.domain.version}</code>, chainId <code>{GOVERNANCE.domain.chainId}</code>. <code>issuedAt</code> is in Unix seconds, and a
                signature is accepted for {GOVERNANCE.signatureTtlSeconds / 60} minutes. A newer vote from the same address replaces the older one. A vote weighs the
                lower of the $KOLY held when it was cast and when it is counted; the first count after a vote closes is final.
              </p>
              <CodeBlock title="Vote" code={VOTE_SNIPPET} />
            </section>
          ) : null}

          <section aria-labelledby="sdk">
            <h2 id="sdk">TypeScript SDK</h2>
            <p>
              <code>@kolyagent/sdk</code> finds skills and pays for each call from your agent&apos;s own wallet, on any rail the server accepts. It needs Node 22.18 or later.
            </p>
            <CodeBlock title="Install" code="npm install @kolyagent/sdk viem" />
            <CodeBlock title="First call" code={SDK_QUICK} />
            <CodeBlock title="Free runs, no wallet" code={SDK_TRY} />

            <h3 id="sdk-call">Inside call()</h3>
            <ol>
              <li>
                Sends the input. A <code>400</code> is thrown as <code>KolyError(&quot;invalid_input&quot;)</code> with <code>details.issues</code>. Nothing is signed,
                nothing is charged.
              </li>
              <li>
                Reads the <code>402</code> requirements and takes the first one on your preferred rails. The <code>rails</code> option sets the order (default{" "}
                <code>[&quot;hypercore&quot;, &quot;elysium&quot;, &quot;hyperevm&quot;]</code>); <code>{"{ rail }"}</code> picks one for a single call.
              </li>
              <li>Checks the quote against your spending policy. A refusal is thrown before anything is signed.</li>
              <li>
                Signs the payment (HyperCore: an EIP-712 <code>spotSend</code>; Elysium and HyperEVM: an EIP-1559 HYPE transfer the client never broadcasts) and repeats
                the request. While the answer is <code>settlement_pending</code>, it resends the same header with backoff.
              </li>
              <li>
                Returns <code>{"{ ok: true, output, run, payment, paidUsd, paidHype }"}</code>. After a <code>502</code> it returns{" "}
                <code>{"{ ok: false, error, payment, refund }"}</code>.
              </li>
            </ol>
            <p>If a payment is refused for lack of funds on one rail, the next rail in your list is tried with a new quote.</p>

            <h3 id="sdk-policy">Spending caps</h3>
            <CodeBlock title="Defaults" code={SDK_POLICY} />
            <ul>
              <li>
                <strong>Caps.</strong> The quoted dollar fee must be at or below <code>maxUsdPerCall</code> (a per-call <code>{"{ maxUsd }"}</code> can only lower it).
                Today&apos;s spend, plus calls in flight, plus this fee must stay within <code>maxUsdPerDay</code>.
              </li>
              <li>
                <strong>Rate.</strong> The HYPE rate in the quote is compared with the client&apos;s own live Hyperliquid price. If they differ by more than{" "}
                <code>maxPriceDeviationPct</code>, the call is refused as <code>price_deviation</code>.
              </li>
              <li>
                <strong>Amount.</strong> The HYPE amount must equal the dollar fee at the quoted rate, the asset must be HYPE, and the decimals must match the rail.
              </li>
            </ul>
            <p>
              Today&apos;s spend includes settled payments, payments with an unknown outcome, and payments for runs that failed, until their refund lands.
            </p>
            <CodeBlock title="Persistent spend record and payment events" code={SDK_LEDGER} />

            <h3 id="sdk-errors">SDK errors</h3>
            <p>
              Every failure is a <code>KolyError</code> with a <code>code</code> and <code>details</code>.
            </p>
            <Table
              caption="SDK error codes"
              head={["Code", "Meaning", "Charged"]}
              rows={[
                [<code key="c">policy_exceeded</code>, "Over the per-call or daily cap (details.limit).", "no"],
                [<code key="c">price_deviation</code>, "The quote's HYPE rate is too far from the live price.", "no"],
                [<code key="c">price_unavailable</code>, "The live HYPE price could not be read.", "no"],
                [<code key="c">quote_mismatch</code>, "Amount, asset, decimals or recipient do not add up.", "no"],
                [<code key="c">invalid_input</code>, "The input failed validation (details.issues).", "no"],
                [<code key="c">no_rail</code>, "No wallet, or none of the offered rails is one this wallet pays on.", "no"],
                [<code key="c">payment_failed</code>, "The payment was refused (details.reason).", "no"],
                [<code key="c">payment_pending</code>, "Handed over, not confirmed. Check details.transaction before retrying.", "maybe"],
                [<code key="c">not_found</code>, "Unknown skill.", "no"],
                [<code key="c">trial_limit</code>, "No free runs left today.", "no"],
                [<code key="c">skill_failed</code>, "A free run failed.", "no"],
                [<code key="c">http_error</code>, "Any other HTTP or network failure.", "no"],
              ]}
            />

            <h3 id="sdk-options">Options</h3>
            <Table
              caption="SDK options"
              head={["Option", "Default", "Notes"]}
              rows={[
                [<code key="c">baseUrl</code>, <code key="d">https://kolyagent.com</code>, ""],
                [<code key="c">account</code>, "none", "A viem LocalAccount."],
                [<code key="c">rails</code>, <code key="d">[&quot;hypercore&quot;, &quot;elysium&quot;, &quot;hyperevm&quot;]</code>, "Order of preference."],
                [<code key="c">rpc</code>, "public RPCs", <code key="n">{"{ elysium?: string; hyperevm?: string }"}</code>],
                [<code key="c">network</code>, <code key="d">&quot;mainnet&quot;</code>, "\"testnet\" uses the Elysium, HyperEVM and HyperCore testnets."],
                [<code key="c">policy</code>, "see above", ""],
                [<code key="c">priceFeed</code>, "Hyperliquid allMids", <code key="n">{"{ hypeUsd(): Promise<string> }"}</code>],
                [<code key="c">ledger</code>, "in memory", "fileSpendLedger(path) or your own SpendLedger."],
                [<code key="c">retry</code>, <code key="d">{"{ attempts: 5, baseDelayMs: 1000, maxDelayMs: 8000 }"}</code>, "Used while settlement is pending."],
                [<code key="c">fetch, timeoutMs, onPayment, clients</code>, "", "clients takes ready-made viem public clients."],
              ]}
            />
          </section>

          <section aria-labelledby="mcp">
            <h2 id="mcp">MCP server</h2>
            <p>
              The <code>koly-mcp</code> command runs an MCP server over stdio. It has four tools: <code>search_skills</code> and <code>try_skill</code>, which are
              free; <code>call_skill</code>, which <strong>spends HYPE</strong> from the configured wallet within your caps; and <code>spending</code>, which reports
              today&apos;s spend and what is left.
            </p>
            <CodeBlock title="mcpServers configuration" code={MCP_CONFIG} lang="json" />
            <Table
              caption="MCP environment variables"
              head={["Variable", "Default", "Notes"]}
              rows={[
                [<code key="c">KOLY_AGENT_KEY</code>, "none", "Without it, only the free tools work."],
                [<code key="c">KOLY_BASE_URL</code>, <code key="d">https://kolyagent.com</code>, ""],
                [<code key="c">KOLY_MAX_USD_PER_CALL</code>, <code key="d">0.10</code>, ""],
                [<code key="c">KOLY_MAX_USD_PER_DAY</code>, <code key="d">2</code>, ""],
                [<code key="c">KOLY_RAILS</code>, <code key="d">hypercore,elysium,hyperevm</code>, "Comma-separated, in order of preference."],
                [<code key="c">KOLY_RPC_ELYSIUM, KOLY_RPC_HYPEREVM</code>, "public RPCs", ""],
                [<code key="c">KOLY_SPEND_FILE</code>, <code key="d">~/.koly/spend.jsonl</code>, "Keeps the daily cap across restarts. Set to memory to turn it off."],
              ]}
            />
            <p>The server never prints the key and removes it from its environment once read. Logs go to stderr. To run it inside your own process:</p>
            <CodeBlock title="Embedding" code={MCP_EMBED} />
          </section>

          <section aria-labelledby="security">
            <h2 id="security">Keeping the wallet safe</h2>
            <ul>
              <li>
                <strong>Give the agent its own wallet with a small balance.</strong> The key signs payments without asking anyone. Put in only what you can afford to lose,
                on the rails you use, and top it up when needed.
              </li>
              <li>Do not reuse a wallet that holds other funds. Do not commit the key. Pass it through the environment or a secret manager.</li>
              <li>Keep maxUsdPerCall and maxUsdPerDay low. The client enforces them before signing, so they hold even if a server misbehaves.</li>
              <li>
                A payment is a transfer of exactly the quoted amount, or a spotSend of exactly the quoted HYPE. Neither grants an allowance or an approval.
              </li>
              <li>Several processes on one wallet each keep their own cap. Budget for that.</li>
              <li>An MCP client decides when to call tools. If a person should approve each payment, set the client to ask before it runs call_skill.</li>
            </ul>
          </section>
        </div>
      </div>
    </>
  );
}
