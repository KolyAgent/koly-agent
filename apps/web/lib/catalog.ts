import { AGENTS, inputJsonSchema, type AgentDef, type SkillDef } from "@kolyagent/skills";
import { trimTrailingSlashes } from "./format.ts";

// Server-side view of the house catalog as plain, serialisable data. Pages read from here; client components only
// ever receive these plain objects as props (the skills package is Node code and must not reach the browser).

export const SITE_URL = trimTrailingSlashes(process.env.KOLY_PUBLIC_URL ?? "https://kolyagent.com");

export interface SkillView {
  id: string;
  agent: string;
  slug: string;
  name: string;
  summary: string;
  description: string;
  priceUsd: string;
  /** Seconds a run may take. A paid run that passes it fails with timeout and is refunded. */
  timeLimitS: number;
  example: unknown;
  schema: Record<string, unknown>;
  endpoint: string;
}

export interface AgentView {
  id: string;
  name: string;
  tagline: string;
  description: string;
  skills: SkillView[];
}

function skillView(s: SkillDef): SkillView {
  const [agent, slug] = s.id.split("/") as [string, string];
  return {
    id: s.id,
    agent,
    slug,
    name: s.name,
    summary: s.summary,
    description: s.description,
    priceUsd: s.priceUsd,
    timeLimitS: Math.round((s.timeoutMs ?? 30_000) / 1000),
    example: s.example,
    schema: inputJsonSchema(s),
    endpoint: `/api/v1/skills/${s.id}`,
  };
}

function agentView(a: AgentDef): AgentView {
  return { id: a.id, name: a.name, tagline: a.tagline, description: a.description, skills: a.skills.map(skillView) };
}

export const CATALOG: AgentView[] = AGENTS.map(agentView);

export function getAgent(id: string): AgentView | undefined {
  return CATALOG.find((a) => a.id === id);
}

export function getSkill(agent: string, slug: string): SkillView | undefined {
  return getAgent(agent)?.skills.find((s) => s.slug === slug);
}

export function skillCount(): number {
  return CATALOG.reduce((n, a) => n + a.skills.length, 0);
}

/** Cheapest and dearest price of an agent's skills, as dollar strings. */
export function priceRange(agent: AgentView): [string, string] {
  const sorted = [...agent.skills].sort((a, b) => Number(a.priceUsd) - Number(b.priceUsd));
  return [sorted[0]?.priceUsd ?? "0", sorted[sorted.length - 1]?.priceUsd ?? "0"];
}

/** The lowest price of any skill, as a dollar string. */
export function minPrice(): string {
  return CATALOG.flatMap((a) => a.skills).reduce((m, s) => (Number(s.priceUsd) < Number(m) ? s.priceUsd : m), CATALOG[0]?.skills[0]?.priceUsd ?? "0");
}

/** Every skill of every agent, in catalog order. */
export function allSkillViews(): SkillView[] {
  return CATALOG.flatMap((a) => a.skills);
}

/** A skill by its "agent/skill" id, if the catalog has it. */
export function findSkill(id: string): SkillView | undefined {
  return allSkillViews().find((s) => s.id === id);
}

/** Lowest and highest price across the whole catalog, as dollar strings. */
export function catalogPriceRange(): [string, string] {
  const sorted = allSkillViews().sort((a, b) => Number(a.priceUsd) - Number(b.priceUsd));
  return [sorted[0]?.priceUsd ?? "0", sorted[sorted.length - 1]?.priceUsd ?? "0"];
}
