import type { MetadataRoute } from "next";
import { CATALOG, SITE_URL } from "../lib/catalog.ts";
import { RULE_DOCS } from "../lib/rules.ts";
import { tokenLive } from "../lib/token.ts";

export default function sitemap(): MetadataRoute.Sitemap {
  const pages: MetadataRoute.Sitemap = [
    { url: `${SITE_URL}/`, changeFrequency: "weekly", priority: 1 },
    { url: `${SITE_URL}/agents`, changeFrequency: "weekly", priority: 0.9 },
    { url: `${SITE_URL}/use-cases`, changeFrequency: "monthly", priority: 0.7 },
    { url: `${SITE_URL}/pricing`, changeFrequency: "monthly", priority: 0.7 },
    { url: `${SITE_URL}/docs`, changeFrequency: "monthly", priority: 0.8 },
    { url: `${SITE_URL}/status`, changeFrequency: "always", priority: 0.3 },
    { url: `${SITE_URL}/rules`, changeFrequency: "monthly", priority: 0.6 },
    { url: `${SITE_URL}/about`, changeFrequency: "yearly", priority: 0.4 },
    { url: `${SITE_URL}/terms`, changeFrequency: "yearly", priority: 0.2 },
    { url: `${SITE_URL}/privacy`, changeFrequency: "yearly", priority: 0.2 },
  ];
  if (tokenLive()) pages.push({ url: `${SITE_URL}/token`, changeFrequency: "daily", priority: 0.7 });
  for (const a of CATALOG) {
    pages.push({ url: `${SITE_URL}/agents/${a.id}`, changeFrequency: "weekly", priority: 0.8 });
    for (const s of a.skills) pages.push({ url: `${SITE_URL}/skills/${s.agent}/${s.slug}`, changeFrequency: "weekly", priority: 0.7 });
  }
  for (const d of RULE_DOCS) pages.push({ url: `${SITE_URL}/rules/${d.slug}`, changeFrequency: "monthly", priority: 0.5 });
  return pages;
}
