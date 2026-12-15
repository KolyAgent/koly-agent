import { getApp } from "../../../../server/services.ts";
import { handleGovernance, tokenPreflight } from "../../../../server/token-api.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(): Promise<Response> {
  return handleGovernance(getApp());
}

export function OPTIONS(): Response {
  return tokenPreflight();
}
