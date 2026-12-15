import type { AgentDef, SkillDef } from "../../types.ts";
import { signGuard } from "./sign-guard.ts";
import { recipientCheck } from "./recipient-check.ts";
import { orderCheck } from "./order-check.ts";
import { agentKeys } from "./agent-keys.ts";

export const phylax: AgentDef = {
  id: "phylax",
  name: "Phylax",
  tagline: "Checks for an agent to run before it signs, pays or trades.",
  description:
    "Phylax is the step an agent runs before money moves. It reads a transaction or signature request and says what it would allow, and whether to sign. It looks up a payee address on Elysium, HyperEVM and HyperCore and catches lookalikes. It checks a Hyperliquid order against the exchange's size, price and minimum rules, the live book and the account's position and margin. And it lists every API wallet, sub-account and builder approval that can act for a Hyperliquid account. Answers come from fixed rules and live chain data, with every reason listed. No language model is used, so the details of a call stay on the server.",
  skills: [signGuard, recipientCheck, orderCheck, agentKeys] as SkillDef[],
};

export { signGuard, recipientCheck, orderCheck, agentKeys };
