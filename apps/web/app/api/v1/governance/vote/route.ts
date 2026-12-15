import { getApp } from "../../../../../server/services.ts";
import { handleVote, tokenPreflight } from "../../../../../server/token-api.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(req: Request): Promise<Response> {
  return handleVote(getApp(), req);
}

export function OPTIONS(): Response {
  return tokenPreflight();
}
