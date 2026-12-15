import type { Metadata } from "next";
import Link from "next/link";
import { getAgent } from "../../lib/catalog.ts";
import { RULE_DOCS } from "../../lib/rules.ts";

export const metadata: Metadata = {
  title: "The rules behind every answer",
  description: "The research notes behind each Koly agent: what each rule checks, the threshold it uses and the incident or source it comes from.",
  alternates: { canonical: "/rules" },
};

export default function RulesIndex() {
  return (
    <>
      <header className="wrap page-head">
        <h1>The rules behind every answer</h1>
        <p className="page-head__lede">
          Every answer is worked out by fixed rules from live public data. These are the notes each agent&apos;s rules were built from: what is checked, the
          threshold, and the incident or published source behind it.
        </p>
      </header>
      <div className="wrap">
        <ul className="rule-list">
          {RULE_DOCS.map((d) => (
            <li key={d.slug}>
              <Link href={`/rules/${d.slug}`} className="rule-list__link">
                {d.title}
              </Link>
              <p>{d.covers}</p>
              <p className="quiet">Used by {getAgent(d.agent)?.name ?? d.agent}.</p>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}
