// Header values are base64 of UTF-8 JSON, as in x402 v2. Works in Node and in browsers.

export function encodeHeader(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function decodeHeader<T = unknown>(header: string | null | undefined): T | null {
  if (!header || header.length > 64 * 1024) return null;
  try {
    const bin = atob(header.trim());
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}
