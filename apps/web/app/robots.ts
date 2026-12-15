import type { MetadataRoute } from "next";
import { SITE_URL } from "../lib/catalog.ts";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: "/", disallow: ["/api/v1/try/", "/api/v1/skills/", "/api/v1/owner/", "/owner"] }],
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}
