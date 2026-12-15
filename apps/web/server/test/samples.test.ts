import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENTS } from "@kolyagent/skills";
import { inferSchema, sampleFor, sampleText } from "../../lib/samples.ts";

test("samples: every skill has a recorded answer with a readable part", () => {
  for (const agent of AGENTS) {
    for (const skill of agent.skills) {
      const s = sampleFor(skill.id);
      assert.ok(s, `${skill.id} has no sample: run node scripts/record-samples.ts ${skill.id}`);
      assert.ok(!Number.isNaN(Date.parse(s.recordedAt)), `${skill.id} has a bad recordedAt`);
      assert.ok(sampleText(s.output), `${skill.id} has no reading, narrative, brief, summary or picks`);
    }
  }
});

test("inferSchema: nested shapes, merged array items, nullable and optional fields", () => {
  const schema = inferSchema({ a: 1, b: [{ x: 1, y: "s" }, { x: 2.5, y: null }, { x: 3 }], c: null });
  assert.deepEqual(schema, {
    type: "object",
    properties: {
      a: { type: "integer" },
      b: {
        type: "array",
        items: {
          type: "object",
          properties: { x: { type: "number" }, y: { type: ["string", "null"] } },
          required: ["x"],
        },
      },
      c: { type: "null" },
    },
    required: ["a", "b", "c"],
  });
  assert.deepEqual(inferSchema([]), { type: "array" });
});

test("sampleText: prefers the reading, then narrative, brief and summary, then the top picks", () => {
  assert.equal(sampleText({ reading: "R", summary: "S" }), "R");
  assert.equal(sampleText({ brief: { text: "B" } }), "B");
  assert.equal(sampleText({ picks: [{ rank: 1, coin: "HYPE", reasons: ["up 5%", "volume 3x", "extra"] }] }), "#1 HYPE: up 5%; volume 3x");
  assert.equal(sampleText("plain"), null);
});
