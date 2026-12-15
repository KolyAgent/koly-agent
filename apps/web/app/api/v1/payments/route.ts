import { handlePayerHistory } from "../../../../server/payer.ts";
import { getApp } from "../../../../server/services.ts";

// A wallet's own payments, after it signs a free message. Same origin only: no OPTIONS handler, no CORS headers.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(req: Request): Promise<Response> {
  return handlePayerHistory(getApp(), req);
}
