import { handleSkill, preflight } from "../../../../../../server/handlers.ts";
import { getApp } from "../../../../../../server/services.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function POST(req: Request, ctx: { params: Promise<{ agent: string; skill: string }> }): Promise<Response> {
  const { agent, skill } = await ctx.params;
  return handleSkill(getApp(), req, agent, skill);
}

export function OPTIONS(): Response {
  return preflight();
}
