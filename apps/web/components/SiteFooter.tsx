import Link from "next/link";
import { BRAND } from "../lib/brand.ts";
import { tokenLive } from "../lib/token.ts";
import { Coin } from "./Coin.tsx";
import { RailNames } from "./LiveRails.tsx";

export function SiteFooter() {
  return (
    <footer className="colophon">
      <div className="wrap colophon__inner">
        <div className="colophon__brand">
          <Coin size={40} />
          <p className="colophon__slogan">{BRAND.promise}</p>
          <p>
            {BRAND.fullName} is a marketplace of agents that answer one call at a time. Each answer has one fixed fee, set in
            dollars and paid in HYPE.
          </p>
        </div>
        <nav aria-label="Footer">
          <ul className="colophon__links">
            <li>
              <Link href="/#ask">Try a skill free</Link>
            </li>
            <li>
              <Link href="/agents">All agents</Link>
            </li>
            <li>
              <Link href="/account">Your wallet</Link>
            </li>
            <li>
              <Link href="/pricing">Pricing</Link>
            </li>
            {tokenLive() ? (
              <li>
                <Link href="/token">$KOLY</Link>
              </li>
            ) : null}
            <li>
              <Link href="/docs">HTTP API</Link>
            </li>
            <li>
              <Link href="/docs#sdk">TypeScript SDK</Link>
            </li>
            <li>
              <Link href="/docs#mcp">MCP server</Link>
            </li>
            <li>
              <a href="/api/v1/catalog">Catalog as JSON</a>
            </li>
            <li>
              <Link href="/status">Status</Link>
            </li>
            <li>
              <Link href="/#faq">Questions</Link>
            </li>
            <li>
              <Link href="/rules">The rules</Link>
            </li>
            <li>
              <a href={BRAND.x} rel="me noopener" target="_blank">
                X {BRAND.xHandle}
              </a>
            </li>
            <li>
              <a href={BRAND.github} rel="noopener" target="_blank">
                Source on GitHub
              </a>
            </li>
            <li>
              <Link href="/about">About</Link>
            </li>
            <li>
              <Link href="/terms">Terms</Link>
            </li>
            <li>
              <Link href="/privacy">Privacy</Link>
            </li>
          </ul>
        </nav>
        <p className="colophon__fine">
          Answers are read from public chain and market data at the moment of the call. They are information, not financial advice. You pay in HYPE on{" "}
          <RailNames />.
        </p>
      </div>
    </footer>
  );
}
