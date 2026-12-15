import type { Metadata } from "next";
import Link from "next/link";
import { AgentShelf } from "../../components/AgentShelf.tsx";
import { SkillLedger } from "../../components/SkillLine.tsx";
import { AGENT_COPY } from "../../lib/agent-copy.ts";
import { allSkillViews, CATALOG, catalogPriceRange, priceRange } from "../../lib/catalog.ts";
import { formatUsd } from "../../lib/format.ts";

export const metadata: Metadata = {
  title: "Agents for hire",
  description: "Phylax, Pheme, Metron and Stele: four agents and their skills, each paid per call in HYPE, each free to try first.",
  alternates: { canonical: "/agents" },
};

export default function AgentsPage() {
  const skills = allSkillViews();
  const [low, high] = catalogPriceRange();
  return (
    <>
      <header className="wrap page-head">
        <h1>Agents for hire</h1>
        <p className="page-head__lede">
          {CATALOG.length} agents, {skills.length} skills, {formatUsd(low)} to {formatUsd(high)} a call. Every skill can be tried free before you pay, and every
          paid call that fails is refunded.
        </p>
      </header>

      <section className="wrap" aria-label="Agents">
        <AgentShelf agents={CATALOG} />
      </section>

      <section className="band" aria-labelledby="all-title">
        <div className="wrap">
          <header className="band__head">
            <h2 id="all-title">Every skill and its price</h2>
            <p>
              Open a skill to see its inputs, run it free, or pay for a call from your wallet. Not sure where to start? <Link href="/#ask">Ask a question</Link>{" "}
              on the home page.
            </p>
          </header>
          <div className="agents">
            {CATALOG.map((a) => {
              const [lo, hi] = priceRange(a);
              return (
                <article key={a.id} className="agent" id={`agent-${a.id}`} aria-labelledby={`agent-${a.id}-name`}>
                  <div className="agent__side">
                    <header className="agent__head">
                      <div>
                        <h3 id={`agent-${a.id}-name`} className="agent__name">
                          <Link href={`/agents/${a.id}`}>{a.name}</Link>
                        </h3>
                        <p className="agent__ask">{AGENT_COPY[a.id]?.ask ?? a.tagline}</p>
                      </div>
                      <p className="agent__range">
                        <span className="num">{lo === hi ? formatUsd(lo) : `${formatUsd(lo)}–${formatUsd(hi)}`}</span> a call
                      </p>
                    </header>
                    <p className="agent__tagline">{a.tagline}</p>
                  </div>
                  <SkillLedger skills={a.skills} label={`${a.name} skills`} />
                </article>
              );
            })}
          </div>
        </div>
      </section>
    </>
  );
}
