import { getApp } from "../../../../../server/services.ts";
import { handleHolding, tokenPreflight } from "../../../../../server/token-api.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(req: Request): Promise<Response> {
  return handleHolding(getApp(), req);
}

export function OPTIONS(): Response {
  return tokenPreflight();
}
