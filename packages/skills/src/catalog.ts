import type { AgentDef, AgentId, SkillDef } from "./types.ts";
import { phylax } from "./agents/phylax/index.ts";
import { pheme } from "./agents/pheme/index.ts";
import { metron } from "./agents/metron/index.ts";
import { stele } from "./agents/stele/index.ts";

/** The house agents, in the order the site lists them. */
export const AGENTS: readonly AgentDef[] = [phylax, pheme, metron, stele];

const BY_ID = new Map<string, SkillDef>(AGENTS.flatMap((a) => a.skills.map((s) => [s.id, s] as const)));

export function agentById(id: string): AgentDef | undefined {
  return AGENTS.find((a) => a.id === id);
}

/** Skill by "agent/skill" id. */
export function skillById(id: string): SkillDef | undefined {
  return BY_ID.get(id);
}

export function skillByPath(agent: string, skill: string): SkillDef | undefined {
  return BY_ID.get(`${agent}/${skill}`);
}

export function allSkills(): SkillDef[] {
  return [...BY_ID.values()];
}

export type { AgentId };
