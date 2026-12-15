import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSignature } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hyperliquidSignDomain, SPOT_SEND_TYPES } from "../src/hypercore.ts";

// Vectors from Hyperliquid's official SDK (hyperliquid-python-sdk, tests/signing_test.py). usdSend and withdraw
// are signed through the same user_signed_payload domain as spotSend; matching them byte for byte shows our domain
// and encoding are Hyperliquid's. spotSend's field list is copied from SPOT_TRANSFER_SIGN_TYPES in utils/signing.py.

const wallet = privateKeyToAccount("0x0123456789012345678901234567890123456789012345678901234567890123");
const message = { hyperliquidChain: "Testnet", destination: "0x5e9ee1089755c3435139848e47e6635505d5a13a", amount: "1", time: 1687816341423n };
const fields = [
  { name: "hyperliquidChain", type: "string" },
  { name: "destination", type: "string" },
  { name: "amount", type: "string" },
  { name: "time", type: "uint64" },
] as const;

async function sign(primaryType: string) {
  const sig = await wallet.signTypedData({ domain: hyperliquidSignDomain("0x66eee"), types: { [primaryType]: fields }, primaryType, message });
  const { r, s, v } = parseSignature(sig);
  return { r, s, v: Number(v) };
}

test("official vector: usdSend", async () => {
  assert.deepEqual(await sign("HyperliquidTransaction:UsdSend"), {
    r: "0x637b37dd731507cdd24f46532ca8ba6eec616952c56218baeff04144e4a77073",
    s: "0x11a6a24900e6e314136d2592e2f8d502cd89b7c15b198e1bee043c9589f9fad7",
    v: 27,
  });
});

test("official vector: withdraw", async () => {
  assert.deepEqual(await sign("HyperliquidTransaction:Withdraw"), {
    r: "0x8363524c799e90ce9bc41022f7c39b4e9bdba786e5f9c72b20e43e1462c37cf9",
    s: "0x58b1411a775938b83e29182e8ef74975f9054c8e97ebf5ec2dc8d51bfc893881",
    v: 28,
  });
});

test("spotSend field list matches the official SPOT_TRANSFER_SIGN_TYPES", () => {
  assert.deepEqual(
    SPOT_SEND_TYPES["HyperliquidTransaction:SpotSend"].map((f) => `${f.name}:${f.type}`),
    ["hyperliquidChain:string", "destination:string", "token:string", "amount:string", "time:uint64"],
  );
});
