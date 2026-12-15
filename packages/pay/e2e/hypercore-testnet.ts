// Checks with Hyperliquid itself (testnet) that our spotSend signatures are read the way we sign them. A fresh,
// empty key signs a send and we submit it. Hyperliquid refuses it (the account does not exist), and its answer names
// the address it recovered from the signature. If that is our address, our encoding is Hyperliquid's; a wrong
// encoding would recover some other, random address. Nothing is moved: the key holds nothing.
//
//   npm run e2e:hypercore

import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { signSpotSendPayment } from "../src/buyer.ts";
import { hyperliquidApi } from "../src/hypercore.ts";
import { TESTNET_RAILS } from "../src/networks.ts";
import type { PaymentRequirements, SpotSendPayload } from "../src/types.ts";

const spec = TESTNET_RAILS.hypercore;
const signer = privateKeyToAccount(generatePrivateKey());
const destination = privateKeyToAccount(generatePrivateKey()).address;
const req = {
  scheme: "exact",
  network: spec.network,
  amount: "1000000",
  asset: spec.token,
  payTo: destination,
  maxTimeoutSeconds: 60,
  extra: { assetTransferMethod: "hypercore-spot-send", name: "HYPE", decimals: 8, quote: { id: "0x00", resource: "/", priceUsd: "0", hypeUsd: "1", issuedAt: 0, expiresAt: 0, mac: "0x00" } },
} as PaymentRequirements;

const api = hyperliquidApi(spec.apiUrl);
for (const signatureChainId of [0x66eee, 99901, 999]) {
  const payment = await signSpotSendPayment(req, signer, { signatureChainId });
  const { action, signature } = payment.payload as SpotSendPayload;
  const answer = (await api.exchange({ action, nonce: action.time, signature, vaultAddress: null, expiresAfter: null })) as { status: string; response: unknown };
  const text = JSON.stringify(answer);
  console.log(`signatureChainId ${signatureChainId}: ${text}`);
  assert.equal(answer.status, "err");
  assert.ok(text.toLowerCase().includes(signer.address.toLowerCase()), `Hyperliquid recovered another address than ${signer.address}`);
}
console.log(`ok  Hyperliquid recovered ${signer.address} from our spotSend signatures`);
