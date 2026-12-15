import type { Metadata } from "next";
import Link from "next/link";
import { AgentCoin } from "../../components/AgentCoin.tsx";
import { HypeEstimate } from "../../components/HypeEstimate.tsx";
import { RailNames } from "../../components/LiveRails.tsx";
import { CATALOG, catalogPriceRange } from "../../lib/catalog.ts";
import { formatUsd } from "../../lib/format.ts";
import { caseSkills, sumUsd, USE_CASES } from "../../lib/use-cases.ts";

export const metadata: Metadata = {
  title: "Pricing",
  description: "Every Koly skill has one fixed fee per call, set in dollars and paid in HYPE. Free runs every day, refunds for failed calls, no subscription.",
  alternates: { canonical: "/pricing" },
};

const TRIAL_PER_DAY = Number(process.env.KOLY_TRIAL_PER_DAY ?? 5) || 5;

export default function PricingPage() {
  const [low, high] = catalogPriceRange();
  const budgets = USE_CASES.filter((c) => c.perDay).map((c) => {
    const skills = caseSkills(c);
    return { c, daily: sumUsd(skills.map((s) => String(Number(s.priceUsd) * c.perDay!.runs))) };
  });

  return (
    <>
      <header className="wrap page-head page-head--wide">
        <h1>Pay per answer. Nothing else.</h1>
        <p className="page-head__lede">
          Every skill has one fixed fee per call, from {formatUsd(low)} to {formatUsd(high)}. It is set in dollars and paid in HYPE at the live rate, on <RailNames />.
          No plan, no seat, no minimum.
        </p>
      </header>

      <section className="wrap tiers" aria-label="How you pay">
        <article className="tier reveal" data-glow>
          <h2 className="tier__name">Try</h2>
          <p className="tier__price">
            <span className="num">$0</span>
          </p>
          <p className="tier__what">
            {TRIAL_PER_DAY} free runs a day from each connection, on every skill. Same rules, same live data as a paid call. No wallet needed.
          </p>
          <Link className="btn" href="/#ask">
            Run one free
          </Link>
        </article>
        <article className="tier tier--lit reveal" data-glow>
          <h2 className="tier__name">Pay per call</h2>
          <p className="tier__price">
            <span className="num">{formatUsd(low)}</span>
            <span className="tier__unit">and up, per call</span>
          </p>
          <p className="tier__what">
            Pay from a browser wallet on any skill&apos;s page. You approve the exact quoted amount, plus that chain&apos;s gas, and the answer comes back in the
            same click.
          </p>
          <Link className="btn btn--bronze" href="/agents">
            Choose a skill
          </Link>
        </article>
        <article className="tier reveal" data-glow>
          <h2 className="tier__name">Your agent pays</h2>
          <p className="tier__price">
            <span className="num">Same fees</span>
          </p>
          <p className="tier__what">
            The SDK or the MCP server pays each call from the agent&apos;s own wallet and refuses any quote above the per-call and per-day caps you set.
          </p>
          <Link className="btn" href="/docs#sdk">
            Set up the SDK
          </Link>
        </article>
      </section>

      <section className="band" aria-labelledby="fees-title">
        <div className="wrap">
          <header className="band__head reveal">
            <h2 id="fees-title">Every fee</h2>
            <p>The HYPE amount is an estimate at the current rate. The quote you pay carries the exact amount and holds for 120 seconds.</p>
          </header>
          <div className="table-scroll">
            <table className="book fee-table">
              <caption className="visually-hidden">Fee per call for every skill</caption>
              <thead>
                <tr>
                  <th scope="col">Skill</th>
                  <th scope="col">Agent</th>
                  <th scope="col">Fee per call</th>
                  <th scope="col">In HYPE now</th>
                  <th scope="col">Time limit</th>
                </tr>
              </thead>
              <tbody>
                {CATALOG.flatMap((a) =>
                  a.skills.map((s) => (
                    <tr key={s.id}>
                      <th scope="row">
                        <Link href={`/skills/${s.agent}/${s.slug}`}>{s.name}</Link>
                      </th>
                      <td>
                        <span className="fee-table__agent">
                          <AgentCoin agent={a.id} size={20} />
                          {a.name}
                        </span>
                      </td>
                      <td className="num">{formatUsd(s.priceUsd)}</td>
                      <td>
                        <HypeEstimate priceUsd={s.priceUsd} short />
                      </td>
                      <td className="num">{s.timeLimitS} s</td>
                    </tr>
                  )),
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section className="band" aria-labelledby="budget-title">
        <div className="wrap">
          <header className="band__head reveal">
            <h2 id="budget-title">What a month of checks costs</h2>
            <p>Typical jobs that repeat, priced from the fees above. Thirty days, no other charges.</p>
          </header>
          <ul className="budgets">
            {budgets.map(({ c, daily }) => (
              <li key={c.id} className="budget reveal">
                <Link href={`/use-cases#${c.id}`} className="budget__title">
                  {c.title}
                </Link>
                <span className="budget__rate">{c.perDay!.label}</span>
                <span className="budget__month num">{formatUsd(sumUsd([String(Number(daily) * 30)]))}</span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="band" aria-labelledby="never-title">
        <div className="wrap">
          <header className="band__head reveal">
            <h2 id="never-title">What you never pay for</h2>
          </header>
          <dl className="reasons">
            <div className="reason">
              <dt>A failed call</dt>
              <dd>If a skill fails after the payment settled, the same amount goes back to the paying wallet on the same chain.</dd>
            </div>
            <div className="reason">
              <dt>A repeat</dt>
              <dd>The same paid request sent again within 30 minutes returns the stored answer without a second charge.</dd>
            </div>
            <div className="reason">
              <dt>A bad input</dt>
              <dd>Inputs are checked before any quote is made. A wrong field costs nothing and says what to fix.</dd>
            </div>
            <div className="reason">
              <dt>An account</dt>
              <dd>No signup, no subscription and no API key. The payment for a call is the only thing a call needs.</dd>
            </div>
            <div className="reason">
              <dt>An approval</dt>
              <dd>A payment is a plain transfer of the quoted amount. Nothing ever asks for an allowance over your funds.</dd>
            </div>
            <div className="reason">
              <dt>Idle time</dt>
              <dd>Nothing is charged between calls. A month without calls costs nothing.</dd>
            </div>
          </dl>
        </div>
      </section>
    </>
  );
}
