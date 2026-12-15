// The message a wallet signs to see its own payment history. Signing costs nothing and moves nothing; it only proves
// that the person asking holds the paying address, so nobody can look up which skills someone else paid for.

export const PAYER_AUTH_TTL_MS = 10 * 60_000;

export function payerAuthMessage(address: string, issuedAt: string): string {
  return [
    "Koly Agent: show the payments made from this wallet.",
    "",
    "Signing is free. It sends nothing and approves nothing.",
    "",
    `Wallet: ${address}`,
    `Issued at: ${issuedAt}`,
  ].join("\n");
}

export interface PayerAuth {
  address: string;
  issuedAt: string;
  signature: string;
}
