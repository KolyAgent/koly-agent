import Link from "next/link";
import { BUYBACK, HOLDER_TIERS, KOLY_TOKEN, percent } from "../lib/token.ts";
import { formatUsd } from "../lib/format.ts";
import { CopyButton } from "./CopyButton.tsx";

/** What $KOLY does on Koly, one line each. Every item here works in the product today. */
export function kolyUses(): { title: string; body: string }[] {
  const tiers = HOLDER_TIERS.map((t) => `${formatUsd(t.minUsd)} for ${percent(t.discountBps)} off`).join(", ");
  return [
    {
      title: "Pay for any call in $KOLY",
      body: "Every paid call can be settled in $KOLY on Elysium, at the same dollar fee as HYPE and the live Montra price. Gas is still paid in HYPE.",
    },
    {
      title: "Holders pay less",
      body: `Hold $KOLY worth ${tiers} every paid call, whichever coin you pay in. The tier is read from your wallet when the quote is made.`,
    },
    {
      title: "Fees buy $KOLY back",
      body: `${percent(BUYBACK.shareBps)} of the fees from paid calls buys $KOLY on Montra ${BUYBACK.cadence}.${BUYBACK.wallet ? " Every buyback lands in one public wallet and is listed with its transaction." : ""}`,
    },
    {
      title: "Holders choose what gets built",
      body: "One $KOLY is one vote on proposals such as the next agent Koly builds. A vote is a signed message: no gas, and nothing leaves your wallet.",
    },
  ];
}

/** The contract address with copy, market and explorer links. Renders nothing while the token is not set. */
export function KolyContract() {
  const address = KOLY_TOKEN.address;
  if (!address) return null;
  return (
    <div className="koly-contract">
      <span className="koly-contract__label">$KOLY contract on Elysium</span>
      <code className="koly-contract__address">{address}</code>
      <CopyButton text={address} label="Copy address" />
      <a className="ink-link" href={KOLY_TOKEN.marketUrl(address)} target="_blank" rel="noopener noreferrer">
        Trade on Montra
      </a>
      <a className="ink-link" href={KOLY_TOKEN.explorerUrl(address)} target="_blank" rel="noopener noreferrer">
        View on the explorer
      </a>
    </div>
  );
}

/** Homepage band on $KOLY. Renders nothing while the token is not set. */
export function KolyBand() {
  if (!KOLY_TOKEN.address) return null;
  return (
    <section className="band" id="koly" aria-labelledby="koly-title">
      <div className="wrap">
        <header className="band__head reveal">
          <h2 id="koly-title">$KOLY, the token of Koly Agent</h2>
          <p>Four things $KOLY does on Koly today. Each one runs in the product, with numbers you can check on chain.</p>
        </header>
        <dl className="reasons">
          {kolyUses().map((u) => (
            <div className="reason reveal" key={u.title}>
              <dt>{u.title}</dt>
              <dd>{u.body}</dd>
            </div>
          ))}
        </dl>
        <KolyContract />
        <p className="quiet">
          <Link href="/token">{BUYBACK.wallet ? "Check your holder tier, see every buyback and vote on the token page." : "Check your holder tier and vote on the token page."}</Link>
        </p>
      </div>
    </section>
  );
}
