import { formatUsd } from "../lib/format.ts";

/** A price set like the value struck on a coin: the dollar sign small and raised, the figures in tabular numerals. */
export function Denomination({ priceUsd, size = "md", suffix }: { priceUsd: string; size?: "sm" | "md" | "lg"; suffix?: string }) {
  const text = formatUsd(priceUsd);
  return (
    <span className={`denom denom--${size}`} aria-label={`${text}${suffix ? ` ${suffix}` : ""}`}>
      <span className="denom__sign" aria-hidden="true">
        $
      </span>
      <span className="denom__value" aria-hidden="true">
        {text.slice(1)}
      </span>
      {suffix && (
        <span className="denom__suffix" aria-hidden="true">
          {suffix}
        </span>
      )}
    </span>
  );
}
