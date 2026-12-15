// Exact decimal math on bigint. Prices and token amounts never pass through floating point.

const DECIMAL = /^(\d+)(?:\.(\d+))?$/;

/** Parses a non-negative decimal string into base units. Throws on malformed input or more fraction digits than `decimals`. */
export function parseDecimal(value: string, decimals: number): bigint {
  const m = DECIMAL.exec(value);
  if (!m) throw new Error(`Not a decimal number: ${JSON.stringify(value)}`);
  const whole = m[1]!;
  const frac = m[2] ?? "";
  if (frac.length > decimals) throw new Error(`More than ${decimals} decimals: ${value}`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

/** Like parseDecimal, but drops fraction digits beyond `decimals` instead of throwing. For balances reported by APIs. */
export function parseDecimalLenient(value: string, decimals: number): bigint {
  const m = DECIMAL.exec(value);
  if (!m) throw new Error(`Not a decimal number: ${JSON.stringify(value)}`);
  return parseDecimal(m[2] ? `${m[1]}.${m[2].slice(0, decimals)}` : m[1]!, decimals);
}

/** Formats base units as a decimal string without trailing zeros ("0.0161", "2"). */
export function formatDecimal(value: bigint, decimals: number): string {
  if (value < 0n) throw new Error("Negative amount");
  const base = 10n ** BigInt(decimals);
  const whole = value / base;
  const frac = (value % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** HYPE base units for a dollar price, rounded up so the seller never receives less than the price. */
export function usdToBaseUnits(priceUsd: string, hypeUsd: string, decimals: number): bigint {
  const price = parseDecimal(priceUsd, 18);
  const hype = parseDecimalLenient(hypeUsd, 18);
  if (hype <= 0n) throw new Error("HYPE price must be positive");
  const scaled = price * 10n ** BigInt(decimals);
  return (scaled + hype - 1n) / hype;
}
