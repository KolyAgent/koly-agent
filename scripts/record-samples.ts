// Records one real answer per skill, from its own example input, for the "Sample answer" on each skill page.
//
//   node scripts/record-samples.ts            every skill
//   node scripts/record-samples.ts phylax/    only skills whose id starts with the argument
//
// Answers come from live public data at the time of recording, so they go stale: re-record before a release. The keys
// are the server's own (XAI_API_KEY): set it to record the sources that need it, as the live server would use them.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENTS, createChains, createNet, runSkill } from "@kolyagent/skills";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "apps", "web", "lib", "samples.json");

export interface Sample {
  recordedAt: string;
  ms: number;
  output: unknown;
}

const only = process.argv[2] ?? "";
/** The samples recorded so far; none when the file does not exist yet. */
function readSamples(): Record<string, Sample> {
  try {
    return JSON.parse(readFileSync(OUT, "utf8")) as Record<string, Sample>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

const samples = readSamples();
const net = createNet();
const deps = {
  net,
  chains: createChains({ net }),
  keys: { xaiApiKey: process.env.XAI_API_KEY || undefined },
};

let failed = 0;
for (const agent of AGENTS) {
  for (const skill of agent.skills) {
    if (!skill.id.startsWith(only)) continue;
    const run = await runSkill(skill, skill.example, deps);
    if (run.ok) {
      samples[skill.id] = { recordedAt: new Date().toISOString(), ms: run.ms, output: run.output };
      console.log(`ok    ${skill.id} (${run.ms} ms)`);
    } else {
      failed++;
      console.log(`FAIL  ${skill.id}: ${run.error.code} ${run.error.message}`);
    }
  }
}

const sorted = Object.fromEntries(Object.entries(samples).sort(([a], [b]) => a.localeCompare(b)));
writeFileSync(OUT, `${JSON.stringify(sorted, null, 2)}\n`);
console.log(`${Object.keys(sorted).length} samples in ${OUT}${failed ? `, ${failed} failed` : ""}`);
process.exitCode = failed ? 1 : 0;
