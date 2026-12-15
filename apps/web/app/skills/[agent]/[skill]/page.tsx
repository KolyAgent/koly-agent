import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CodeBlock } from "../../../../components/CodeBlock.tsx";
import { CodeTabs } from "../../../../components/CodeTabs.tsx";
import { Coin } from "../../../../components/Coin.tsx";
import { Denomination } from "../../../../components/Denomination.tsx";
import { HypeEstimate } from "../../../../components/HypeEstimate.tsx";
import { JsonLd } from "../../../../components/JsonLd.tsx";
import { pretty } from "../../../../components/json.tsx";
import { SchemaView } from "../../../../components/SchemaView.tsx";
import { SkillConsole } from "../../../../components/SkillConsole.tsx";
import { SkillLedger } from "../../../../components/SkillLine.tsx";
import { CATALOG, getAgent, getSkill, SITE_URL } from "../../../../lib/catalog.ts";
import { formatUsd } from "../../../../lib/format.ts";
import { inferSchema, sampleFor, sampleText } from "../../../../lib/samples.ts";
import { curlPaid, curlTrial, MCP_CONFIG, mcpCall, sdkSnippet } from "../../../../lib/snippets.ts";

type Params = { params: Promise<{ agent: string; skill: string }> };

export const dynamicParams = false;

export function generateStaticParams() {
  return CATALOG.flatMap((a) => a.skills.map((s) => ({ agent: s.agent, skill: s.slug })));
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { agent, skill } = await params;
  const s = getSkill(agent, skill);
  const a = getAgent(agent);
  if (!s || !a) return { title: "Not found" };
  const title = `${s.name}, from ${a.name}`;
  const description = `${s.summary} ${formatUsd(s.priceUsd)} a call, paid in HYPE. Try it free from this page.`;
  return {
    title,
    description,
    alternates: { canonical: `/skills/${s.id}` },
    openGraph: { title: `${title} · Koly`, description, url: `/skills/${s.id}` },
  };
}

export default async function SkillPage({ params }: Params) {
  const { agent: agentId, skill: slug } = await params;
  const skill = getSkill(agentId, slug);
  const agent = getAgent(agentId);
  if (!skill || !agent) notFound();
  const example = pretty(skill.example);
  const others = agent.skills.filter((s) => s.id !== skill.id);
  const sdkCap = Number(skill.priceUsd) > 0.05 ? skill.priceUsd : "0.05";
  const sample = sampleFor(skill.id);
  const sampleReading = sample ? sampleText(sample.output) : null;
  const outputSchema = sample ? inferSchema(sample.output) : null;
  // The field list shows the top level only; the full nested shape is in the JSON Schema below it.
  const outputFields = outputSchema && {
    ...outputSchema,
    properties: Object.fromEntries(
      Object.entries((outputSchema.properties ?? {}) as Record<string, { type?: unknown; items?: { type?: unknown } }>).map(([k, v]) => [
        k,
        { type: Array.isArray(v.type) ? v.type.join(" or ") : v.type, ...(v.items ? { items: { type: Array.isArray(v.items.type) ? v.items.type.join(" or ") : v.items.type } } : {}) },
      ]),
    ),
  };

  const url = `${SITE_URL}/skills/${skill.id}`;
  return (
    <>
      <JsonLd
        data={{
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "Service",
              "@id": `${url}#service`,
              name: `${skill.name}, from ${agent.name}`,
              description: skill.summary,
              url,
              serviceType: "API",
              provider: { "@id": `${SITE_URL}/#org` },
              offers: { "@type": "Offer", price: skill.priceUsd, priceCurrency: "USD", description: "Per call, paid in HYPE at the live rate. A few free runs a day." },
            },
            {
              "@type": "BreadcrumbList",
              itemListElement: [
                { "@type": "ListItem", position: 1, name: "Agents", item: `${SITE_URL}/agents` },
                { "@type": "ListItem", position: 2, name: agent.name, item: `${SITE_URL}/agents/${agent.id}` },
                { "@type": "ListItem", position: 3, name: skill.name, item: url },
              ],
            },
          ],
        }}
      />
      <header className="wrap page-head">
        <nav aria-label="Breadcrumb">
          <ol className="crumbs">
            <li>
              <Link href="/agents">Agents</Link>
            </li>
            <li>
              <Link href={`/agents/${agent.id}`}>{agent.name}</Link>
            </li>
            <li aria-current="page">{skill.name}</li>
          </ol>
        </nav>
        <div className="page-head__grid">
          <div>
            <h1>{skill.name}</h1>
            <p className="page-head__lede">{skill.summary}</p>
            <p className="page-head__meta">
              <code>{skill.id}</code>
              <span className="stamp" title="A paid run that passes this limit fails with timeout and is refunded.">
                Time limit {skill.timeLimitS} s
              </span>
            </p>
          </div>
          <div className="price-plate">
            <Coin size={56} />
            <div>
              <Denomination priceUsd={skill.priceUsd} size="lg" />
              <p className="price-plate__per">per call</p>
              <p className="price-plate__hype">
                <HypeEstimate priceUsd={skill.priceUsd} />
              </p>
            </div>
          </div>
        </div>
      </header>

      <div className="wrap skill-layout">
        <div className="skill-layout__main">
          <section className="block" aria-labelledby="what">
            <h2 id="what">What it does</h2>
            <p>{skill.description}</p>
            <p className="quiet">
              The answer is worked out by fixed rules from live public data. No language model writes, scores or labels any part of it, and your input goes only to the
              sources named above.
            </p>
          </section>

          <section className="block" aria-labelledby="input">
            <h2 id="input">Input fields</h2>
            <SchemaView schema={skill.schema} />
            <details className="disclose">
              <summary>Show the JSON Schema (draft 2020-12)</summary>
              <CodeBlock code={pretty(skill.schema)} lang="json" title="inputSchema" />
            </details>
          </section>

          <section className="block" aria-labelledby="example">
            <h2 id="example">Example input</h2>
            <CodeBlock code={example} lang="json" title="example" />
          </section>

          {sample && (
            <section className="block" aria-labelledby="sample">
              <h2 id="sample">Sample answer</h2>
              <p className="quiet">
                A real answer to the example input, recorded on {sample.recordedAt.slice(0, 10)} in {(sample.ms / 1000).toFixed(1)} s. It reads live data, so a run
                today gives today&apos;s answer.
              </p>
              {sampleReading && <p className="sample-reading">{sampleReading}</p>}
              <details className="disclose">
                <summary>Show the full JSON answer</summary>
                <CodeBlock code={pretty(sample.output)} lang="json" title="output" />
              </details>
            </section>
          )}

          {outputSchema && outputFields && (
            <section className="block" aria-labelledby="output">
              <h2 id="output">Output fields</h2>
              <SchemaView schema={outputFields} />
              <details className="disclose">
                <summary>Show the output JSON Schema (draft 2020-12)</summary>
                <CodeBlock code={pretty({ $schema: "https://json-schema.org/draft/2020-12/schema", ...outputSchema })} lang="json" title="outputSchema" />
              </details>
            </section>
          )}
        </div>

        <div className="skill-layout__side">
          <SkillConsole agent={skill.agent} slug={skill.slug} skillId={skill.id} priceUsd={skill.priceUsd} endpoint={skill.endpoint} example={example} />
          <p className="quiet">
            Paying from this page uses your browser wallet. The free run needs no wallet and uses the same rules.
          </p>
        </div>
      </div>

      <section className="wrap section section--tight" aria-labelledby="code">
        <h2 id="code" className="section__title">
          Call it from code
        </h2>
        <CodeTabs
          label={`Code samples for ${skill.id}`}
          tabs={[
            {
              id: "curl",
              label: "curl",
              code: curlPaid(SITE_URL, skill.id, skill.example),
              note: "The first request returns the 402 quote. $PAYMENT is the base64 PaymentPayload for the requirement you paid. The docs describe the three payload kinds.",
            },
            { id: "trial", label: "curl, free run", code: curlTrial(SITE_URL, skill.id, skill.example) },
            { id: "sdk", label: "TypeScript", code: sdkSnippet(skill.id, skill.example, sdkCap) },
            {
              id: "mcp",
              label: "MCP call",
              code: mcpCall(skill.id, skill.example, skill.priceUsd),
              lang: "json",
              note: "With koly-mcp configured, your MCP client calls call_skill with these arguments. try_skill takes the same skill_id and input and costs nothing.",
            },
            { id: "mcp-config", label: "MCP config", code: MCP_CONFIG, lang: "json" },
          ]}
        />
      </section>

      {others.length > 0 && (
        <section className="wrap section section--tight" aria-labelledby="more">
          <h2 id="more" className="section__title">
            More from {agent.name}
          </h2>
          <SkillLedger skills={others} label={`Other ${agent.name} skills`} />
        </section>
      )}
    </>
  );
}
