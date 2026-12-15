import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { marked } from "marked";

// The research notes behind each agent's rules (docs/research in the repository), published as they are. The server
// runs from apps/web, so the folder is two levels up, in development and in the image (the Dockerfile copies it there).

export interface RuleDoc {
  slug: string;
  agent: string;
  title: string;
  covers: string;
  file: string;
}

export const RULE_DOCS: RuleDoc[] = [
  { slug: "phylax", agent: "phylax", title: "Phylax rules", covers: "Signature and transaction phishing, address poisoning, Hyperliquid order and agent-key rules.", file: "phylax-rules.md" },
  { slug: "pheme", agent: "pheme", title: "Pheme rules", covers: "Reading perp data, sentiment against positioning, sectors and how the briefs are written.", file: "pheme-rules.md" },
  { slug: "metron", agent: "metron", title: "Metron rules", covers: "Order book liquidity, funding, account risk and HYPE staking.", file: "metron-rules.md" },
  { slug: "trader-style", agent: "metron", title: "Metron trader-style rules", covers: "Holding horizons, averaging down, automation fingerprints and sample size.", file: "trader-style-rules.md" },
  { slug: "stele", agent: "stele", title: "Stele rules", covers: "Ordinals inscriptions, BRC-20, Runes, relay norms and on-chain model files.", file: "stele-rules.md" },
];

function docsDir(): string {
  // turbopackIgnore: without it the bundler traces the whole project into the build to follow this path.
  const cwd = process.cwd();
  const candidates = [join(/* turbopackIgnore: true */ cwd, "..", "..", "docs", "research"), join(/* turbopackIgnore: true */ cwd, "docs", "research")];
  return candidates.find((d) => existsSync(d)) ?? candidates[0]!;
}

export function ruleDoc(slug: string): RuleDoc | undefined {
  return RULE_DOCS.find((d) => d.slug === slug);
}

/** The document as HTML. Its own first heading is dropped: the page shows the title. */
export function ruleHtml(doc: RuleDoc): string {
  const md = readFileSync(join(docsDir(), doc.file), "utf8").replace(/^# .*\n+/, "");
  return marked.parse(md, { async: false, gfm: true });
}
