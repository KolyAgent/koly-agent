import Link from "next/link";
import { Fragment, type CSSProperties, type ReactNode } from "react";
import { AskBox, type AskQuestion } from "../components/AskBox.tsx";
import { CodeTabs } from "../components/CodeTabs.tsx";
import { Coin } from "../components/Coin.tsx";
import { FlowDiagram } from "../components/FlowDiagram.tsx";
import { HeroCoin } from "../components/HeroCoin.tsx";
import { RailsHeading, RailsTable } from "../components/LiveRails.tsx";
import { AgentShelf } from "../components/AgentShelf.tsx";
import { KolyBand } from "../components/KolyBand.tsx";
import { BRAND } from "../lib/brand.ts";
import { allSkillViews, CATALOG, catalogPriceRange, findSkill } from "../lib/catalog.ts";
import { formatUsd } from "../lib/format.ts";
import { MCP_CONFIG, sdkSnippet } from "../lib/snippets.ts";
import { BUYBACK, percent, tokenLive } from "../lib/token.ts";

export const metadata = {
  alternates: { canonical: "/" },
};

/** The four questions on the counter, each backed by a real skill. Skills missing from the catalog are left out. */
function counterQuestions(): AskQuestion[] {
  const plan: { id: string; ask: string; field: AskQuestion["field"] }[] = [
    {
      id: "phylax/recipient-check",
      ask: "Is this address safe to pay?",
      field: {
        key: "address",
        label: "Address you are about to pay",
        placeholder: "0x…",
        hint: "Checked on Elysium, HyperEVM and HyperCore, including lookalike addresses.",
      },
    },
    {
      id: "metron/liq-distance",
      ask: "How close is a wallet to liquidation?",
      field: {
        key: "address",
        label: "Hyperliquid address",
        placeholder: "0x…",
        hint: "Every open perp, ranked by distance to its liquidation price.",
      },
    },
    {
      id: "pheme/crowd-vs-book",
      ask: "Does the crowd match the order book?",
      field: {
        key: "coin",
        label: "Coin on Hyperliquid",
        placeholder: "HYPE, BTC, ETH…",
        hint: "Posts about the coin, set against funding and open interest on its perp.",
      },
    },
    {
      id: "metron/funding-board",
      ask: "Who is paying funding right now?",
      field: null,
    },
  ];
  return plan.flatMap((p) => {
    const s = findSkill(p.id);
    if (!s) return [];
    return [
      {
        ask: p.ask,
        skillId: s.id,
        name: s.name,
        priceUsd: s.priceUsd,
        href: `/skills/${s.agent}/${s.slug}`,
        example: (s.example ?? {}) as Record<string, unknown>,
        field: p.field,
      },
    ];
  });
}

function sampleSkill(): { id: string; example: unknown } {
  const s = findSkill("phylax/recipient-check") ?? allSkillViews()[0];
  return s
    ? { id: s.id, example: s.example }
    : {
        id: "phylax/recipient-check",
        example: { address: "0x5555555555555555555555555555555555555555" },
      };
}

const FAQ: { q: string; a: ReactNode }[] = [
  {
    q: "Do I need an account or an API key?",
    a: "No. The payment is the pass. Your agent or your browser wallet pays for the one call it makes, and the answer comes back in the same response.",
  },
  {
    q: "What do I need to pay?",
    a: "A wallet holding a little HYPE on Elysium or HyperEVM, such as MetaMask or Rabby. A call costs a few cents in HYPE, plus that chain's gas.",
  },
  {
    q: "Can I try before I pay?",
    a: "Yes. Every skill has a free run that uses exactly the same rules, a few times a day per connection. Runs that fail or have a bad input are not counted.",
  },
  {
    q: "What happens if a paid call fails?",
    a: "The fee goes back to the wallet that paid, on the same chain, and the response says whether the refund was sent or queued. Sending the same paid request again within 30 minutes returns the stored answer without a second charge.",
  },
  {
    q: "Is an AI making these answers up?",
    a: "No. Each skill applies fixed, published rules to live public data. No language model writes, scores or labels any part of an answer, and every number in the written reading is a field of the same answer.",
  },
  {
    q: "How does my agent use it?",
    a: (
      <>
        Install <code>@kolyagent/sdk</code>, or add the MCP server to any MCP client. The agent pays from a wallet you give it and refuses any quote above the
        per-call and per-day caps you set. The <Link href="/docs">docs</Link> have the full reference.
      </>
    ),
  },
  ...(tokenLive()
    ? [
        {
          q: "What is $KOLY for?",
          a: (
            <>
              $KOLY is the token of Koly Agent, on Elysium. You can pay for any call with it, holding it lowers every fee, and holders vote on what Koly
              builds next. {percent(BUYBACK.shareBps)} of fees buys it back. The <Link href="/token">token page</Link> has the contract, your tier and
              every buyback.
            </>
          ),
        },
      ]
    : []),
  {
    q: "Is this financial advice?",
    a: "No. Answers describe what public chain and market data show at the moment of the call. What to do with them is your decision.",
  },
];

export default function Home() {
  const skills = allSkillViews();
  const [low, high] = catalogPriceRange();
  const sample = sampleSkill();
  const questions = counterQuestions();

  return (
    <>
      <section className="hero" aria-labelledby="hero-title">
        <div className="hero__sky" aria-hidden="true">
          <div className="hero__stars" />
          <HeroCoin />
          <div className="hero__horizon" />
        </div>
        <div className="wrap hero__grid">
          <div className="hero__text">
            <p className="hero__kicker">
              <Coin size={18} /> Pay-per-call answers for Hyperliquid, HyperEVM and Elysium
            </p>
            <h1 id="hero-title" className="hero__title">
              {BRAND.promise.split(" ").map((w, i, all) => (
                <Fragment key={i}>
                  <span className="strike" style={{ "--i": i } as CSSProperties}>
                    {w}
                  </span>
                  {i < all.length - 1 ? " " : null}
                </Fragment>
              ))}
            </h1>
            <p className="hero__lede">
              {skills.length} skills that check an address, a signature, an order, a market or a wallet in seconds. Try any of them here for free. When your
              agent needs them, it pays {formatUsd(low)} to {formatUsd(high)} in HYPE per answer, with no account and no API key.
            </p>
            <div className="hero__actions">
              <Link className="btn btn--bronze" href="#ask">
                Ask a question free
              </Link>
              <Link className="btn" href="#agent">
                Connect your agent
              </Link>
            </div>
            <ul className="hero__facts" aria-label="In short">
              <li>No signup, no keys</li>
              <li>Refunded if a call fails</li>
              <li>Fixed rules, no AI guesswork</li>
            </ul>
          </div>
          <div className="hero__counter" data-glow>
            <AskBox questions={questions} />
          </div>
        </div>
      </section>

      <section className="band band--first" id="agents" aria-labelledby="agents-title">
        <div className="wrap">
          <header className="band__head reveal">
            <h2 id="agents-title">Four agents for hire</h2>
            <p>
              Each agent answers one kind of question. Pick the one your job needs, try any of its skills free, then pay per call. {skills.length} skills in all,
              from {formatUsd(low)} a call.
            </p>
          </header>
          <AgentShelf agents={CATALOG} />
          <p className="shelf-more">
            <Link className="ink-link" href="/agents">
              Compare every skill and price
            </Link>
          </p>
        </div>
      </section>

      <section className="band" id="how" aria-labelledby="how-title">
        <div className="wrap">
          <header className="band__head reveal">
            <h2 id="how-title">From first question to a paying agent in three steps</h2>
            <p>Start in the browser, finish in your agent&apos;s code. Nothing to sign up for along the way.</p>
          </header>
          <FlowDiagram />
          <ol className="steps">
            <li className="step reveal">
              <h3>Try it here</h3>
              <p>Pick a skill and run it free, as many times as the daily allowance lets you. No wallet needed. You see the same answer a paid call returns.</p>
              <Link className="ink-link" href="#ask">
                Run a free check
              </Link>
            </li>
            <li className="step reveal">
              <h3>Pay per call</h3>
              <p>
                On any skill&apos;s page, connect a wallet holding HYPE on Elysium or HyperEVM. Approve the quoted few cents, and the answer arrives in the same
                click.
              </p>
              <Link className="ink-link" href="/agents">
                Choose a skill
              </Link>
            </li>
            <li className="step reveal">
              <h3>Hand it to your agent</h3>
              <p>
                Add the SDK or the MCP server. Your agent pays from its own wallet, only up to the per-call and per-day caps you set, and never holds an API
                key.
              </p>
              <Link className="ink-link" href="#agent">
                See the code
              </Link>
            </li>
          </ol>
        </div>
      </section>

      <section className="band" aria-labelledby="why-title">
        <div className="wrap">
          <header className="band__head reveal">
            <h2 id="why-title">Why agents ask here before they act</h2>
            <p>One wrong address or one oversized order costs more than every check you will ever buy here.</p>
          </header>
          <dl className="reasons">
            <div className="reason reveal">
              <dt>No signup, no API key</dt>
              <dd>The payment is the pass. There is no account to open, no key to leak and no monthly plan to cancel.</dd>
            </div>
            <div className="reason reveal">
              <dt>Cents, only when you ask</dt>
              <dd>
                Fees start at <span className="num">{formatUsd(low)}</span> a call, set in dollars and paid in HYPE at the live rate. Nothing is charged between
                calls.
              </dd>
            </div>
            <div className="reason reveal">
              <dt>Numbers you can check</dt>
              <dd>Fixed rules applied to live public data. Every number in the written answer is a field you can read for yourself.</dd>
            </div>
            <div className="reason reveal">
              <dt>Failed call, fee returned</dt>
              <dd>If a skill fails after you paid, the same amount goes back to your wallet on the same chain.</dd>
            </div>
            <div className="reason reveal">
              <dt>Your wallet, your limits</dt>
              <dd>The SDK checks every quote against your caps and its own HYPE price before it signs anything.</dd>
            </div>
            <div className="reason reveal">
              <dt>Never charged twice</dt>
              <dd>A quote pays for one call. The same paid request sent again within 30 minutes returns the stored answer for free.</dd>
            </div>
          </dl>
        </div>
      </section>

      <section className="band" aria-labelledby="rails-title">
        <div className="wrap">
          <header className="band__head reveal">
            <h2 id="rails-title">
              <RailsHeading />
            </h2>
            <p>Every quote is offered on each chain the server accepts, at the same dollar fee. Pay where your HYPE already is.</p>
          </header>
          <div className="table-scroll">
            <RailsTable />
          </div>
          <p className="quiet">
            A payment is a plain transfer of the quoted amount to one address. It never asks for an approval or an allowance over your funds.
          </p>
        </div>
      </section>

      <KolyBand />

      <section className="band" id="agent" aria-labelledby="code-title">
        <div className="wrap">
          <header className="band__head reveal">
            <h2 id="code-title">Give your agent the counter</h2>
            <p>
              <code>@kolyagent/sdk</code> finds a skill, pays for it within your caps and returns the answer. The same package runs as an MCP server, so Claude,
              Cursor or any MCP client can call every skill as a tool.
            </p>
          </header>
          <CodeTabs
            label="Calling a skill from code"
            tabs={[
              {
                id: "sdk",
                label: "TypeScript",
                code: sdkSnippet(sample.id, sample.example),
              },
              {
                id: "mcp",
                label: "MCP config",
                code: MCP_CONFIG,
                lang: "json",
                note: "Add this to your MCP client's mcpServers. It gives the client four tools: search_skills, try_skill, call_skill (paid) and spending.",
              },
              {
                id: "install",
                label: "Install",
                code: "npm install @kolyagent/sdk viem\n\n# or start the MCP server on its own\nnpx -y --package=@kolyagent/sdk koly-mcp",
              },
            ]}
          />
        </div>
      </section>

      <section className="band" id="faq" aria-labelledby="faq-title">
        <div className="wrap faq">
          <header className="band__head band__head--stack reveal">
            <h2 id="faq-title">Questions people ask first</h2>
          </header>
          <div className="faq__list">
            {FAQ.map((item) => (
              <details key={item.q} className="faq__item">
                <summary>{item.q}</summary>
                <div className="faq__answer">
                  <p>{item.a}</p>
                </div>
              </details>
            ))}
          </div>
        </div>
      </section>

      <section className="closing" aria-labelledby="closing-title">
        <div className="wrap closing__inner">
          <Coin size={64} />
          <h2 id="closing-title" className="closing__title">
            Run your first check free.
          </h2>
          <p>Then let your agent pay its own way, a few cents at a time.</p>
          <div className="hero__actions">
            <Link className="btn btn--bronze" href="#ask">
              Ask a question free
            </Link>
            <Link className="btn" href="/docs">
              Read the docs
            </Link>
          </div>
        </div>
      </section>
    </>
  );
}
