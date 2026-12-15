import { handleCatalog, preflight } from "../../../../server/handlers.ts";
import { getApp } from "../../../../server/services.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(): Promise<Response> {
  return handleCatalog(getApp());
}

export function OPTIONS(): Response {
  return preflight();
}
