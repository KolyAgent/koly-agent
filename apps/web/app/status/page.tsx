import type { Metadata } from "next";
import { StatusBoard } from "../../components/StatusBoard.tsx";

export const metadata: Metadata = {
  title: "Status",
  description: "Live readings from Koly: Elysium and HyperEVM blocks, HyperCore, the HYPE price, whether paid calls are open, and refunds waiting to be sent.",
  alternates: { canonical: "/status" },
  openGraph: { title: "Status · Koly", url: "/status" },
};

export default function StatusPage() {
  return (
    <>
      <header className="wrap page-head">
        <h1>Status</h1>
        <p className="page-head__lede">What this server can reach right now, read again every 15 seconds while the page is open.</p>
      </header>
      <section className="wrap section section--tight" aria-label="Current readings">
        <StatusBoard />
      </section>
    </>
  );
}
