"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { AgentsMenu, type MenuAgent } from "./AgentsMenu.tsx";

const LINKS = [
  { href: "/use-cases", match: (p: string) => p.startsWith("/use-cases"), label: "Use cases" },
  { href: "/pricing", match: (p: string) => p.startsWith("/pricing"), label: "Pricing" },
  { href: "/docs", match: (p: string) => p.startsWith("/docs"), label: "Docs" },
  { href: "/status", match: (p: string) => p.startsWith("/status"), label: "Status" },
];

export function NavLinks({ agents }: { agents: MenuAgent[] }) {
  const path = usePathname() ?? "/";
  return (
    <nav className="masthead__nav" aria-label="Main">
      <ul>
        <AgentsMenu agents={agents} />
        {LINKS.map((l) => (
          <li key={l.href}>
            <Link href={l.href} aria-current={l.match(path) ? "page" : undefined}>
              {l.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
