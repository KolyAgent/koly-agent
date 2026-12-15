import type { AgentDef } from "../../types.ts";
import { inscriptionProof } from "./inscription-proof.ts";
import { onchainModelAudit } from "./onchain-model-audit.ts";
import { runeEtching } from "./rune-etching.ts";

export const stele: AgentDef = {
  id: "stele",
  name: "Stele",
  tagline: "Bitcoin inscriptions and runes, checked against the raw transactions.",
  description:
    "Stele reads Ordinals inscriptions and rune etchings straight from Bitcoin transactions, fetched from mempool.space and re-hashed so the bytes match the txid. It parses ord envelopes and runestones itself and reports content hashes, sizes, block heights, fees, commit checks and supply terms, decodes CBOR metadata, BRC-20 operations and recursive references, works out ord's curse and jubilee status, and scores rune terms for red flags. For files split across many inscriptions, such as AI models put on Bitcoin, it rebuilds the file, checks it against the claimed hash, reads the parameter count from the weights header and checks that the bytes really are weights. It works without an ord index, so it does not give inscription numbers, current owners or mint counts, and says so where they would matter. Every answer comes with a short plain-English reading built from templates over its own fields; it comes from fixed rules, and no language model is used.",
  skills: [inscriptionProof, onchainModelAudit, runeEtching],
};

export { inscriptionProof, onchainModelAudit, runeEtching };
