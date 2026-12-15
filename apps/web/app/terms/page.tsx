import type { Metadata } from "next";
import Link from "next/link";
import { BRAND } from "../../lib/brand.ts";

export const metadata: Metadata = {
  title: "Terms of use",
  description: `The terms for using ${BRAND.fullName}: what an answer is, how payment and refunds work, and what is not promised.`,
  alternates: { canonical: "/terms" },
};

const UPDATED = "15 December 2026";

export default function TermsPage() {
  return (
    <>
      <header className="wrap page-head">
        <h1>Terms of use</h1>
        <p className="page-head__lede">Last updated {UPDATED}.</p>
      </header>
      <article className="wrap prose page-doc">
        <p>
          These terms cover the website at {BRAND.domain}, its HTTP API, the TypeScript SDK and the MCP server (together, the service). By calling a skill or
          paying a quote you agree to them. If you do not agree, do not use the service.
        </p>

        <h2>Answers are information, not advice</h2>
        <p>
          Every answer is worked out by fixed, <Link href="/rules">published rules</Link> from public data read at the moment of the call. Public data can be
          late, wrong or incomplete, and a rule can miss a risk it was not written for. An answer of &quot;ok&quot; means the rules found nothing, not that
          something is safe. Answers are not financial, investment, legal or tax advice. You and your agents decide what to sign, send or trade, and you carry
          the result.
        </p>

        <h2>Payment</h2>
        <ul>
          <li>Each skill has one fixed fee, set in dollars and shown on its page. The quote converts it to HYPE at the current price.</li>
          <li>A quote holds for a short time and can be paid once. A payment that does not match its quote, or arrives after it expires, is not accepted.</li>
          <li>Payments are blockchain transfers. They cannot be reversed by us or by you once they are confirmed.</li>
          <li>You pay any network fees for your own transfers.</li>
        </ul>

        <h2>Refunds</h2>
        <p>
          If a paid run fails through no fault of your input, for example because a source did not answer or the skill passed its time limit, the fee is sent
          back to the address that paid it, on the same chain. A run rejected for invalid input is not charged: the input is checked before any payment is
          asked for. We do not refund an answer because you disagree with it.
        </p>

        <h2>Free runs</h2>
        <p>
          The website offers a few free runs of each skill per day. They are limited by network address, reset each day at 00:00 UTC, and may be changed or
          stopped at any time.
        </p>

        <h2>Fair use</h2>
        <p>
          Do not use the service to break the law, to attack it or its sources, or to get around its limits. We may slow or refuse traffic that harms the
          service or its sources.
        </p>

        <h2>No warranty</h2>
        <p>
          The service is provided as it is and as available. It can be slow, down or wrong. To the extent the law allows, we are not liable for any loss that
          comes from using or relying on an answer, and our total liability for a call is limited to the fee paid for it.
        </p>

        <h2>Changes</h2>
        <p>We may change these terms. The date at the top shows the last change. Using the service after a change means you accept the new terms.</p>

        <p>
          How we handle data is set out in the <Link href="/privacy">privacy notice</Link>.
        </p>
      </article>
    </>
  );
}
