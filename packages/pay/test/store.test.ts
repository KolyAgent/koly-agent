import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { JsonlStore, MemoryStore, type PaymentRecord } from "../src/store.ts";

const base = { network: "eip155:99901", payer: "0xabc", amount: "1000", resource: "/api/v1/skills/a/b" };

test("list returns each payment once, in its latest version, oldest first", async () => {
  const s = new MemoryStore();
  // An EVM payment: claimed under its transaction and quote keys, then settled under both.
  const evmKeys = ["tx:eip155:99901:0x01", "quote:q1"];
  await s.claim(evmKeys, { ...base, transaction: "0x01", quoteId: "q1", status: "claimed", at: 10 });
  await s.update(evmKeys, { ...base, transaction: "0x01", quoteId: "q1", status: "settled", at: 12 });
  // A HyperCore send: core key plus quote key, the transaction hash only known at the end.
  const coreKeys = ["core:hypercore:mainnet:0xabc:5", "quote:q2"];
  await s.claim(coreKeys, { ...base, network: "hypercore:mainnet", quoteId: "q2", status: "claimed", at: 5 });
  await s.update(coreKeys, { ...base, network: "hypercore:mainnet", quoteId: "q2", status: "pending", at: 6 });
  // A failed one.
  await s.claim(["tx:eip155:999:0x03", "quote:q3"], { ...base, network: "eip155:999", transaction: "0x03", quoteId: "q3", status: "failed", at: 20 });

  const list = s.list();
  assert.deepEqual(list.map((r) => [r.quoteId, r.status]), [["q2", "pending"], ["q1", "settled"], ["q3", "failed"]]);

  // Copies: changing the list does not change the store.
  list[0]!.status = "settled";
  assert.equal((await s.get("quote:q2"))!.status, "pending");
  assert.equal(new MemoryStore().list().length, 0);
});

test("list dedupes records replayed from a JSON Lines file, where each line made its own object", async () => {
  const dir = mkdtempSync(join(tmpdir(), "koly-store-"));
  try {
    const file = join(dir, "payments.jsonl");
    const a = new JsonlStore(file);
    const keys = ["tx:eip155:999:0xaa", "quote:QX"];
    const r: PaymentRecord = { ...base, network: "eip155:999", transaction: "0xaa", quoteId: "QX", status: "claimed", at: 1 };
    await a.claim(keys, r);
    await a.update(keys, { ...r, status: "pending", at: 2 });
    await a.update(keys, { ...r, status: "settled", at: 3 });
    await a.claim(["tx:eip155:999:0xbb"], { ...base, network: "eip155:999", transaction: "0xbb", status: "settled", at: 4 });

    const b = new JsonlStore(file);
    const list = b.list();
    assert.equal(list.length, 2);
    assert.equal(list[0]!.status, "settled");
    assert.equal(list[0]!.at, 3);
    assert.equal(list[1]!.transaction, "0xbb");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
