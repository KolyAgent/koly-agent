import { getApp } from "../../../../server/services.ts";
import { handleToken, tokenPreflight } from "../../../../server/token-api.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(): Promise<Response> {
  return handleToken(getApp());
}

export function OPTIONS(): Response {
  return tokenPreflight();
}
