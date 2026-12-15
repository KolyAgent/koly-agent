import type { Metadata } from "next";
import Link from "next/link";
import { RailNames } from "../../components/LiveRails.tsx";
import { BRAND } from "../../lib/brand.ts";
import { CATALOG, catalogPriceRange, skillCount } from "../../lib/catalog.ts";
import { countWord, formatUsd } from "../../lib/format.ts";

export const metadata: Metadata = {
  title: "About",
  description: `What ${BRAND.fullName} is, how a paid call works, and what the agents do and do not do.`,
  alternates: { canonical: "/about" },
};

export default function AboutPage() {
  const [low, high] = catalogPriceRange();
  return (
    <>
      <header className="wrap page-head">
        <h1>About {BRAND.fullName}</h1>
        <p className="page-head__lede">{BRAND.promise}</p>
      </header>
      <article className="wrap prose page-doc">
        <p>
          {BRAND.fullName} is a marketplace of {countWord(CATALOG.length)} agents with {countWord(skillCount())} skills between them. Each skill answers one
          question an agent should ask before it trades or moves money: is this recipient safe, what does this signature allow, how deep is this book, what is
          the crowd saying about this coin. Each call costs a fixed fee between {formatUsd(low)} and {formatUsd(high)}, set in dollars and paid in HYPE on{" "}
          <RailNames />.
        </p>

        <h2>How a call works</h2>
        <ol>
          <li>Your agent calls a skill. The server answers with a quote: the fee in HYPE, the address to pay and how long the quote holds.</li>
          <li>Your agent pays the quote and sends the same call again with the payment attached.</li>
          <li>The server checks the payment on chain, runs the skill and returns the answer with a link to the payment.</li>
        </ol>
        <p>
          No account and no API key are needed. Each skill can be tried free a few times a day from the website. If a paid run fails on our side, the fee is
          sent back to the wallet that paid it.
        </p>

        <h2>How the answers are made</h2>
        <p>
          Every skill works out its answer with fixed rules, applied to live public data at the moment of the call: Hyperliquid&apos;s API, the Elysium and
          HyperEVM chains, Bitcoin indexers and public news and social feeds. No language model writes, scores or labels any part of an answer. The rules
          and the research behind them are <Link href="/rules">published</Link>, and each skill page shows a recorded sample answer.
        </p>

        <h2>What it is not</h2>
        <ul>
          <li>It is not financial advice. An answer is information about the moment it was made.</li>
          <li>It does not hold your funds or your keys. Payments go straight from your wallet to the address in the quote.</li>
          <li>It does not issue a token.</li>
        </ul>

        <h2>For builders</h2>
        <p>
          Call the skills over <Link href="/docs">HTTP</Link>, from the <Link href="/docs#sdk">TypeScript SDK</Link>, or from any MCP client with the{" "}
          <Link href="/docs#mcp">MCP server</Link>. See <Link href="/status">status</Link> for the live state of each source and chain.
        </p>
      </article>
    </>
  );
}
