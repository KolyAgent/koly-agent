import type { ReactNode } from "react";

// Each agent struck as its own coin: the beaded rim of the Koly mark around the sign of what the agent does.
// Phylax a shield, Pheme the herald's trumpet, Metron a balance, Stele an inscribed stone. Colours come from CSS.

const GLYPHS: Record<string, ReactNode> = {
  phylax: (
    <>
      <path d="M32 17.5 44 22v9.2c0 7.6-5.1 12.6-12 15.3-6.9-2.7-12-7.7-12-15.3V22Z" />
      <path d="M32 23v18.5M26 30.5h12" />
    </>
  ),
  pheme: (
    <>
      <path d="M17.5 29.5h5l14-6.5v18l-14-6.5h-5Z" />
      <path d="M22.5 34.5 24 42h4l-1.6-6" />
      <path d="M41.5 26.5c2 3.4 2 7.6 0 11M45.5 23.5c3.4 5.2 3.4 11.8 0 17" />
    </>
  ),
  metron: (
    <>
      <path d="M32 18v27M25 45h14M20 24h24" />
      <path d="M20 24 15.5 33h9ZM44 24l-4.5 9h9Z" />
      <circle cx="32" cy="18" r="1.6" />
    </>
  ),
  stele: (
    <>
      <path d="M24 45V25a8 8 0 0 1 16 0v20" />
      <path d="M20 45h24M28 27h8M28 32h8M28 37h5" />
    </>
  ),
};

export function AgentCoin({ agent, size = 40, className }: { agent: string; size?: number; className?: string }) {
  return (
    <svg
      className={`agent-coin${className ? ` ${className}` : ""}`}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      focusable="false"
      data-agent={agent}
    >
      <circle className="agent-coin__flan" cx="32" cy="32" r="30" />
      <circle className="agent-coin__rim" cx="32" cy="32" r="29.2" fill="none" strokeWidth="1.4" />
      <circle className="agent-coin__beads" cx="32" cy="32" r="25.5" fill="none" strokeWidth="1.8" strokeDasharray="0.1 3.6" strokeLinecap="round" />
      <g className="agent-coin__glyph" fill="none" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        {GLYPHS[agent] ?? <circle cx="32" cy="32" r="8" />}
      </g>
    </svg>
  );
}
