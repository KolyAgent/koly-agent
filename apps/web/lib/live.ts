import { connection } from "next/server";
import { getApp } from "../server/services.ts";
import { liveSnapshot, type LiveSnapshot } from "../server/snapshot.ts";

/**
 * The server's live readings for a page being rendered. Calling it makes the page render per request (never at build
 * time), so it always shows this server's own rails and rate. Null when the server configuration cannot load; the page
 * then reads them in the browser.
 */
export async function readLive(): Promise<LiveSnapshot | null> {
  await connection();
  try {
    return await liveSnapshot(getApp());
  } catch {
    return null;
  }
}
