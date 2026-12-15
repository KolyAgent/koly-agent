import type { Metadata, Viewport } from "next";
import { Archivo, Geist_Mono } from "next/font/google";
import type { ReactNode } from "react";
import { SiteFooter } from "../components/SiteFooter.tsx";
import { SiteHeader } from "../components/SiteHeader.tsx";
import { JsonLd } from "../components/JsonLd.tsx";
import { Motion } from "../components/Motion.tsx";
import { Providers } from "../components/Providers.tsx";
import { Tape, type TapeStatus } from "../components/Tape.tsx";
import { LiveCatalogProvider, type LiveCatalog } from "../components/useCatalog.ts";
import { BRAND } from "../lib/brand.ts";
import { catalogPriceRange, SITE_URL, skillCount } from "../lib/catalog.ts";
import { formatUsd } from "../lib/format.ts";
import { readLive } from "../lib/live.ts";
import "./globals.css";

const archivo = Archivo({ subsets: ["latin"], axes: ["wdth"], variable: "--font-archivo", display: "swap" });
const geistMono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono", display: "swap" });

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { default: BRAND.title, template: `%s · ${BRAND.fullName}` },
  description: BRAND.description,
  applicationName: BRAND.fullName,
  alternates: { canonical: "/" },
  openGraph: {
    type: "website",
    siteName: BRAND.fullName,
    title: BRAND.title,
    description: BRAND.description,
    url: "/",
    locale: "en_US",
  },
  twitter: { card: "summary_large_image", site: BRAND.xHandle, creator: BRAND.xHandle, title: BRAND.title, description: BRAND.description },
};

export const viewport: Viewport = {
  themeColor: "#000000",
  colorScheme: "dark",
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const [low] = catalogPriceRange();
  const live = await readLive();
  const catalog: LiveCatalog | null = live && { hypeUsd: live.hypeUsd, rails: live.rails };
  const tape: TapeStatus | null = live && {
    hypeUsd: live.hypeUsd,
    rails: { elysium: { block: live.blocks.elysium }, hyperevm: { block: live.blocks.hyperevm } },
    freeRunsPerDay: live.freeRunsPerDay,
  };
  return (
    <html lang="en" className={`${archivo.variable} ${geistMono.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: "document.documentElement.classList.add('js')" }} />
        <JsonLd
          data={{
            "@context": "https://schema.org",
            "@graph": [
              { "@type": "Organization", "@id": `${SITE_URL}/#org`, name: BRAND.fullName, url: SITE_URL, logo: `${SITE_URL}/icon.svg`, slogan: BRAND.promise, sameAs: [BRAND.x, BRAND.github] },
              { "@type": "WebSite", "@id": `${SITE_URL}/#site`, name: BRAND.fullName, url: SITE_URL, description: BRAND.description, publisher: { "@id": `${SITE_URL}/#org` } },
            ],
          }}
        />
      </head>
      <body>
        <a className="skip-link" href="#main">
          Skip to content
        </a>
        <Providers>
          <LiveCatalogProvider value={catalog}>
            <Tape skills={skillCount()} lowestUsd={formatUsd(low)} initial={tape} />
            <SiteHeader />
            <main id="main">{children}</main>
            <SiteFooter />
            <Motion />
          </LiveCatalogProvider>
        </Providers>
      </body>
    </html>
  );
}
