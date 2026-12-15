// End-to-end payment on forks of the real chains: anvil forks Elysium and HyperEVM mainnet, a fresh buyer is funded
// on the fork, and a payment goes through the facilitator over JSON-RPC exactly as in production. Checks that the
// seller's balance grows by exactly the quoted amount and that a replay is refused.
//
//   npm run e2e:fork        (needs Foundry's anvil on PATH or in ~/.foundry/bin)

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createWalletClient, http, parseEther, type Chain } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { pickRequirement, sendNativeTxPayment, signNativeTxPayment } from "../src/buyer.ts";
import { HypeFacilitator, type Charge } from "../src/facilitator.ts";
import { MAINNET_RAILS, type EvmRailSpec } from "../src/networks.ts";
import { hyperliquidPriceFeed } from "../src/price.ts";
import { MemoryStore } from "../src/store.ts";

const ANVIL = process.platform === "win32" ? join(homedir(), ".foundry", "bin", "anvil.exe") : "anvil";

async function startFork(rpc: string, port: number): Promise<ChildProcess> {
  const proc = spawn(ANVIL, ["--fork-url", rpc, "--port", String(port), "--silent", "--no-rate-limit"], { stdio: "ignore" });
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const res = await fetch(`http://127.0.0.1:${port}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      if (res.ok) return proc;
    } catch {
      // not up yet
    }
  }
  proc.kill();
  throw new Error(`anvil fork of ${rpc} did not start`);
}

async function run(spec: EvmRailSpec, port: number) {
  const rpc = spec.chain.rpcUrls.default.http[0]!;
  const proc = await startFork(rpc, port);
  try {
    const chain: Chain = { ...spec.chain, rpcUrls: { default: { http: [`http://127.0.0.1:${port}`] } } };
    const client = createPublicClient({ chain, transport: http() });
    const forkChainId = await client.getChainId();
    assert.equal(forkChainId, spec.chain.id, "the fork keeps the real chain id");

    const buyer = privateKeyToAccount(generatePrivateKey());
    const seller = privateKeyToAccount(generatePrivateKey());
    await client.request({ method: "anvil_setBalance" as never, params: [buyer.address, `0x${parseEther("1").toString(16)}`] as never });

    const fac = new HypeFacilitator({
      rails: { [spec.id]: { spec, client } },
      quoteKey: "ab".repeat(32),
      store: new MemoryStore(),
      priceFeed: hyperliquidPriceFeed(), // the live HYPE price
    });
    const charge: Charge = { resource: "/api/skills/demo", url: "http://localhost/api/skills/demo", priceUsd: "0.05", payTo: seller.address };
    const pr = await fac.paymentRequired(charge);
    const req = pickRequirement(pr, [spec.id])!;
    const payload = await signNativeTxPayment(req, buyer, client);

    const before = await client.getBalance({ address: seller.address });
    const result = await fac.settle(payload, charge);
    assert.equal(result.success, true, JSON.stringify(result));
    const after = await client.getBalance({ address: seller.address });
    assert.equal(after - before, BigInt(req.amount), "seller received exactly the quoted amount");

    const receipt = await client.getTransactionReceipt({ hash: result.transaction as `0x${string}` });
    assert.equal(receipt.status, "success");
    assert.equal(receipt.from.toLowerCase(), buyer.address.toLowerCase());

    const replay = await fac.settle(payload, charge);
    assert.equal(replay.success, false);

    const fresh = await fac.paymentRequired(charge);
    const reused = { ...payload, accepted: pickRequirement(fresh, [spec.id])! };
    const replay2 = await fac.settle(reused, charge);
    assert.equal(replay2.success, false, "the same signed transaction cannot pay a second quote");
    assert.equal(replay2.errorReason, "invalid_nonce");

    // Browser-wallet flow: the buyer sends the transfer itself (quote id as calldata) and hands over the hash.
    const wallet = createWalletClient({ account: buyer, chain, transport: http() });
    const send = (tx: { to: `0x${string}`; value: bigint; data: `0x${string}` }) => wallet.sendTransaction({ to: tx.to, value: tx.value, data: tx.data });
    const victimQuote = await fac.paymentRequired(charge);
    const victimReq = pickRequirement(victimQuote, [spec.id])!;
    const hashBefore = await client.getBalance({ address: seller.address });
    const proof = await sendNativeTxPayment(victimReq, send);

    // An attacker who saw the transfer presents its hash with a quote of their own: refused, and the victim's claim survives.
    const attackerReq = pickRequirement(await fac.paymentRequired(charge), [spec.id])!;
    const stolen = await fac.settle({ ...proof, accepted: attackerReq }, charge);
    assert.equal(stolen.success, false);
    assert.equal(stolen.errorReason, "invalid_transaction");

    const viaHash = await fac.settle(proof, charge);
    assert.equal(viaHash.success, true, JSON.stringify(viaHash));
    assert.equal((await client.getBalance({ address: seller.address })) - hashBefore, BigInt(victimReq.amount));
    assert.equal((await fac.settle(proof, charge)).success, false, "a hash pays once");

    // A slow wallet approval: mined 5 minutes after the quote expired, within the grace period, still counts.
    const slowReq = pickRequirement(await fac.paymentRequired(charge), [spec.id])!;
    await client.request({ method: "evm_increaseTime" as never, params: [420] as never });
    const slowProof = await sendNativeTxPayment(slowReq, send);
    const slow = await fac.settle(slowProof, charge);
    assert.equal(slow.success, true, JSON.stringify(slow));

    // Mined 20 minutes after expiry: refused.
    const lateReq = pickRequirement(await fac.paymentRequired(charge), [spec.id])!;
    await client.request({ method: "evm_increaseTime" as never, params: [120 + 20 * 60] as never });
    const lateProof = await sendNativeTxPayment(lateReq, send);
    assert.equal((await fac.settle(lateProof, charge)).errorReason, "quote_expired");

    console.log(`ok  ${spec.label}: paid ${req.amount} wei ($${charge.priceUsd} at $${req.extra.quote.hypeUsd}/HYPE), tx ${result.transaction}, gas used ${receipt.gasUsed}; replays refused; browser hash proof, stolen-hash, slow-wallet and late cases pass`);
  } finally {
    proc.kill();
  }
}

await run(MAINNET_RAILS.elysium, 18545);
await run(MAINNET_RAILS.hyperevm, 18546);
console.log("fork e2e passed");
