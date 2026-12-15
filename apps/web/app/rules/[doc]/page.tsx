import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getAgent } from "../../../lib/catalog.ts";
import { RULE_DOCS, ruleDoc, ruleHtml } from "../../../lib/rules.ts";

type Params = { params: Promise<{ doc: string }> };

export const dynamicParams = false;

export function generateStaticParams() {
  return RULE_DOCS.map((d) => ({ doc: d.slug }));
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const doc = ruleDoc((await params).doc);
  if (!doc) return { title: "Not found" };
  return { title: doc.title, description: doc.covers, alternates: { canonical: `/rules/${doc.slug}` } };
}

export default async function RulePage({ params }: Params) {
  const doc = ruleDoc((await params).doc);
  if (!doc) notFound();
  const agent = getAgent(doc.agent);
  return (
    <>
      <header className="wrap page-head">
        <nav aria-label="Breadcrumb">
          <ol className="crumbs">
            <li>
              <Link href="/rules">Rules</Link>
            </li>
            <li aria-current="page">{doc.title}</li>
          </ol>
        </nav>
        <h1>{doc.title}</h1>
        <p className="page-head__lede">{doc.covers}</p>
        {agent && (
          <p className="page-head__meta">
            <Link href={`/agents/${agent.id}`}>See {agent.name}&apos;s skills</Link>
          </p>
        )}
      </header>
      {/* The HTML comes from Markdown files in this repository, not from visitors. */}
      <article className="wrap prose page-doc" dangerouslySetInnerHTML={{ __html: ruleHtml(doc) }} />
    </>
  );
}
