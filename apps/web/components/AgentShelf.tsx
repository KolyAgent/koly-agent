import type { CSSProperties } from "react";
import Link from "next/link";
import { AGENT_COPY } from "../lib/agent-copy.ts";
import { priceRange, type AgentView } from "../lib/catalog.ts";
import { formatUsd, plural } from "../lib/format.ts";
import { AgentCoin } from "./AgentCoin.tsx";

/** The agents for hire, one card each: what it answers, what it can do, what a call costs. */
export function AgentShelf({ agents, headingLevel = 3 }: { agents: AgentView[]; headingLevel?: 2 | 3 }) {
  const H = headingLevel === 2 ? "h2" : "h3";
  return (
    <ul className="shelf" aria-label="Agents">
      {agents.map((a, i) => {
        const [lo, hi] = priceRange(a);
        const copy = AGENT_COPY[a.id];
        return (
          <li key={a.id} className="shelf__card reveal" data-glow style={{ "--i": i } as CSSProperties}>
            <AgentCoin agent={a.id} size={56} className="shelf__coin" />
            <H className="shelf__name">
              <Link href={`/agents/${a.id}`}>{a.name}</Link>
            </H>
            {copy && <p className="shelf__meaning">{copy.meaning}</p>}
            <p className="shelf__ask">{copy?.ask ?? a.tagline}</p>
            <ul className="shelf__skills" aria-label={`${a.name} skills`}>
              {a.skills.map((s) => (
                <li key={s.id}>
                  <Link href={`/skills/${s.agent}/${s.slug}`}>{s.name}</Link>
                </li>
              ))}
            </ul>
            <p className="shelf__foot">
              <span>{plural(a.skills.length, "skill")}</span>
              <span className="num">{lo === hi ? formatUsd(lo) : `${formatUsd(lo)}–${formatUsd(hi)}`}</span>
            </p>
            <Link className="btn shelf__open" href={`/agents/${a.id}`}>
              Hire {a.name}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
