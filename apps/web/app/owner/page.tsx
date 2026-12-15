import type { Metadata } from "next";
import { OwnerBook } from "../../components/OwnerBook.tsx";

// The owner's page. Not linked from anywhere, kept out of the sitemap and robots.txt, and marked noindex. The page
// itself holds nothing: every figure comes from /api/v1/owner/summary, which needs the owner token.

export const metadata: Metadata = {
  title: "Owner",
  description: "Takings and refunds for the owner of this server.",
  robots: { index: false, follow: false, nocache: true, googleBot: { index: false, follow: false } },
  alternates: null,
  openGraph: null,
};

export default function OwnerPage() {
  return (
    <>
      <header className="wrap page-head">
        <h1>Owner's book</h1>
        <p className="page-head__lede">Takings, refunds and recent payments on this server. The figures come from its own records and need the owner token.</p>
      </header>
      <section className="wrap section section--tight" aria-label="Owner's figures">
        <OwnerBook />
      </section>
    </>
  );
}
