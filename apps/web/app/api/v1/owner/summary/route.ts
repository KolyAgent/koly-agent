import { handleOwnerSummary } from "../../../../../server/owner.ts";
import { getApp } from "../../../../../server/services.ts";

// Owner only. No OPTIONS handler and no CORS headers: browsers on other sites cannot read it.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(req: Request): Promise<Response> {
  return handleOwnerSummary(getApp(), req);
}
