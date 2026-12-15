import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AgentCoin } from "../../../components/AgentCoin.tsx";
import { RailNames } from "../../../components/LiveRails.tsx";
import { AGENT_COPY } from "../../../lib/agent-copy.ts";
import { SkillLedger } from "../../../components/SkillLine.tsx";
import { CATALOG, getAgent, priceRange } from "../../../lib/catalog.ts";
import { RULE_DOCS } from "../../../lib/rules.ts";
import { capitalize, formatUsd, plural } from "../../../lib/format.ts";

type Params = { params: Promise<{ agent: string }> };

export const dynamicParams = false;

export function generateStaticParams() {
  return CATALOG.map((a) => ({ agent: a.id }));
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const agent = getAgent((await params).agent);
  if (!agent) return { title: "Not found" };
  const title = `${agent.name}: ${agent.tagline.replace(/\.$/, "")}`;
  const description = `${agent.tagline} ${capitalize(plural(agent.skills.length, "skill"))}, each paid per call in HYPE: ${agent.skills.map((s) => s.name.toLowerCase()).join(", ")}.`;
  return {
    title,
    description,
    alternates: { canonical: `/agents/${agent.id}` },
    openGraph: { title: `${title} · Koly`, description, url: `/agents/${agent.id}` },
  };
}

export default async function AgentPage({ params }: Params) {
  const agent = getAgent((await params).agent);
  if (!agent) notFound();
  const [low, high] = priceRange(agent);
  const others = CATALOG.filter((a) => a.id !== agent.id);

  return (
    <>
      <header className="wrap page-head">
        <nav aria-label="Breadcrumb">
          <ol className="crumbs">
            <li>
              <Link href="/agents">Agents</Link>
            </li>
            <li aria-current="page">{agent.name}</li>
          </ol>
        </nav>
        <div className="page-head__grid">
          <div>
            <div className="agent-title">
              <AgentCoin agent={agent.id} size={72} className="agent-title__coin" />
              <div>
                <h1>{agent.name}</h1>
                {AGENT_COPY[agent.id] && <p className="agent-title__meaning">{AGENT_COPY[agent.id]!.meaning}</p>}
              </div>
            </div>
            {AGENT_COPY[agent.id] && <p className="agent-title__ask">{AGENT_COPY[agent.id]!.ask}</p>}
            <p className="page-head__lede">{agent.tagline}</p>
            <p className="page-head__body">{agent.description}</p>
          </div>
          <dl className="tally" aria-label={`${agent.name} in figures`}>
            <div>
              <dt>Skills</dt>
              <dd className="num">{agent.skills.length}</dd>
            </div>
            <div>
              <dt>Fee per call</dt>
              <dd className="num">{agent.skills.length === 0 ? "none listed" : low === high ? formatUsd(low) : `${formatUsd(low)} to ${formatUsd(high)}`}</dd>
            </div>
            <div>
              <dt>Settled in</dt>
              <dd>
                HYPE on <RailNames />
              </dd>
            </div>
          </dl>
        </div>
      </header>

      <section className="wrap section section--tight" aria-labelledby="skills-title">
        <h2 id="skills-title" className="section__title">
          {agent.name}&apos;s skills
        </h2>
        <SkillLedger skills={agent.skills} label={`${agent.name} skills`} />
      </section>

      {agent.skills.length > 0 && (
        <section className="wrap section section--tight" aria-labelledby="method-title">
          <h2 id="method-title" className="section__title">
            How these skills answer
          </h2>
          <dl className="clauses clauses--narrow">
            <div>
              <dt>Fixed rules</dt>
              <dd>
                Each skill works out its answer with fixed rules, applied to live public data at the moment of the call. No language model writes, scores or labels any
                part of it.{" "}
                {RULE_DOCS.filter((d) => d.agent === agent.id).map((d, i) => (
                  <span key={d.slug}>
                    {i > 0 && " "}
                    <Link href={`/rules/${d.slug}`}>Read the {d.title.replace(/ rules$/, "")} rules.</Link>
                  </span>
                ))}
              </dd>
            </div>
            <div>
              <dt>Named sources</dt>
              <dd>Each skill&apos;s description names the sources it reads. Beyond this server, your input goes only to those sources.</dd>
            </div>
            <div>
              <dt>Time limits</dt>
              <dd>
                Every skill has a time limit, shown on its page. A paid run that passes it fails with <code>timeout</code> and the payment is refunded.
              </dd>
            </div>
          </dl>
        </section>
      )}

      {others.length > 0 && (
        <nav className="wrap section section--tight" aria-labelledby="others-title">
          <h2 id="others-title" className="section__title">
            Other agents
          </h2>
          <ul className="others">
            {others.map((a) => (
              <li key={a.id}>
                <Link href={`/agents/${a.id}`}>{a.name}</Link>
                <span>{a.tagline}</span>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </>
  );
}
