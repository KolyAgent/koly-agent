// Pure formatting helpers, safe on the server and in the browser.

/** "$0.002" from "0.002"; keeps every significant decimal of the catalog price. */
export function formatUsd(price: string): string {
  if (!/^\d+(\.\d+)?$/.test(price)) return `$${price}`;
  const [whole, frac = ""] = price.split(".");
  return `$${whole}.${frac.replace(/0+$/, "").padEnd(2, "0")}`;
}

/** A HYPE amount with about four significant digits, never in exponent notation. */
export function formatHype(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "0";
  const digits = Math.max(2, Math.min(12, 3 - Math.floor(Math.log10(amount))));
  return amount.toFixed(digits).replace(/0+$/, "").replace(/\.$/, "");
}

export function formatRate(hypeUsd: string | number): string {
  const n = Number(hypeUsd);
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : `$${hypeUsd}`;
}

export function shortHex(hex: string, head = 6, tail = 4): string {
  return hex.length > head + tail + 1 ? `${hex.slice(0, head)}…${hex.slice(-tail)}` : hex;
}

/** Shell-quotes a string for a single-quoted curl argument. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** "one", "two" … "twelve", then digits. For prose such as "four agents". */
export function countWord(n: number): string {
  const words = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
  return words[n] ?? String(n);
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${countWord(n)} ${n === 1 ? one : many}`;
}

/** First letter upper case. */
export function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** The string without trailing slashes. A loop rather than /\/+$/, which backtracks on long runs of slashes. */
export function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end);
}
