import type { Metadata } from "next";
import Link from "next/link";
import { BRAND } from "../../lib/brand.ts";

export const metadata: Metadata = {
  title: "Privacy",
  description: `What ${BRAND.fullName} keeps, for how long, and where your input goes when a skill runs.`,
  alternates: { canonical: "/privacy" },
};

const UPDATED = "15 December 2026";

export default function PrivacyPage() {
  return (
    <>
      <header className="wrap page-head">
        <h1>Privacy</h1>
        <p className="page-head__lede">Last updated {UPDATED}.</p>
      </header>
      <article className="wrap prose page-doc">
        <p>
          {BRAND.fullName} has no accounts, asks for no name or email, and sets no cookies of its own. This notice lists what it does keep and where your input
          goes.
        </p>

        <h2>Payments</h2>
        <p>
          For each paid call the server keeps a record of the payment: the paying address, the chain, the transaction hash, the amount, the skill called, the
          quote and the time. When a fee is sent back, a matching refund record is kept. These records are needed to stop a payment from being used twice and
          to account for refunds. The same transfers are public on their blockchains and cannot be deleted from there.
        </p>
        <p>
          A wallet can see its own payment history on the <Link href="/account">account page</Link> by signing a message that proves it holds the address. The
          signature is kept in your browser tab only, and is gone when you close it.
        </p>

        <h2>Free runs</h2>
        <p>
          To count free runs, the server keeps your network address in memory with the number of runs used today. The count is cleared at 00:00 UTC each day
          and whenever the server restarts. It is never written to disk.
        </p>

        <h2>Answers</h2>
        <p>
          A paid answer is held in memory for 30 minutes, under a fingerprint of the payment and the request, so that sending the same paid request again
          returns the same answer without a second charge. It is not written to disk.
        </p>

        <h2>Where your input goes</h2>
        <p>
          A skill sends what it needs from your input, such as an address, a coin or a transaction, to the public sources it reads, and to no one else. Each
          skill page names its sources. Between them, the skills read:
        </p>
        <ul>
          <li>Hyperliquid&apos;s public API.</li>
          <li>The public RPC endpoints of Elysium and HyperEVM.</li>
          <li>mempool.space and Hiro, for Bitcoin and Ordinals data.</li>
          <li>The public news feeds of CoinDesk, The Block, Decrypt, Cointelegraph, DL News and The Defiant.</li>
          <li>Bluesky&apos;s public API, for posts about a coin.</li>
          <li>xAI&apos;s search of public posts on X, for Pheme&apos;s social skills, when the server is set up with an xAI key. Only the coin or topic is sent.</li>
        </ul>
        <p>Those services have their own privacy policies and see the request as coming from our server, not from you.</p>

        <h2>In your browser</h2>
        <p>
          The website stores a few things in your browser, not on our server: the payment-history signature and, on the owner page, the owner token, both in
          the tab&apos;s session storage; and the wallet connection state, kept by the wallet libraries in local storage. WalletConnect, used to connect a
          phone wallet, is run by Reown and handles that connection under its own terms. Fonts are served from this site, not from a third party. There is no
          analytics or advertising script.
        </p>

        <h2>Hosting</h2>
        <p>The service runs on a rented server. Like any web server, its front end may log connection details, such as address, time and path, for security.</p>

        <p>
          See also the <Link href="/terms">terms of use</Link>.
        </p>
      </article>
    </>
  );
}
