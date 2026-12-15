import type { z } from "zod";
import type { Chains } from "./chains.ts";
import type { Net } from "./net.ts";

export type AgentId = "phylax" | "pheme" | "metron" | "stele";

export interface SkillDef<I extends z.ZodType = z.ZodType, O = unknown> {
  /** "agent/skill", e.g. "phylax/recipient-check". Also the API path. */
  id: `${AgentId}/${string}`;
  agent: AgentId;
  name: string;
  /** One line for listings. */
  summary: string;
  /** What it checks, what it returns, and its limits. Plain words. */
  description: string;
  /** Price per call in US dollars, converted to HYPE when quoted. */
  priceUsd: string;
  input: I;
  /** A valid input, shown on the site and used in tests. */
  example: z.input<I>;
  /** Upper bound on run time before the call is aborted. */
  timeoutMs?: number;
  run(input: z.output<I>, ctx: SkillContext): Promise<O>;
}

export interface AgentDef {
  id: AgentId;
  name: string;
  /** Short line under the name. */
  tagline: string;
  description: string;
  skills: SkillDef[];
}

export interface SkillContext {
  net: Net;
  chains: Chains;
  now: () => number;
  signal: AbortSignal;
  /** Optional third-party API keys (e.g. xaiApiKey). A skill must still work when a key is missing. */
  keys: Readonly<Record<string, string | undefined>>;
}

export type SkillErrorCode = "invalid_input" | "not_found" | "upstream_unavailable" | "timeout" | "internal_error";

export class SkillError extends Error {
  readonly code: SkillErrorCode;
  constructor(code: SkillErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type SkillRun<O = unknown> =
  | { ok: true; skill: string; output: O; ms: number }
  | { ok: false; skill: string; error: { code: SkillErrorCode; message: string; issues?: { path: string; message: string }[] }; ms: number };
