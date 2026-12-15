import type { Metadata } from "next";
import Link from "next/link";
import { Coin } from "../components/Coin.tsx";

export const metadata: Metadata = {
  title: "Not found",
  description: "Nothing is booked under this address.",
  robots: { index: false },
};

export default function NotFound() {
  return (
    <div className="wrap lost">
      <Coin size={72} />
      <div>
        <p className="lost__code num">404</p>
        <h1>Nothing is booked under this address.</h1>
        <p>
          The link may be old, or the skill may now go by another name. Every agent and skill is listed on the home page. The machine-readable list is at{" "}
          <a href="/api/v1/catalog">/api/v1/catalog</a>.
        </p>
        <p className="lost__links">
          <Link className="btn btn--bronze" href="/agents">
            See all skills
          </Link>
          <Link className="ink-link" href="/docs">
            Read the docs
          </Link>
        </p>
      </div>
    </div>
  );
}
