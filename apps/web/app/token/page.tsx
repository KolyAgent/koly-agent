import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { KolyContract, kolyUses } from "../../components/KolyBand.tsx";
import { BuybackLedgerView, HolderCheck, TokenPrice, Votes } from "../../components/TokenLive.tsx";
import { formatUsd } from "../../lib/format.ts";
import { BUYBACK, HOLDER_TIERS, percent, tokenLive } from "../../lib/token.ts";

export const metadata: Metadata = {
  title: "$KOLY",
  description: "What $KOLY does on Koly Agent: pay for calls, a lower fee for holders, buybacks from fees and holder votes.",
  alternates: { canonical: "/token" },
};

export default function TokenPage() {
  if (!tokenLive()) notFound();
  return (
    <>
      <header className="wrap page-head">
        <h1>$KOLY</h1>
        <p className="page-head__lede">
          The token of Koly Agent, on Elysium. It pays for calls, lowers the fee for holders, is bought back with fees and decides what Koly builds next.
        </p>
        <TokenPrice />
        <KolyContract />
      </header>

      <section className="band" aria-labelledby="uses-title">
        <div className="wrap">
          <header className="band__head">
            <h2 id="uses-title">What it does</h2>
          </header>
          <dl className="reasons">
            {kolyUses().map((u) => (
              <div className="reason" key={u.title}>
                <dt>{u.title}</dt>
                <dd>{u.body}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      <section className="band" id="tiers" aria-labelledby="tiers-title">
        <div className="wrap">
          <header className="band__head">
            <h2 id="tiers-title">Your holder tier</h2>
            <p>
              The tier comes from the dollar value of the $KOLY in the paying wallet, at the live price, when the quote is made. It applies to every paid call on
              every rail. The <Link href="/docs#koly">docs</Link> show how an agent claims it.
            </p>
          </header>
          <div className="table-scroll">
            <table className="book">
              <thead>
                <tr>
                  <th scope="col">Tier</th>
                  <th scope="col">$KOLY held, in dollars</th>
                  <th scope="col">Off every paid call</th>
                </tr>
              </thead>
              <tbody>
                {HOLDER_TIERS.map((t) => (
                  <tr key={t.name}>
                    <th scope="row">{t.name}</th>
                    <td className="num">{formatUsd(t.minUsd)} or more</td>
                    <td className="num">{percent(t.discountBps)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <HolderCheck />
        </div>
      </section>

      {BUYBACK.wallet ? (
      <section className="band" id="buyback" aria-labelledby="buyback-title">
        <div className="wrap">
          <header className="band__head">
            <h2 id="buyback-title">Buybacks</h2>
            <p>
              {percent(BUYBACK.shareBps)} of the fees from paid calls buys $KOLY on Montra, {BUYBACK.cadence}. The bought $KOLY goes to one wallet that is used
              for nothing else, so every $KOLY it receives is listed here, read straight from the Elysium explorer.
            </p>
          </header>
          <BuybackLedgerView />
        </div>
      </section>
      ) : null}

      <section className="band" id="vote" aria-labelledby="vote-title">
        <div className="wrap">
          <header className="band__head">
            <h2 id="vote-title">Votes</h2>
            <p>
              One $KOLY is one vote. You vote by signing a message with your wallet: no gas, no approval, nothing leaves the wallet. You can change your vote
              while the vote is open. A vote counts the lower of what the wallet held when it voted and what it holds when the vote closes, so moving $KOLY to
              a second wallet does not vote twice.
            </p>
          </header>
          <Votes />
        </div>
      </section>
    </>
  );
}
