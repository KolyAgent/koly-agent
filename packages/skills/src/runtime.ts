import { z } from "zod";
import type { Chains } from "./chains.ts";
import { NetError, netWithSignal, type Net } from "./net.ts";
import { SkillError, type SkillDef, type SkillRun } from "./types.ts";

export interface RuntimeDeps {
  net: Net;
  chains: Chains;
  now?: () => number;
  keys?: Record<string, string | undefined>;
}

/** Validates the input and runs the skill under its time limit. */
export async function runSkill<O>(skill: SkillDef<z.ZodType, O>, rawInput: unknown, deps: RuntimeDeps): Promise<SkillRun<O>> {
  const now = deps.now ?? Date.now;
  const started = now();
  const ms = () => now() - started;

  const parsed = skill.input.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      skill: skill.id,
      error: { code: "invalid_input", message: "The input does not match this skill's schema.", issues: parsed.error.issues.slice(0, 10).map((i) => ({ path: i.path.join("."), message: i.message })) },
      ms: ms(),
    };
  }

  const controller = new AbortController();
  const timeoutMs = skill.timeoutMs ?? 30_000;
  // nosemgrep: ajinabraham.njsscan.eval.eval_node.eval_nodejs -- the callback is a function, nothing is evaluated
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const output = await Promise.race([
      skill.run(parsed.data, { net: netWithSignal(deps.net, controller.signal), chains: deps.chains, now, signal: controller.signal, keys: deps.keys ?? {} }),
      new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new SkillError("timeout", `The skill took longer than ${timeoutMs / 1000}s.`)))),
    ]);
    return { ok: true, skill: skill.id, output, ms: ms() };
  } catch (e) {
    if (e instanceof SkillError) return { ok: false, skill: skill.id, error: { code: e.code, message: e.message }, ms: ms() };
    if (e instanceof NetError) return { ok: false, skill: skill.id, error: { code: e.reason === "blocked" || e.reason === "bad_url" ? "invalid_input" : "upstream_unavailable", message: e.message }, ms: ms() };
    return { ok: false, skill: skill.id, error: { code: "internal_error", message: "The skill failed unexpectedly." }, ms: ms() };
  } finally {
    clearTimeout(timer);
  }
}

/** JSON Schema of a skill's input, for the catalog, the docs and MCP tool definitions. */
export function inputJsonSchema(skill: SkillDef): Record<string, unknown> {
  const s = z.toJSONSchema(skill.input, { target: "draft-2020-12", io: "input" }) as Record<string, unknown>;
  delete s.$schema;
  return s;
}
