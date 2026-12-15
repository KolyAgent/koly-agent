import Link from "next/link";
import { AGENT_COPY } from "../lib/agent-copy.ts";
import { BRAND } from "../lib/brand.ts";
import { CATALOG, priceRange } from "../lib/catalog.ts";
import { formatUsd } from "../lib/format.ts";
import { Coin } from "./Coin.tsx";
import { NavLinks } from "./NavLinks.tsx";
import { WalletButton } from "./WalletButton.tsx";

export function SiteHeader() {
  const agents = CATALOG.map((a) => {
    const [lo, hi] = priceRange(a);
    return {
      id: a.id,
      name: a.name,
      ask: AGENT_COPY[a.id]?.ask ?? a.tagline,
      price: lo === hi ? formatUsd(lo) : `${formatUsd(lo)}–${formatUsd(hi)}`,
      skills: a.skills.length,
    };
  });
  return (
    <header className="masthead">
      <div className="wrap masthead__inner">
        <Link href="/" className="wordmark" aria-label={`${BRAND.fullName}, home`}>
          <Coin size={30} turn />
          <span className="wordmark__name">{BRAND.fullName}</span>
        </Link>
        <div className="masthead__right">
          <NavLinks agents={agents} />
          <Link className="btn btn--bronze masthead__cta" href="/#ask">
            Try it free
          </Link>
        </div>
        <div className="masthead__wallet">
          <WalletButton />
        </div>
      </div>
    </header>
  );
}
