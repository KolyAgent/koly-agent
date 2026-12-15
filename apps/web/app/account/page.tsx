import type { Metadata } from "next";
import { AccountPayments } from "../../components/AccountPayments.tsx";

export const metadata: Metadata = {
  title: "Your wallet",
  description: "HYPE on each payment rail and every call your wallet paid for on Koly.",
  alternates: { canonical: "/account" },
  robots: { index: false, follow: true },
};

export default function AccountPage() {
  return (
    <>
      <header className="wrap page-head">
        <h1>Your wallet</h1>
        <p className="page-head__lede">What you hold on each rail Koly takes payment on, and every call this wallet has paid for, with its transaction and any refund.</p>
      </header>
      <div className="wrap">
        <AccountPayments />
      </div>
    </>
  );
}
