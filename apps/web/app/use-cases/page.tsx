import type { Metadata } from "next";
import Link from "next/link";
import { AgentCoin } from "../../components/AgentCoin.tsx";
import { formatUsd } from "../../lib/format.ts";
import { caseSkills, sumUsd, USE_CASES } from "../../lib/use-cases.ts";

export const metadata: Metadata = {
  title: "Use cases",
  description: "What agents and traders run Koly skills for: checks before paying or ordering, liquidation watch, funding, market mood, staking and Bitcoin collectibles, with what each costs.",
  alternates: { canonical: "/use-cases" },
};

export default function UseCasesPage() {
  return (
    <>
      <header className="wrap page-head page-head--wide">
        <h1>What people run it for</h1>
        <p className="page-head__lede">
          Nine jobs where a few cents of checking saves a costly mistake. Each one names the skills it uses and what it costs at today&apos;s prices.
        </p>
      </header>

      <div className="wrap cases">
        {USE_CASES.map((c) => {
          const skills = caseSkills(c);
          if (skills.length === 0) return null;
          const once = sumUsd(skills.map((s) => s.priceUsd));
          const daily = c.perDay ? sumUsd(skills.map((s) => String(Number(s.priceUsd) * c.perDay!.runs))) : null;
          return (
            <article key={c.id} className="case reveal" id={c.id} aria-labelledby={`${c.id}-title`} data-glow>
              <div className="case__body">
                <p className="case__who">{c.who}</p>
                <h2 id={`${c.id}-title`} className="case__title">
                  {c.title}
                </h2>
                <p className="case__problem">{c.problem}</p>
                <p className="case__how">{c.how}</p>
              </div>
              <div className="case__side">
                <ul className="case__skills" aria-label="Skills used">
                  {skills.map((s) => (
                    <li key={s.id}>
                      <Link href={`/skills/${s.agent}/${s.slug}`} className="case__skill">
                        <AgentCoin agent={s.agent} size={28} />
                        <span className="case__skill-name">{s.name}</span>
                        <span className="num">{formatUsd(s.priceUsd)}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
                <dl className="case__cost">
                  <div>
                    <dt>{skills.length > 1 ? "All of them, once" : "One run"}</dt>
                    <dd className="num">{formatUsd(once)}</dd>
                  </div>
                  {daily && c.perDay && (
                    <div>
                      <dt>Run {c.perDay.label}</dt>
                      <dd className="num">{formatUsd(daily)} a day</dd>
                    </div>
                  )}
                </dl>
              </div>
            </article>
          );
        })}
      </div>

      <section className="wrap cta-strip reveal" aria-label="Next step">
        <p>Every skill above can be tried free first.</p>
        <Link className="btn btn--bronze" href="/#ask">
          Try one now
        </Link>
        <Link className="btn" href="/pricing">
          See all prices
        </Link>
      </section>
    </>
  );
}
